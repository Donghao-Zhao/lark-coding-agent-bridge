import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '../../platform/atomic-write';
import { canonicalizeJcs } from '../../session/jcs';
import { isBodylessTerminalProof, isExclusiveTerminalProof, OrcaAskError, type OrcaAccepted, type OrcaPrepared, type OrcaTerminal, type OrcaVerified } from './checkpoint';
import { validPrepared } from './prepared';
import { isRequestId, validChatReceipt, validateOrcaSession } from './send';

function unresolved() {
  return new OrcaAskError('Orca Home locked by an unresolved ask. Check the prior request.', 'reconcile');
}
function code(error: unknown) { return (error as NodeJS.ErrnoException)?.code; }
function digest(evidence: unknown) {
  return createHash('sha256').update(canonicalizeJcs(evidence)).digest('hex');
}
// A reopened ledger answer also carries delivery bookkeeping (for example
// verifiedAt). Only these three fields constitute the adapter's answer proof.
function verifiedDigest(accepted: OrcaAccepted, { text, requestId, orcaSessionId }: OrcaVerified) {
  return digest([accepted, { text, requestId, orcaSessionId }]);
}
function pathsFor(id: string) {
  const parent = join(homedir(), '.lark-channel', 'registry', 'locks', 'orca-ask');
  return { parent, lock: join(parent, id + '.lock'), prefix: join(parent, id + '.lease-'),
    accepted: join(parent, id + '.accepted') };
}
type HomePaths = ReturnType<typeof pathsFor>;

async function optionalFile(file: string) {
  try { return await readFile(file, 'utf8'); }
  catch (err) { if (code(err) !== 'ENOENT') throw err; }
}

async function currentLease(paths: HomePaths) {
  const target = await readlink(paths.lock);
  // Windows junctions include a trailing separator in their readlink target.
  const dir = target.endsWith(sep) ? target.slice(0, -1) : target;
  if (dirname(dir) !== paths.parent || !dir.startsWith(paths.prefix)) throw unresolved();
  return dir;
}

// Bracket the owner/PID sample with identities for the public link and its
// unique lease directory. Directory changes also catch a transient append.
async function inspectLeaseIdentity(paths: HomePaths) {
  const pointer = await lstat(paths.lock, { bigint: true });
  if (!pointer.isSymbolicLink()) throw unresolved();
  const dir = await currentLease(paths);
  if (!isRequestId(dir.slice(paths.prefix.length))) throw unresolved();
  const lease = await lstat(dir, { bigint: true });
  if (!lease.isDirectory()) throw unresolved();
  return { dir, pointerDev: pointer.dev, pointerIno: pointer.ino, pointerCtime: pointer.ctimeNs,
    leaseDev: lease.dev, leaseIno: lease.ino, leaseCtime: lease.ctimeNs };
}

async function inspectOwners(dir: string, nonce: string) {
  const entries = await readdir(dir, { withFileTypes: true });
  const owners: number[] = [];
  const relinquished: number[] = [];
  let matchingNonce = false;
  for (const entry of entries) {
    const { name } = entry;
    if (name === 'nonce') {
      matchingNonce = entry.isFile() && await readFile(join(dir, name), 'utf8') === nonce;
      continue;
    }
    if (['verified', 'acceptance', 'stopped-terminal', 'pre-admission', 'admission-started'].includes(name) && entry.isFile()) continue;
    // Unknown/transient entries (including an unpublished claim) make this sample inconclusive.
    const match = /^(owner|idle)-(0|[1-9]\d*)$/.exec(name);
    const index = Number(match?.[2]);
    if (!match || !entry.isFile() || !Number.isSafeInteger(index) || index >= entries.length) throw unresolved();
    const value = await readFile(join(dir, name), 'utf8');
    if (match[1] === 'idle') {
      if (value !== 'released') throw unresolved();
      relinquished.push(index);
    } else {
      const pid = Number(value);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff || String(pid) !== value) throw unresolved();
      owners[index] = pid;
    }
  }
  // Never mistake an absent predecessor for the end of the chain.
  if (!matchingNonce || !owners.length || Object.keys(owners).length !== owners.length ||
      relinquished.some(index => index >= owners.length)) throw unresolved();
  return { owners, relinquished: relinquished.sort((a, b) => a - b) };
}

export type OrcaPreparedOwner = 'live' | 'orphaned' | 'unknown';

/** Point-in-time local ownership only. The ledger must independently CAS the same preparation/revision. */
export async function inspectPreparedOrcaHome(prepared: OrcaPrepared): Promise<OrcaPreparedOwner> {
  try {
    if (!validPrepared(prepared)) return 'unknown';
    const paths = pathsFor(validateOrcaSession(prepared.session));
    const lease = await inspectLeaseIdentity(paths);
    const before = await inspectOwners(lease.dir, prepared.nonce);
    const last = before.owners.length - 1;
    const live = !before.relinquished.includes(last) && isLive(before.owners[last]!);
    const after = await inspectOwners(lease.dir, prepared.nonce);
    if (!isDeepStrictEqual(before, after) || !isDeepStrictEqual(lease, await inspectLeaseIdentity(paths))) return 'unknown';
    return live ? 'live' : 'orphaned';
  } catch {
    return 'unknown'; // Includes EPERM, broken/missing links and overlapping release or replacement.
  }
}

function acceptanceProof(a: OrcaAccepted) {
  const { requestId, orcaSessionId, delivery, chat, ...prepared } = a;
  const receipt = { preparedDigest: digest(prepared), requestId, orcaSessionId, delivery };
  if (!chat) return receipt;
  const { sessionId, operationId, fingerprint, commandFingerprint, epoch, fence } = chat;
  return { ...receipt, chat: { sessionId, operationId, fingerprint, epoch, fence,
    ...(commandFingerprint === undefined ? {} : { commandFingerprint }) } };
}

async function requireReceipt(paths: HomePaths, accepted: OrcaAccepted, dir?: string) {
  if (dir) {
    const proof = await optionalFile(join(dir, 'acceptance'));
    if (proof !== undefined) {
      if (!isDeepStrictEqual(JSON.parse(proof), acceptanceProof(accepted))) throw unresolved();
      return;
    }
  }
  if (await optionalFile(paths.accepted) !== digest(accepted)) throw unresolved();
}

/** Recover an acceptance receipt originally recorded by this exact lease. */
export async function recoverOrcaHomeAcceptance(p: OrcaPrepared): Promise<OrcaAccepted | undefined> {
  if (!validPrepared(p)) return;
  try {
    const id = validateOrcaSession(p.session), paths = pathsFor(id);
    const lease = await inspectLeaseIdentity(paths);
    if (await optionalFile(join(lease.dir, 'nonce')) !== p.nonce) return;
    const encoded = await optionalFile(join(lease.dir, 'acceptance'));
    if (!encoded) return;
    const { preparedDigest, requestId, orcaSessionId, delivery, chat } = JSON.parse(encoded);
    if (preparedDigest !== digest(p) || !isRequestId(requestId) || orcaSessionId !== id ||
        (delivery !== 'admitted_queued' && delivery !== 'admitted_submitted') ||
        (chat !== undefined && !validChatReceipt(chat, p.prompt)) ||
        !isDeepStrictEqual(lease, await inspectLeaseIdentity(paths))) return;
    return { ...p, requestId, orcaSessionId, delivery, ...(chat ? { chat } : {}) };
  } catch { /* The matching receipt could not be established. */ }
}

function isLive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) {
    if (code(err) === 'ESRCH') return false;
    throw unresolved();
  }
}

// Append to an immutable owner chain inside ONE lease incarnation. A stopped
// observer explicitly relinquishes its generation. Otherwise only ESRCH proves
// death; a heartbeat timeout or a PID reused by another process never suffices.
async function claimStale(paths: HomePaths, dir: string, authorize: () => Promise<void>) {
  let generation = 0;
  for (;;) {
    const next = join(dir, 'owner-' + (generation + 1));
    const successor = await optionalFile(next);
    if (successor !== undefined) { generation++; continue; }

    const owner = await readFile(join(dir, 'owner-' + generation), 'utf8');
    const pid = Number(owner);
    if (!Number.isSafeInteger(pid) || pid <= 0 || String(pid) !== owner) throw unresolved();
    const idle = await optionalFile(join(dir, 'idle-' + generation));
    if (idle !== 'released' && isLive(pid)) {
      throw new OrcaAskError('Orca Home busy with a live owner.', 'target_busy');
    }
    await authorize();

    // Atomically publish a complete pid. Racing readers cannot see an empty
    // owner file, and delayed contenders cannot append to a replacement lease.
    const claimant = join(dir, 'claim-' + randomUUID());
    await writeFile(claimant, String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      await link(claimant, next);
    } catch (err) {
      if (code(err) === 'EEXIST') { generation++; continue; }
      throw err;
    } finally {
      await unlink(claimant).catch(() => {}); // Private scratch; removed with the lease.
    }
    if (await currentLease(paths) !== dir) throw unresolved();
    return generation + 1;
  }
}

// Only the active owner may unlink the public name. No live claimant can be
// succeeded until it publishes idle or exits. Retired directories are unique
// and their cleanup can never touch another writer's state.
async function release(paths: HomePaths, dir: string) {
  if (await currentLease(paths) !== dir) throw unresolved();
  await unlink(paths.lock);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

const requireNonce = async (dir: string, nonce: string) => {
  if (await readFile(join(dir, 'nonce'), 'utf8') !== nonce) throw unresolved();
};

function terminalBinding(dir: string, accepted: OrcaAccepted, proof: OrcaTerminal, generation: number, pid: number) {
  return digest([basename(dir), accepted, proof, generation, pid]);
}

async function readTerminalProof(dir: string, accepted: OrcaAccepted, encoded: string,
  authority: 'stop' | 'bodyless' = 'stop'): Promise<OrcaTerminal> {
  const { version, proof, generation, pid, binding } = JSON.parse(encoded);
  const proofMatches = authority === 'stop' ? isExclusiveTerminalProof(accepted, proof) : isBodylessTerminalProof(accepted, proof);
  if (version !== 1 || !proofMatches || !Number.isSafeInteger(generation) || generation < 0 ||
      !Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff ||
      binding !== terminalBinding(dir, accepted, proof, generation, pid)) throw unresolved();
  const owner = join(dir, 'owner-' + generation);
  if (!(await lstat(owner)).isFile() || await readFile(owner, 'utf8') !== String(pid)) throw unresolved();
  return proof;
}

/** Recover the original terminal data only from its exact accepted lease. */
export async function recoverStoppedOrcaTerminal(accepted: OrcaAccepted): Promise<OrcaTerminal | undefined> {
  try {
    if (!validPrepared(accepted) || accepted.session !== 'orca_session_id:' + accepted.orcaSessionId) return;
    const paths = pathsFor(validateOrcaSession(accepted.session));
    const lease = await inspectLeaseIdentity(paths);
    await requireNonce(lease.dir, accepted.nonce);
    await requireReceipt(paths, accepted, lease.dir);
    const encoded = await optionalFile(join(lease.dir, 'stopped-terminal'));
    if (!encoded || /^[a-f0-9]{64}$/u.test(encoded)) return; // Legacy digests need the ledger proof.
    const proof = await readTerminalProof(lease.dir, accepted, encoded);
    if (isDeepStrictEqual(lease, await inspectLeaseIdentity(paths))) return proof;
  } catch { /* Missing or contradictory proof leaves the request fenced. */ }
}

/** Recover an exact own failure/refusal proof without granting answer-body authority. */
export async function recoverBodylessOrcaTerminal(accepted: OrcaAccepted): Promise<OrcaTerminal | undefined> {
  try {
    if (!validPrepared(accepted) || accepted.session !== 'orca_session_id:' + accepted.orcaSessionId) return;
    const paths = pathsFor(validateOrcaSession(accepted.session));
    const lease = await inspectLeaseIdentity(paths);
    await requireNonce(lease.dir, accepted.nonce);
    await requireReceipt(paths, accepted, lease.dir);
    const encoded = await optionalFile(join(lease.dir, 'home-terminal')) ??
      await optionalFile(join(lease.dir, 'stopped-terminal'));
    if (!encoded || /^[a-f0-9]{64}$/u.test(encoded)) return;
    const proof = await readTerminalProof(lease.dir, accepted, encoded, 'bodyless');
    if (isDeepStrictEqual(lease, await inspectLeaseIdentity(paths))) return proof;
  } catch { /* Missing or contradictory proof leaves the request fenced. */ }
}

async function claimExistingHome(paths: HomePaths, accepted: OrcaAccepted | undefined, guarded: boolean) {
  try {
    const dir = await currentLease(paths);
    if (accepted) {
      const authorize = async () => {
        await requireNonce(dir, accepted.nonce);
        await requireReceipt(paths, accepted, dir);
      };
      await authorize();
      return { dir, generation: await claimStale(paths, dir, authorize) };
    }
    // A process can die before it writes any prepared row. Only leases
    // from the guarded protocol with no admission marker are reclaimable.
    await claimStale(paths, dir, async () => {
      if (!guarded || await optionalFile(join(dir, 'pre-admission')) !== 'guarded' ||
          await optionalFile(join(dir, 'admission-started')) !== undefined) throw unresolved();
    });
    await release(paths, dir);
    throw new OrcaAskError('Retired an unstarted Orca Home lease.', 'not_sent');
  } catch (error) {
    if (error instanceof OrcaAskError) throw error;
    // A legitimate owner can finish between observing and claiming its lease.
    if (code(error) === 'ENOENT' && await lstat(paths.lock).then(() => false, err => code(err) === 'ENOENT')) {
      throw new OrcaAskError('Orca Home lease is no longer present.', accepted ? 'resume_wait' : 'not_sent');
    }
    throw unresolved(); // Includes CP3 ownerless locks.
  }
}

async function createHomeLease(paths: HomePaths, nonce: string, guarded: boolean) {
  const dir = paths.prefix + randomUUID();
  await mkdir(dir, { mode: 0o700 });
  try {
    await writeFile(join(dir, 'nonce'), nonce, { mode: 0o600 });
    await writeFile(join(dir, 'owner-0'), String(process.pid), { mode: 0o600 });
    if (guarded) await writeFile(join(dir, 'pre-admission'), 'guarded', { mode: 0o600 });
    // CP3 mkdir-based processes also respect this shared OS-user-wide name.
    await symlink(dir, paths.lock, 'junction');
    return { dir, generation: 0 };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    if (code(err) !== 'EEXIST') throw unresolved();
    return claimExistingHome(paths, undefined, guarded);
  }
}

export async function acquireOrcaHome(id: string, nonce: string, accepted?: OrcaAccepted, guarded = false) {
  if (accepted && (accepted.orcaSessionId !== id || accepted.nonce !== nonce)) throw unresolved();
  const paths = pathsFor(id);
  await mkdir(paths.parent, { recursive: true, mode: 0o700 });
  // Only a fresh send can publish a lease. A stale accepted snapshot may
  // outlive terminal persistence and retirement of the original lease.
  const { dir, generation } = accepted
    ? await claimExistingHome(paths, accepted, guarded)
    : await createHomeLease(paths, nonce, guarded);
  return {
    release: () => release(paths, dir),
    preserve: () => writeFile(join(dir, 'idle-' + generation), 'released', { flag: 'wx', mode: 0o600 }),
    armAdmission: () => writeFileAtomic(join(dir, 'admission-started'), 'armed'),
    // Retain proof even if this process dies before its inbound ledger CAS.
    // The lease carries only receipt metadata and a digest of the prepared row.
    async recordAcceptance(a: OrcaAccepted) {
      await writeFileAtomic(join(dir, 'acceptance'), JSON.stringify(acceptanceProof(a)));
      await writeFileAtomic(paths.accepted, digest(a));
    },
    async recordVerification(a: OrcaAccepted, answer: OrcaVerified) {
      const file = join(dir, 'verified');
      const hash = verifiedDigest(a, answer);
      const previous = await optionalFile(file);
      if (previous === undefined) await writeFileAtomic(file, hash);
      else if (previous !== hash) throw unresolved();
    },
    async recordStoppedTerminal(a: OrcaAccepted, proof: OrcaTerminal) {
      if (a.orcaSessionId !== id || a.nonce !== nonce || !isExclusiveTerminalProof(a, proof)) throw unresolved();
      const file = join(dir, 'stopped-terminal');
      const previous = await optionalFile(file);
      if (previous !== undefined && previous !== digest([a, proof])) {
        if (!isDeepStrictEqual(await readTerminalProof(dir, a, previous), proof)) throw unresolved();
        return;
      }
      // Keep the normalized terminal receipt with its binding. The runtime
      // may lose its copy while this lease still holds the transcript fence.
      await writeFileAtomic(file, JSON.stringify({ version: 1, proof, generation, pid: process.pid,
        binding: terminalBinding(dir, a, proof, generation, process.pid) }));
    },
    async recordBodylessTerminal(a: OrcaAccepted, proof: OrcaTerminal) {
      if (a.orcaSessionId !== id || a.nonce !== nonce || !isBodylessTerminalProof(a, proof)) throw unresolved();
      const file = join(dir, 'home-terminal');
      const previous = await optionalFile(file);
      if (previous !== undefined && previous !== digest([a, proof])) {
        if (!isDeepStrictEqual(await readTerminalProof(dir, a, previous, 'bodyless'), proof)) throw unresolved();
        return;
      }
      await writeFileAtomic(file, JSON.stringify({ version: 1, proof, generation, pid: process.pid,
        binding: terminalBinding(dir, a, proof, generation, process.pid) }));
    },
  };
}

export type OrcaVerifiedRelease = 'cleared' | 'absent' | 'busy' | 'unmatched';

/** Called only with the channel ledger's durable accepted AND verified records. No Orca RPC. */
export async function releaseVerifiedOrcaHome(a: OrcaAccepted, answer: OrcaVerified): Promise<OrcaVerifiedRelease> {
  try {
    const id = validateOrcaSession(a.session);
    if (a.version !== 1 || id !== a.orcaSessionId || !isRequestId(a.nonce) || !isRequestId(a.requestId) ||
        typeof a.dispatchToken !== 'string' || !a.dispatchToken.trim() || typeof a.runtimeId !== 'string' ||
        !a.runtimeId.trim() || typeof a.prompt !== 'string' || !a.prompt.includes('[bridge-reply ' + a.nonce + ']') ||
        !Array.isArray(a.baseline?.entries) || typeof a.baseline.limited !== 'boolean' ||
        (a.delivery !== 'admitted_queued' && a.delivery !== 'admitted_submitted') ||
        (a.chat !== undefined && !validChatReceipt(a.chat, a.prompt)) ||
        !answer || answer.requestId !== a.requestId || answer.orcaSessionId !== id ||
        typeof answer.text !== 'string' || !answer.text.trim()) return 'unmatched';
    const paths = pathsFor(id);
    let dir: string;
    try { dir = await currentLease(paths); }
    catch (err) { if (code(err) === 'ENOENT') return 'absent'; throw err; }
    if (await optionalFile(join(dir, 'verified')) !== verifiedDigest(a, answer)) return 'unmatched';
    await claimStale(paths, dir, async () => {
      await requireNonce(dir, a.nonce);
      await requireReceipt(paths, a, dir);
    });
    await release(paths, dir);
    return 'cleared';
  } catch (err) {
    return err instanceof OrcaAskError && err.disposition === 'target_busy' ? 'busy' : 'unmatched';
  }
}

/** Called with durable proof of non-admission for a stopped guarded attempt. */
export async function releaseUnstartedOrcaHome(p: OrcaPrepared): Promise<OrcaVerifiedRelease> {
  if (!validPrepared(p)) return 'unmatched';
  return releaseStoppedLease(p, async (dir) => {
    if (await optionalFile(join(dir, 'pre-admission')) !== 'guarded') throw unresolved();
  });
}

/** The ledger row and the matching lease independently hold terminal proof. */
export async function releaseStoppedOrcaHome(a: OrcaAccepted, proof: OrcaTerminal): Promise<OrcaVerifiedRelease> {
  if (!validPrepared(a) || !isExclusiveTerminalProof(a, proof)) return 'unmatched';
  return releaseStoppedLease(a, async (dir, paths) => {
    await requireReceipt(paths, a, dir);
    const encoded = await optionalFile(join(dir, 'stopped-terminal'));
    if (encoded === undefined || encoded !== digest([a, proof]) &&
        !isDeepStrictEqual(await readTerminalProof(dir, a, encoded), proof)) throw unresolved();
  });
}

export async function releaseBodylessOrcaHome(a: OrcaAccepted, proof: OrcaTerminal): Promise<OrcaVerifiedRelease> {
  if (!validPrepared(a) || !isBodylessTerminalProof(a, proof)) return 'unmatched';
  return releaseStoppedLease(a, async (dir, paths) => {
    await requireReceipt(paths, a, dir);
    const encoded = await optionalFile(join(dir, 'home-terminal')) ?? await optionalFile(join(dir, 'stopped-terminal'));
    if (encoded === undefined || encoded !== digest([a, proof]) &&
        !isDeepStrictEqual(await readTerminalProof(dir, a, encoded, 'bodyless'), proof)) throw unresolved();
  });
}

async function releaseStoppedLease(p: OrcaPrepared, proof: (dir: string, paths: HomePaths) => Promise<void>): Promise<OrcaVerifiedRelease> {
  try {
    const paths = pathsFor(validateOrcaSession(p.session));
    const dir = await currentLease(paths).catch(err => { if (code(err) !== 'ENOENT') throw err; });
    if (!dir) return 'absent';
    // Cleanup of an old request must leave a later lease and its owner intact.
    const nonce = await optionalFile(join(dir, 'nonce'));
    if (isRequestId(nonce) && nonce !== p.nonce) return 'absent';
    if (nonce !== p.nonce) throw unresolved();
    await proof(dir, paths);
    await claimStale(paths, dir, async () => {
      await requireNonce(dir, p.nonce);
      await proof(dir, paths);
    });
    await release(paths, dir);
    return 'cleared';
  } catch (err) {
    return err instanceof OrcaAskError && err.disposition === 'target_busy' ? 'busy' : 'unmatched';
  }
}
