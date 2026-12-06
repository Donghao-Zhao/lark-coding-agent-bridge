import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '../../platform/atomic-write';
import { canonicalizeJcs } from '../../session/jcs';
import { OrcaAskError, type OrcaAccepted, type OrcaPrepared, type OrcaVerified } from './checkpoint';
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
    if (name === 'verified' && entry.isFile()) continue;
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

async function requireReceipt(paths: HomePaths, accepted: OrcaAccepted) {
  if (await optionalFile(paths.accepted) !== digest(accepted)) throw unresolved();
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
async function claimStale(paths: HomePaths, dir: string, accepted?: OrcaAccepted) {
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
    if (!accepted || await readFile(join(dir, 'nonce'), 'utf8') !== accepted.nonce) throw unresolved();
    await requireReceipt(paths, accepted);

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

export async function acquireOrcaHome(id: string, nonce: string, accepted?: OrcaAccepted) {
  const paths = pathsFor(id);
  await mkdir(paths.parent, { recursive: true, mode: 0o700 });
  if (accepted) await requireReceipt(paths, accepted);
  const fresh = paths.prefix + randomUUID();
  await mkdir(fresh, { mode: 0o700 });
  let dir = fresh;
  let generation = 0;
  try {
    await writeFile(join(fresh, 'nonce'), nonce, { mode: 0o600 });
    await writeFile(join(fresh, 'owner-0'), String(process.pid), { mode: 0o600 });
    // CP3 mkdir-based processes also respect this shared OS-user-wide name.
    await symlink(fresh, paths.lock, 'junction');
  } catch (err) {
    await rm(fresh, { recursive: true, force: true });
    if (code(err) !== 'EEXIST') throw unresolved();
    try {
      dir = await currentLease(paths);
      generation = await claimStale(paths, dir, accepted);
    } catch (error) {
      if (error instanceof OrcaAskError) throw error;
      // A legitimate owner can finish between our failed symlink and inspection.
      // Keep a new inbound eligible when the public lock has actually disappeared.
      if (code(error) === 'ENOENT' && await lstat(paths.lock).then(() => false, err => code(err) === 'ENOENT')) {
        throw new OrcaAskError('Orca Home changed before acquisition.', accepted ? 'resume_wait' : 'not_sent');
      }
      throw unresolved(); // Includes CP3 ownerless locks.
    }
  }
  if (accepted && dir === fresh) {
    try { await requireReceipt(paths, accepted); } catch (err) { await release(paths, dir); throw err; }
  }
  return {
    release: () => release(paths, dir),
    preserve: () => writeFile(join(dir, 'idle-' + generation), 'released', { flag: 'wx', mode: 0o600 }),
    // One digest per Home independently binds the authentic receipt to every
    // immutable ledger field. Never write prompt/history/answer content here.
    recordAcceptance: (a: OrcaAccepted) => writeFileAtomic(paths.accepted, digest(a)),
    async recordVerification(a: OrcaAccepted, answer: OrcaVerified) {
      const file = join(dir, 'verified');
      const hash = verifiedDigest(a, answer);
      const previous = await optionalFile(file);
      if (previous === undefined) await writeFileAtomic(file, hash);
      else if (previous !== hash) throw unresolved();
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
    await requireReceipt(paths, a);
    await claimStale(paths, dir, a);
    await release(paths, dir);
    return 'cleared';
  } catch (err) {
    return err instanceof OrcaAskError && err.disposition === 'target_busy' ? 'busy' : 'unmatched';
  }
}
