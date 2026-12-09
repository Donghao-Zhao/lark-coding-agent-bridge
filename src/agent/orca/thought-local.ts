import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeJcs } from '../../session/jcs';
import type { OrcaAccepted } from './checkpoint';
import { desktopTurnFromHistory, type OrcaDesktopTurn } from './desktop-stop-proof';
import { isRecord } from './prepared';
import type { OrcaExecutionExpectation } from './tool-trial';
import { canReadOrcaThought, ORCA_THOUGHT_HISTORY_LIMIT, ORCA_THOUGHT_HISTORY_PAGES, projectOrcaThoughtHistory,
  readOrcaTraceItemDetail, supportsThoughtAcrossGap, type OrcaThoughtSample, type OrcaThoughtSnapshot } from './thought-history';

const supportedVersion = '1.4.298';
const socketDeadlineMs = 4_000;
const maxFrameBytes = 1024 * 1024; // Same limit as Orca's local RPC transport.
const runtimeFile = 'orca-runtime.json';
const generic = { kind: 'generic' } as const;
const transient = { kind: 'transient' } as const;
const fenced = { kind: 'fenced' } as const;

type Endpoint = { runtimeId: string; path: string; authToken: string };
type Source = { runtimeId: string; sourceId: string };
type Method = 'status.get' | 'agentSession.history' | 'agentSession.item' | 'agentSession.cancel';

class RuntimeFence extends Error {}
class InterruptedHistoryRead extends Error {}

function discardHistoryMessageContent(result: unknown) {
  if (!isRecord(result) || !isRecord(result.page) || !Array.isArray(result.page.items)) return;
  for (const item of result.page.items) {
    if (!isRecord(item) || !isRecord(item.body) || item.body.kind !== 'message') continue;
    // Placement uses the row identity and role. Progress uses lifecycle, so
    // message blocks need not survive transport parsing or accumulate by page.
    const { kind, role, state, completedAt } = item.body;
    item.body = { kind, role, state, completedAt };
  }
}

async function privateDir(path: string, uid: number) {
  const stat = await lstat(path);
  return stat.uid === uid && stat.isDirectory() && (stat.mode & 0o077) === 0;
}

async function readEndpoint(path: string, runtimeId: string): Promise<Endpoint> {
  const uid = process.getuid?.();
  if (uid === undefined || !await privateDir(path, uid)) throw new RuntimeFence();
  const handle = await open(join(path, runtimeFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let metadata: unknown;
  try {
    const info = await handle.stat();
    if (info.uid !== uid || !info.isFile() || (info.mode & 0o077) !== 0 || info.size > 16_384) throw new RuntimeFence();
    metadata = JSON.parse(await handle.readFile('utf8'));
  } finally {
    await handle.close();
  }
  if (!isRecord(metadata) || metadata.runtimeId !== runtimeId || !Array.isArray(metadata.transports) ||
      typeof metadata.authToken !== 'string' || !metadata.authToken || metadata.authToken.length > 4096) throw new RuntimeFence();
  const transport = metadata.transports.find(t => isRecord(t) && t.kind === 'unix');
  const endpoint: unknown = transport?.endpoint;
  if (typeof endpoint !== 'string' || !isAbsolute(endpoint)) throw new RuntimeFence();
  const parent = dirname(endpoint);
  // Orca relocates long paths into this private two-level directory under /tmp.
  const short = dirname(parent) === `/tmp/.orca-daemon-${uid}` && /^[a-f0-9]{12}$/.test(parent.slice(dirname(parent).length + 1));
  if (await realpath(parent) !== path && !(short && await privateDir(dirname(parent), uid))) throw new RuntimeFence();
  const socket = await lstat(endpoint);
  if (!await privateDir(parent, uid) || !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) throw new RuntimeFence();
  return { runtimeId, path: endpoint, authToken: metadata.authToken };
}

function localRpc(endpoint: Endpoint, method: Method, signal: AbortSignal, options: {
  source?: Source; params?: Record<string, unknown>; deadline: number; maxBytes?: number; mayWrite?: () => boolean;
}): Promise<{ result: unknown; bytes: number }> {
  if (signal.aborted) return Promise.reject(new Error('orca-thought-cancelled'));
  const timeoutMs = Math.ceil(options.deadline - performance.now());
  if (timeoutMs <= 0) return Promise.reject(new RuntimeFence());
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = createConnection(endpoint.path);
    let pending = '';
    let bytes = 0;
    let done = false;
    let sent = false;
    // There is no completion receipt after a deadline. Leave further reads
    // disabled for this request rather than overlap an unconfirmed server read.
    const timeout = setTimeout(() => finish(new RuntimeFence()), timeoutMs);
    function finish(error?: Error, value?: unknown) {
      if (done) return;
      done = true;
      pending = '';
      clearTimeout(timeout);
      signal.removeEventListener('abort', unavailable);
      socket.destroy();
      if (error) reject(error);
      else resolve({ result: value, bytes });
    }
    function unavailable() { finish(new Error('orca-thought-rpc-unavailable')); }
    signal.addEventListener('abort', unavailable, { once: true });
    socket.setEncoding('utf8');
    function disconnected() {
      if (sent && bytes === 0 && method === 'agentSession.history') finish(new InterruptedHistoryRead());
      else unavailable();
    }
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') disconnected();
      else unavailable();
    });
    socket.on('close', disconnected);
    socket.once('connect', () => {
      if (signal.aborted) return unavailable();
      if (performance.now() >= options.deadline) return finish(new RuntimeFence());
      try { if (options.mayWrite?.() === false) return unavailable(); }
      catch { return unavailable(); }
      sent = true;
      socket.write(JSON.stringify({ id, authToken: endpoint.authToken, method, params: options.params,
        expectedRuntimeSource: options.source }) + '\n');
    });
    socket.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > (options.maxBytes ?? maxFrameBytes)) return unavailable();
      pending += chunk;
      let newline: number;
      while ((newline = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!line.trim()) continue;
        let frame: unknown;
        try { frame = JSON.parse(line); }
        catch { return unavailable(); }
        if (isRecord(frame) && frame._keepalive === true) continue;
        if (!isRecord(frame) || frame.id !== id) return unavailable();
        if (!isRecord(frame._meta) || frame._meta.runtimeId !== endpoint.runtimeId) return finish(new RuntimeFence());
        if (frame.ok !== true) {
          const code = isRecord(frame.error) ? frame.error.code : undefined;
          return typeof code === 'string' && /^(?:method_not_supported|method_not_found|runtime_source_.*|permission_denied|forbidden|unauthorized)$/.test(code)
            ? finish(new RuntimeFence()) : unavailable();
        }
        if (method === 'agentSession.history') discardHistoryMessageContent(frame.result);
        return finish(undefined, frame.result);
      }
    });
  });
}

async function localProfile() {
  const path = await realpath(process.env.ORCA_USER_DATA_PATH || join(homedir(), 'Library', 'Application Support', 'orca'));
  const launchedFrom = process.env.ORCA_RUNTIME_SOURCE_PROFILE_PATH;
  if (launchedFrom && await realpath(launchedFrom) !== path) throw new RuntimeFence();
  return path;
}

async function readSource(endpoint: Endpoint, signal: AbortSignal, deadline: number): Promise<Source> {
  const { result: status } = await localRpc(endpoint, 'status.get', signal, { deadline });
  if (!isRecord(status) || status.appVersion !== supportedVersion || status.runtimeId !== endpoint.runtimeId ||
      !isRecord(status.hostDescriptor) || typeof status.hostDescriptor.installationId !== 'string' ||
      !status.hostDescriptor.installationId) throw new RuntimeFence();
  return { sourceId: status.hostDescriptor.installationId, runtimeId: endpoint.runtimeId };
}

async function desktopStopObservation(accepted: OrcaAccepted, signal: AbortSignal) {
  const deadline = performance.now() + socketDeadlineMs;
  const profile = await localProfile();
  const endpoint = await readEndpoint(profile, accepted.runtimeId);
  const source = await readSource(endpoint, signal, deadline);
  const expectedSource = process.env.ORCA_RUNTIME_SOURCE_ID;
  if (expectedSource && expectedSource !== source.sourceId) throw new RuntimeFence();
  const read = async (stopped?: OrcaDesktopTurn, idle = false) => {
    const { result } = await localRpc(endpoint, 'agentSession.history', signal, { source, deadline,
      params: { sessionId: accepted.chat!.sessionId, direction: 'tail', limit: ORCA_THOUGHT_HISTORY_LIMIT } });
    if (idle && (!isRecord(result) || !isRecord(result.page) || result.page.working !== false ||
        !Array.isArray(result.page.actionablePromptIds) || result.page.actionablePromptIds.length !== 0)) return;
    return desktopTurnFromHistory(result, accepted, stopped);
  };
  return { endpoint, source, profile, deadline, read };
}

/** Only the original native turn may be dispatched. A lost response never triggers another write. */
export async function stopOrcaDesktopTurn(accepted: OrcaAccepted, signal: AbortSignal,
  claim: (turn: OrcaDesktopTurn) => Promise<boolean>, allowed: () => boolean): Promise<'accepted' | 'unknown' | undefined> {
  if (process.platform !== 'darwin' || !canReadOrcaThought(accepted)) return;
  let attempted = false;
  try {
    const { endpoint, source, profile, deadline, read } = await desktopStopObservation(accepted, signal);
    const turn = await read();
    if (!turn || !await claim(turn) || !isDeepStrictEqual(turn, await read()) ||
        !isDeepStrictEqual(endpoint, await readEndpoint(profile, accepted.runtimeId))) return;
    const method = 'agentSession.cancel';
    const { sessionId } = accepted.chat!;
    const fields = { turnId: turn.turnId };
    const envelope = {
      sessionId, clientOperationId: `${Date.now()}-${randomUUID().replaceAll('-', '')}`, expectedRuntimeFence: turn.fence,
      payloadFingerprint: createHash('sha256').update(canonicalizeJcs({ method, sessionId, fields })).digest('hex'),
    };
    const { result } = await localRpc(endpoint, method, signal, { source, deadline, params: { envelope, ...fields },
      mayWrite: () => (attempted = allowed()) });
    return isRecord(result) && result.ok === true && result.replayed === false && isRecord(result.value) &&
      result.value.turnId === turn.turnId && result.value.cancelled === true ? 'accepted' : 'unknown';
  } catch {
    return attempted ? 'unknown' : undefined;
  }
}

export async function verifyOrcaDesktopStop(accepted: OrcaAccepted, turn: OrcaDesktopTurn, signal: AbortSignal, idle = false): Promise<boolean> {
  if (process.platform !== 'darwin' || !canReadOrcaThought(accepted)) return false;
  try {
    return !!await (await desktopStopObservation(accepted, signal)).read(turn, idle);
  } catch { return false; }
}

const sequence = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Ordinary pages include only submissions whose opener row is on that page.
 * A steer may sit below the preceding turn, so a truncated tail is insufficient. */
async function readCompleteHistory(endpoint: Endpoint, source: Source, accepted: OrcaAccepted, signal: AbortSignal,
  observationDeadline: number, previous?: OrcaThoughtSnapshot, rich = false, reconcile = false, trial?: OrcaExecutionExpectation) {
  const { sessionId, epoch } = accepted.chat!;
  const deadline = Math.min(observationDeadline, performance.now() + socketDeadlineMs);
  const items: unknown[] = [];
  const submissions: unknown[] = [];
  let tail: { result: Record<string, unknown>; page: Record<string, unknown>; head: number; provider?: string } | undefined;
  let before: number | undefined;
  let budget = maxFrameBytes;
  let continuity = !!previous;
  for (let count = 0; count < ORCA_THOUGHT_HISTORY_PAGES && budget > 0; count++) {
    if (performance.now() >= deadline) return generic;
    const direction = before === undefined ? 'tail' : 'before';
    const params = { sessionId, direction, limit: ORCA_THOUGHT_HISTORY_LIMIT,
      ...(before !== undefined && { cursor: { epoch, sequence: before } }) };
    const reply = await localRpc(endpoint, 'agentSession.history', signal, { source, params, deadline, maxBytes: budget })
      .catch(error => {
        if (error instanceof InterruptedHistoryRead) return undefined;
        throw error;
      });
    if (!reply) return continuity ? transient : generic;
    const { result, bytes } = reply;
    budget -= bytes;
    if (!isRecord(result) || !isRecord(result.page)) return generic;
    // These timestamps come from the same owner-local host. Normal history
    // may omit hostNow even though subscriber frames carry it.
    const page = result.page.hostNow === undefined ? { ...result.page, hostNow: Date.now() } : result.page;
    if (page.epoch !== epoch || page.sessionId !== sessionId) return fenced;
    const cursor = page.liveCursor;
    const window = page.window;
    if (result.ok !== true || page.direction !== direction || page.hasNewer !== (direction === 'before') ||
        typeof page.hasOlder !== 'boolean' || !isRecord(cursor) || cursor.epoch !== epoch || !sequence(cursor.sequence) ||
        !Array.isArray(page.items) || !page.items.length || page.items.length > ORCA_THOUGHT_HISTORY_LIMIT ||
        !Array.isArray(page.submissions) || page.submissions.length > ORCA_THOUGHT_HISTORY_LIMIT ||
        !Array.isArray(page.removedItemIds) || page.removedItemIds.length !== 0 || !isRecord(window)) return generic;
    const first = page.items[0]?.sequence, last = page.items.at(-1)?.sequence;
    const matches = (p: unknown, at: number) => isRecord(p) && p.epoch === epoch && p.sequence === at;
    if (!sequence(first) || !sequence(last) || first > last || last > cursor.sequence ||
        before !== undefined && last >= before || !matches(window.oldest, first) || !matches(window.newest, last) ||
        !matches(window.nextCursor, first)) return generic;
    const binding = result.providerSession;
    if (binding !== undefined && (!isRecord(binding) || typeof binding.id !== 'string' || !binding.id ||
        (binding.key !== 'session_id' && binding.key !== 'conversation_id'))) return generic;
    const provider = binding && `${binding.key}:${binding.id}`;
    if (previous && continuity) {
      continuity = supportsThoughtAcrossGap(page, accepted, previous, cursor.sequence, provider, { first, last, before }, rich);
    }
    if (!tail) tail = { result, page, head: cursor.sequence, provider };
    if (tail.provider !== provider || tail.page.fence !== page.fence || cursor.sequence < tail.head) return generic;
    if (cursor.sequence > tail.head) return continuity ? transient : generic;
    items.unshift(...page.items);
    submissions.unshift(...page.submissions);
    if (!page.hasOlder || rich && reconcile) {
      const { result: tailResult, page: tailPage } = tail;
      const project = (rows: unknown[], prior?: OrcaThoughtSnapshot, expanded?: ReadonlySet<string>) =>
        projectOrcaThoughtHistory({ ...tailResult, page: {
          ...tailPage, hasOlder: page.hasOlder, items: rows, submissions,
        } }, accepted, rich, reconcile, trial, { previous: prior, expanded });
      const sample = project(items, previous);
      if (page.hasOlder && sample.kind === 'generic') { before = first; continue; }
      if (trial || !reconcile || !rich || sample.kind !== 'own' || !sample.ended) return sample;
      // Source already proved these exact rows. Never fetch a client-supplied
      // ID, or accept a detail from another revision, scope or runtime.
      const details = new Map<string, NonNullable<ReturnType<typeof readOrcaTraceItemDetail>>>();
      for (const row of sample.items) {
        if (deadline - performance.now() <= 80 || budget < 1_024 || signal.aborted) break;
        if (!('tool' in row) || !row.partial) continue;
        const detail = await localRpc(endpoint, 'agentSession.item', signal, { source,
          params: { sessionId, itemId: row.itemId }, deadline, maxBytes: budget }).catch(error => {
          if (error instanceof RuntimeFence) throw error;
          return undefined;
        });
        if (!detail) break;
        budget -= detail.bytes;
        const expanded = readOrcaTraceItemDetail(detail.result, sample.turnId, row);
        if (expanded) details.set(row.itemId, expanded);
      }
      if (!details.size) return sample;
      // A detail may reveal a directory echoed by any neighboring row.
      // Reproject the entire owned snapshot before handing it to CardKit.
      const expanded = new Set(details.keys());
      return project(items.map(row => isRecord(row) && typeof row.itemId === 'string' ? details.get(row.itemId) ?? row : row),
        sample, expanded);
    }
    before = first;
  }
  return generic;
}

/** Owner-local macOS profile used by the regular Orca CLI. Never forwards a
 * history query or exposes a raw frame outside this adapter. */
export function createOrcaThoughtReader() {
  let source: Source | undefined;
  let previousPath: string | undefined;
  return async (accepted: OrcaAccepted, signal: AbortSignal, observationDeadline: number,
    previous?: OrcaThoughtSnapshot, rich = false, reconcile = false, trial?: OrcaExecutionExpectation): Promise<OrcaThoughtSample> => {
    if (process.platform !== 'darwin' || !canReadOrcaThought(accepted)) return fenced;
    try {
      const path = await localProfile();
      const endpoint = await readEndpoint(path, accepted.runtimeId);
      if (!source || previousPath !== path || source.runtimeId !== endpoint.runtimeId) {
        const activeSource = await readSource(endpoint, signal, Math.min(observationDeadline, performance.now() + socketDeadlineMs));
        if (source?.runtimeId === endpoint.runtimeId && source.sourceId !== activeSource.sourceId) return fenced;
        source = activeSource;
        previousPath = path;
      }
      const stamp = process.env.ORCA_RUNTIME_SOURCE_ID;
      if (stamp && stamp !== source.sourceId) return fenced;
      return await readCompleteHistory(endpoint, source, accepted, signal, observationDeadline, previous, rich, reconcile, trial);
    } catch (error) {
      return error instanceof RuntimeFence ? fenced : generic;
    }
  };
}
