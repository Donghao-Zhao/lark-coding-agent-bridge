import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';

export type OrcaAnswerRecoveryResult = 'recovered' | 'refused' | 'deferred' | 'terminal';
type RequestState = 'pending' | 'claimed' | 'completed';
interface RequestRecord {
  version: 1;
  requestId: string;
  appId: string;
  sourceMessageId: string;
  createdAt: number;
  expiresAt: number;
  state: RequestState;
  outcome?: OrcaAnswerRecoveryResult;
}

const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
const requestLifetimeMs = 3 * 60_000;
const pollMs = 100;

function requestFile(ledgerFile: string, requestId: string) {
  return join(dirname(ledgerFile), 'answer-recovery', requestId + '.json');
}

function validRequest(value: unknown): value is RequestRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.version === 1 && typeof r.requestId === 'string' && requestIdPattern.test(r.requestId) &&
    typeof r.appId === 'string' && !!r.appId.trim() && !r.appId.includes('\0') &&
    typeof r.sourceMessageId === 'string' && !!r.sourceMessageId.trim() && !r.sourceMessageId.includes('\0') &&
    Number.isSafeInteger(r.createdAt) && Number.isSafeInteger(r.expiresAt) &&
    (r.state === 'pending' || r.state === 'claimed' || r.state === 'completed') &&
    (r.state === 'completed' ? ['recovered', 'refused', 'deferred', 'terminal'].includes(String(r.outcome)) : r.outcome === undefined) &&
    Object.keys(r).every(key => ['version', 'requestId', 'appId', 'sourceMessageId', 'createdAt', 'expiresAt', 'state', 'outcome'].includes(key));
}

async function ensureControlDirectory(ledgerFile: string) {
  const directory = join(dirname(ledgerFile), 'answer-recovery');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('orca_recovery_control_unavailable');
  await chmod(directory, 0o700).catch(() => {});
  return directory;
}

async function readRequest(file: string): Promise<RequestRecord | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    return validRequest(value) ? value : undefined;
  } catch { return undefined; }
}

/** Create one exact app/source request for a live dispatcher to claim. */
export async function createOrcaAnswerRecoveryRequest(ledgerFile: string, appId: string, sourceMessageId: string) {
  if (!appId.trim() || appId.includes('\0') || !sourceMessageId.trim() || sourceMessageId.includes('\0')) {
    throw new Error('orca_recovery_control_invalid_target');
  }
  await ensureControlDirectory(ledgerFile);
  const requestId = randomUUID();
  const file = requestFile(ledgerFile, requestId);
  const createdAt = Date.now();
  const request: RequestRecord = { version: 1, requestId, appId, sourceMessageId, createdAt,
    expiresAt: createdAt + requestLifetimeMs, state: 'pending' };
  await writeFileAtomic(file, JSON.stringify(request), { mode: 0o600 });
  return { requestId, file };
}

/** Claim one pending operator request using the shared per-file lock. */
export async function claimNextOrcaAnswerRecoveryRequest(ledgerFile: string): Promise<{ file: string; request: RequestRecord } | undefined> {
  const directory = join(dirname(ledgerFile), 'answer-recovery');
  let entries: string[];
  try { entries = await readdir(directory); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  const names = entries.filter(name => name.endsWith('.json') && requestIdPattern.test(name.slice(0, -5))).sort();
  for (const name of names) {
    const file = join(directory, name);
    let claimed: RequestRecord | undefined;
    await withConfigFileLock(file, async () => {
      const current = await readRequest(file);
      if (!current || current.state !== 'pending') return;
      if (Date.now() >= current.expiresAt) {
        await writeFileAtomic(file, JSON.stringify({ ...current, state: 'completed', outcome: 'deferred' }), { mode: 0o600 });
        return;
      }
      claimed = { ...current, state: 'claimed' };
      await writeFileAtomic(file, JSON.stringify(claimed), { mode: 0o600 });
    });
    if (claimed) return { file, request: claimed };
  }
}

export async function finishOrcaAnswerRecoveryRequest(
  file: string, requestId: string, outcome: OrcaAnswerRecoveryResult,
): Promise<void> {
  await withConfigFileLock(file, async () => {
    const current = await readRequest(file);
    if (!current || current.requestId !== requestId || current.state !== 'claimed') return;
    await writeFileAtomic(file, JSON.stringify({ ...current, state: 'completed', outcome }), { mode: 0o600 });
  });
}

export async function discardCompletedOrcaAnswerRecoveryRequest(file: string, requestId: string): Promise<void> {
  await withConfigFileLock(file, async () => {
    const current = await readRequest(file);
    if (current?.requestId === requestId && current.state === 'completed') await unlink(file).catch(() => {});
  });
}

/** Wait for one service result; claimed+timeout is explicitly still unknown. */
export async function waitForOrcaAnswerRecoveryRequest(file: string, timeoutMs = requestLifetimeMs):
  Promise<{ requestId: string; outcome: OrcaAnswerRecoveryResult }> {
  const request = await readRequest(file);
  if (!request) throw new Error('orca_recovery_control_unavailable');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await readRequest(file);
    if (!current || current.requestId !== request.requestId) throw new Error('orca_recovery_control_unavailable');
    if (current.state === 'completed' && current.outcome) return { requestId: current.requestId, outcome: current.outcome };
    await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
  await withConfigFileLock(file, async () => {
    const current = await readRequest(file);
    if (current?.requestId === request.requestId && current.state === 'pending') {
      await writeFileAtomic(file, JSON.stringify({ ...current, state: 'completed', outcome: 'deferred' }), { mode: 0o600 });
    }
  });
  return { requestId: request.requestId, outcome: 'deferred' };
}
