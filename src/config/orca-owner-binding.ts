import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { writeFileAtomic } from '../platform/atomic-write';
import { isRootConfig, withConfigFileLock } from './profile-store';
import { normalizeProfileConfig, type RootConfig } from './profile-schema';
import { orcaOwnerOpenId, type OrcaOwnerCandidate, type OrcaOwnerBinding } from './orca-owner-binding-schema';

const ttlMs = 5 * 60_000;
const codePrefix = 'LCOP-';

export const orcaOwnerPairCommand = '/pair-owner';
export const orcaOwnerPairTraffic = /\/pair-owner\b|LCOP-[a-f0-9]{32}/iu;
const exactClaim = /^\/pair-owner (LCOP-[a-f0-9]{32})$/u;

export interface OrcaOwnerSelection {
  configPath: string;
  profile: string;
  appId: string;
  session: string;
}

interface Target {
  configPath: string;
  root: RootConfig;
  stored: RootConfig['profiles'][string];
  state: OrcaOwnerBinding;
  scope: string;
}

type Bound = Extract<OrcaOwnerBinding, { phase: 'bound' }>;

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function readTarget(selection: OrcaOwnerSelection): Target {
  const { profile, appId, session } = selection;
  const configPath = join(realpathSync(dirname(selection.configPath)), basename(selection.configPath));
  if (!lstatSync(configPath).isFile()) throw new Error('Owner pairing requires a regular config file.');
  const root: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!isRootConfig(root) || !Object.hasOwn(root.profiles, profile)) throw new Error('Owner-pairing profile not found.');
  const stored = root.profiles[profile]!;
  const current = normalizeProfileConfig(stored);
  const state = current.orca?.ownerBinding;
  if (!state || current.agentKind !== 'orca' || current.mode !== 'personal' || current.orca?.dmOnly !== true ||
      current.orca.mentionGroups !== undefined || current.accounts.app.id !== appId || current.orca.session !== session) {
    throw new Error('App, profile, Home or DM-only policy differs from the owner-pairing selection.');
  }
  assertDedicatedOwnerTarget(root, profile, appId, session);
  const { allowedUsers, allowedChats, admins } = stored.access ?? {};
  const expectedUsers = state.phase === 'bound' ? [state.openId] : [];
  if (!Array.isArray(allowedChats) || allowedChats.length || !Array.isArray(admins) || admins.length ||
      !Array.isArray(allowedUsers) || allowedUsers.length !== expectedUsers.length ||
      allowedUsers[0] !== expectedUsers[0]) {
    throw new Error('Owner pairing cannot replace existing access grants.');
  }
  const scope = hash(JSON.stringify([configPath, profile, state.profileId, appId, current.accounts.app.tenant, session]));
  return { configPath, root, stored, state, scope };
}

export function assertDedicatedOwnerTarget(root: RootConfig, profile: string, appId: string, session: string): void {
  if (Object.entries(root.profiles).some(([name, sibling]) => name !== profile &&
      (sibling.accounts?.app?.id === appId || sibling.orca?.session === session))) {
    throw new Error('Owner pairing requires an App and Home dedicated to the selected profile.');
  }
}

function locked<T>(selection: OrcaOwnerSelection, op: (target: Target) => T | Promise<T>): Promise<T> {
  return withConfigFileLock(selection.configPath, async () => op(readTarget(selection)));
}

async function syncDirectory(path: string): Promise<void> {
  // Windows Node does not support opening a directory for fsync. The existing
  // atomic writer still flushes file data and publishes it with a single rename.
  if (process.platform === 'win32') return;
  const dir = await open(dirname(path), 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

async function persist(target: Target, state: OrcaOwnerBinding, openId?: string): Promise<void> {
  target.stored.orca!.ownerBinding = state;
  if (openId) target.stored.access = { ...target.stored.access, allowedUsers: [openId] };
  await writeFileAtomic(target.configPath, `${JSON.stringify(target.root, null, 2)}\n`, { mode: 0o600 });
  await syncDirectory(target.configPath);
}

type OwnerStatus =
  | { phase: 'ready' | 'cancelled' | 'expired' | 'changed' }
  | { phase: 'pending'; expiresAt: number }
  | { phase: 'claimed'; expiresAt: number; candidate: OrcaOwnerCandidate; attempt: string }
  | { phase: 'bound'; openId: string };

function describe(target: Target): OwnerStatus {
  const { state, scope } = target;
  if (state.phase === 'ready' || state.phase === 'cancelled') return { phase: state.phase };
  if (!('scope' in state) || state.scope !== scope) return { phase: 'changed' };
  if (state.phase === 'bound') return { phase: 'bound', openId: state.openId };
  if (Date.now() >= state.expiresAt || Date.now() < state.issuedAt) return { phase: 'expired' };
  if (state.phase === 'pending') return { phase: 'pending', expiresAt: state.expiresAt };
  return { phase: 'claimed', expiresAt: state.expiresAt, candidate: state.candidate, attempt: state.attempt };
}

export function orcaOwnerStatus(selection: OrcaOwnerSelection): Promise<OwnerStatus> {
  return locked(selection, async target => {
    const status = describe(target);
    // If the writer died after rename, certify the complete snapshot under
    // the same lock before announcing it as bound.
    if (status.phase === 'bound') await syncDirectory(target.configPath);
    return status;
  });
}

export function beginOrcaOwnerPairing(selection: OrcaOwnerSelection): Promise<{ code: string; expiresAt: number }> {
  return locked(selection, async target => {
    const phase = describe(target).phase;
    if (target.state.phase === 'bound') throw new Error('This profile already has an owner binding.');
    if (phase === 'pending' || phase === 'claimed') throw new Error('Cancel the current attempt or let it expire before starting again.');
    const code = codePrefix + randomBytes(16).toString('hex');
    const issuedAt = Date.now();
    const expiresAt = issuedAt + ttlMs;
    await persist(target, { profileId: target.state.profileId, phase: 'pending', scope: target.scope,
      attempt: randomUUID(), issuedAt, expiresAt, verifier: hash(code) });
    return { code, expiresAt };
  });
}

export function cancelOrcaOwnerPairing(selection: OrcaOwnerSelection): Promise<void> {
  return locked(selection, async target => {
    if (target.state.phase === 'bound') throw new Error('This profile already has an owner binding.');
    await persist(target, { phase: 'cancelled', profileId: target.state.profileId });
  });
}

export function confirmOrcaOwnerPairing(selection: OrcaOwnerSelection, attempt: string): Promise<string> {
  return locked(selection, async target => {
    const state = target.state;
    if (state.phase !== 'claimed' || state.attempt !== attempt || describe(target).phase !== 'claimed') {
      throw new Error('The reviewed candidate is no longer available.');
    }
    const openId = state.candidate.openId;
    await persist(target, { phase: 'bound', profileId: state.profileId, scope: target.scope, openId }, openId);
    return openId;
  });
}

interface ClaimEvent {
  app_id?: unknown;
  sender?: { sender_type?: unknown; sender_id?: { open_id?: unknown } };
  message?: {
    chat_type?: unknown; chat_id?: unknown; message_type?: unknown; message_id?: unknown;
    content?: unknown; create_time?: unknown;
  };
}

/** Called with the original event from the authenticated SDK dispatcher. */
export async function claimOrcaOwnerPairing(
  selection: OrcaOwnerSelection, profileId: string, raw: unknown, botOpenId?: string,
): Promise<void> {
  const event = raw as ClaimEvent | undefined;
  const message = event?.message;
  const openId = event?.sender?.sender_id?.open_id;
  if (event?.app_id !== selection.appId || event.sender?.sender_type !== 'user' || !botOpenId ||
      typeof openId !== 'string' || !orcaOwnerOpenId.test(openId) || openId === botOpenId ||
      message?.chat_type !== 'p2p' || message.message_type !== 'text' ||
      typeof message.chat_id !== 'string' || !/^oc_[A-Za-z0-9_-]+$/u.test(message.chat_id) ||
      typeof message.message_id !== 'string' || !/^om_[A-Za-z0-9_-]+$/u.test(message.message_id) ||
      typeof message.create_time !== 'string' || !/^\d+$/u.test(message.create_time) ||
      typeof message.content !== 'string') return;
  let text: unknown;
  try { text = JSON.parse(message.content)?.text; } catch { return; }
  const code = typeof text === 'string' && exactClaim.exec(text)?.[1];
  if (!code) return;
  const sentAt = Number(message.create_time);
  const candidate = { openId, chatId: message.chat_id, messageId: message.message_id };
  await locked(selection, async target => {
    const state = target.state;
    if (state.phase !== 'pending' || state.profileId !== profileId || describe(target).phase !== 'pending' ||
        sentAt < state.issuedAt || sentAt >= state.expiresAt || sentAt > Date.now() ||
        !timingSafeEqual(Buffer.from(hash(code), 'hex'), Buffer.from(state.verifier, 'hex'))) return;
    const { scope, attempt, issuedAt, expiresAt } = state;
    await persist(target, { profileId, phase: 'claimed', scope, attempt, issuedAt, expiresAt, candidate });
  });
}

function isBoundTo(target: Target, expected: Bound): boolean {
  const { state, scope } = target;
  return state.phase === 'bound' && state.profileId === expected.profileId &&
    state.openId === expected.openId && state.scope === expected.scope && state.scope === scope;
}

/** A running connection can lose its grant, and only a new connection can acquire one. */
export async function loadOrcaOwnerGrant(
  selection: OrcaOwnerSelection, state: OrcaOwnerBinding,
): Promise<((openId: string) => boolean) | undefined> {
  if (state.phase !== 'bound') return;
  const active = await locked(selection, async target => {
    if (!isBoundTo(target, state)) return false;
    await syncDirectory(target.configPath);
    return true;
  }).catch(() => false);
  if (!active) return;
  let revoked = false;
  return openId => {
    if (revoked || openId !== state.openId) return false;
    // The verifier only revokes an already durable claim. A different config
    // appearing between checkpoints cannot authorize a new source.
    try { revoked = !isBoundTo(readTarget(selection), state); } catch { revoked = true; }
    return !revoked;
  };
}
