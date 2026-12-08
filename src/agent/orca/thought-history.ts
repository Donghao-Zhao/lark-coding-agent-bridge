import type { OrcaAccepted } from './checkpoint';
import { isRecord } from './prepared';
import { validChatReceipt } from './send';

export type OrcaThoughtDisplay = { state: 'running' | 'completed'; durationMs?: number };
export type OrcaThought = OrcaThoughtDisplay & { itemId: string; sequence: number; revision: number };
export type OrcaThoughtSnapshot = {
  kind: 'own'; turnId: string; openerId: string; head: number; provider?: string; ended: boolean; thoughts: OrcaThought[];
};
export type OrcaThoughtSample =
  | { kind: 'generic' }
  | { kind: 'transient' }
  | { kind: 'fenced' }
  | OrcaThoughtSnapshot;

export const ORCA_THOUGHT_HISTORY_LIMIT = 70;
export const ORCA_THOUGHT_HISTORY_PAGES = 4;
export const ORCA_THOUGHT_LIMIT = 32;

const generic = { kind: 'generic' } as const;
const fenced = { kind: 'fenced' } as const;
const key = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 4096;
const natural = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const time = (value: unknown): value is number => natural(value) && value > 0;

type Row = Record<string, unknown> & { itemId: string; sequence: number; revision: number; body: Record<string, unknown> };
type Send = Record<string, unknown> & { clientMessageId: string; providerItemId: string | null };

function readRow(row: unknown): row is Row {
  return isRecord(row) && key(row.itemId) && natural(row.sequence) && natural(row.revision) && isRecord(row.body) &&
    key(row.body.kind);
}

function readSend(send: unknown): send is Send {
  return isRecord(send) && typeof send.clientMessageId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(send.clientMessageId) &&
    (send.providerItemId === null || key(send.providerItemId)) &&
    (send.queuedMessageId === undefined || key(send.queuedMessageId)) &&
    (send.answeredInTurn === undefined || send.answeredInTurn === null || (isRecord(send.answeredInTurn) &&
      key(send.answeredInTurn.turnItemId) && ['start', 'steer'].includes(String(send.answeredInTurn.via)))) &&
    ['accepted', 'rejected', 'pending', 'unknown'].includes(String(send.dispatchState));
}

// Orca 1.4.298, structured-agent-session-send-turn.ts and agent-conversation-wait-verdict.ts.
// This read-only projection accepts the proven own-turn arm of their placement algorithm.
const submissionItemId = (send: Send) => `orca:${send.clientMessageId}`;
const root = (row: Row) => row.agentId === undefined && row.parentAgentId === undefined &&
  row.providerParentRef === undefined && row.producerKind === undefined;
const scope = (row: Row) => isRecord(row.turnScope) ? row.turnScope : undefined;
const turn = (row: Row) => !root(row) ? undefined : row.body.kind === 'turn' ? row.body :
  row.body.kind === 'status' && isRecord(row.body.turnLifecycle) ? row.body.turnLifecycle : undefined;

function displayableTurn(body: Record<string, unknown> | undefined): body is Record<string, unknown> {
  return !!body && body.steered !== true && (body.state === 'running' || body.state === 'completed' && body.outcome === 'success');
}

function openedTurn(rows: Row[], sends: Send[], send: Send, byProviderId: boolean) {
  const opener = submissionItemId(send);
  const provider = send.providerItemId;
  const alias = byProviderId && provider !== null && sends.every(entry => entry === send || entry.providerItemId !== provider) ? provider : null;
  const started = isRecord(send.answeredInTurn) && send.answeredInTurn.via === 'start' ? send.answeredInTurn.turnItemId : null;
  return rows.findIndex(row => {
    const body = turn(row);
    return body && (body.userItemId === opener || alias !== null && body.userItemId === alias || row.itemId === started);
  });
}

function soleInput(rows: Row[], sends: Send[], own: Send, turnIndex: number, id: string, previous: number) {
  return sends.every(other => {
    if (other === own || other.handoverRecorded === true && other.dispatchState === 'pending' && other.handedOverAt === undefined) return true;
    if (isRecord(other.answeredInTurn) && other.answeredInTurn.turnItemId === id) return false;
    if (other.dispatchState === 'rejected') return true;
    const at = rows.findIndex(row => row.itemId === submissionItemId(other));
    const planned = at < 0 ? undefined : scope(rows[at]!);
    if (planned?.kind === 'turn') return planned.turnItemId !== id;
    const settled = other.dispatchState === 'accepted' || other.dispatchState === 'unknown' && other.recovered === true;
    if (at > turnIndex || settled && (at < 0 || at < previous)) return true;
    const opened = openedTurn(rows, sends, other, true);
    return opened >= 0 && opened !== turnIndex;
  });
}

export function canReadOrcaThought({ chat, prompt }: OrcaAccepted) {
  if (!chat || !/^[A-Za-z0-9_-]{1,128}$/.test(chat.operationId) ||
      typeof chat.commandFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(chat.commandFingerprint)) return false;
  try { return validChatReceipt(chat, prompt); }
  catch { return false; }
}

/** A partial page never establishes ownership. Use it only to rule out retaining an earlier proof. */
export function supportsThoughtAcrossGap(page: Record<string, unknown>, accepted: OrcaAccepted, previous: OrcaThoughtSnapshot,
  head: number, provider: string | undefined, range: { first: number; last: number; before?: number }): boolean {
  const { first, last, before } = range;
  const latest = page.latestTurn;
  if (head < previous.head || provider !== previous.provider || !isRecord(latest) || latest.itemId !== previous.turnId ||
      !isRecord(latest.turn) || !displayableTurn(latest.turn) || latest.turn.userItemId !== previous.openerId ||
      !Array.isArray(page.submissions) || !page.submissions.every(readSend) ||
      !Array.isArray(page.items) || !page.items.every(readRow)) return false;
  const chat = accepted.chat!;
  for (const send of page.submissions) {
    const joined = isRecord(send.answeredInTurn) ? send.answeredInTurn : undefined;
    if (send.clientMessageId === chat.operationId || send.queuedMessageId === chat.operationId) {
      if (send.payloadFingerprint !== chat.fingerprint || send.recovered === true || send.dispatchState !== 'accepted' ||
          joined && (joined.via !== 'start' || joined.turnItemId !== previous.turnId)) return false;
    } else if (joined?.turnItemId === previous.turnId || send.providerItemId === previous.openerId) return false;
  }
  const rows: Row[] = page.items;
  if (new Set(rows.map(row => row.itemId)).size !== rows.length || rows.some((row, index) =>
      row.sequence < first || row.sequence > last || index > 0 && row.sequence < rows[index - 1]!.sequence)) return false;
  const ownTurn = rows.find(row => row.itemId === previous.turnId);
  const opener = rows.find(row => row.itemId === previous.openerId);
  const current = ownTurn && turn(ownTurn);
  const start = opener?.sequence ?? ownTurn?.sequence;
  if (ownTurn && (!displayableTurn(current) || current.userItemId !== previous.openerId)) return false;
  if (start !== undefined && rows.some(row => root(row) && row.sequence >= start && row.body.kind === 'message' && row.body.role === 'user' &&
        row.itemId !== previous.openerId)) return false;
  // Ordinary history fills the interval through head (tail), or up to its
  // exclusive request cursor (before). Deleted rows do not set window.newest.
  const from = page.hasOlder ? first : 0;
  const through = before === undefined ? head : before - 1;
  return previous.thoughts.every(item => {
    const row = rows.find(entry => entry.itemId === item.itemId);
    if (!row) return item.sequence < from || item.sequence > through;
    return row.sequence === item.sequence && row.revision >= item.revision && root(row) && row.shortened !== true &&
      row.recovered !== true && row.body.kind === 'message' && row.body.role === 'reasoning' &&
      scope(row)?.kind === 'turn' && scope(row)?.turnItemId === previous.turnId &&
      (row.revision !== item.revision || row.body.state === item.state) &&
      (row.body.state === 'completed' || row.body.state === 'running' && item.state === 'running') &&
      (item.durationMs === undefined || time(row.observedAt) && time(row.body.completedAt) &&
        row.body.completedAt - row.observedAt === item.durationMs);
  });
}

export function projectOrcaThoughtHistory(result: unknown, accepted: OrcaAccepted): OrcaThoughtSample {
  const chat = accepted.chat;
  if (!chat) return fenced;
  if (!isRecord(result) || !isRecord(result.page)) return generic;
  const page = result.page;
  if (page.sessionId !== chat.sessionId || page.epoch !== chat.epoch) return fenced;
  const cursor = page.liveCursor;
  const limit = ORCA_THOUGHT_HISTORY_LIMIT * ORCA_THOUGHT_HISTORY_PAGES;
  if (result.ok !== true || page.direction !== 'tail' || page.hasNewer !== false || page.hasOlder !== false ||
      !isRecord(cursor) || cursor.epoch !== chat.epoch || !natural(cursor.sequence) ||
      !Array.isArray(page.items) || page.items.length > limit || !page.items.every(readRow) ||
      !Array.isArray(page.submissions) || page.submissions.length > limit || !page.submissions.every(readSend)) return generic;
  const rows: Row[] = page.items;
  const submissions: Send[] = page.submissions;
  const head = cursor.sequence;
  if (new Set(rows.map(row => row.itemId)).size !== rows.length ||
      new Set(submissions.map(send => send.clientMessageId)).size !== submissions.length ||
      rows.some((row, index) => row.sequence > head || index > 0 && row.sequence < rows[index - 1]!.sequence)) return generic;
  const handoffs = submissions.filter(send => send.queuedMessageId === chat.operationId && send.clientMessageId !== chat.operationId);
  const sends = handoffs.length ? submissions.filter(send => send.clientMessageId !== chat.operationId) : submissions;
  const liveHandoffs = handoffs.filter(send => send.dispatchState !== 'rejected');
  if (liveHandoffs.length > 1) return fenced;
  const own = liveHandoffs[0] ?? sends.find(send => send.clientMessageId === chat.operationId);
  if (!own) return generic;
  if (own.payloadFingerprint !== chat.fingerprint) return fenced;
  if (own.providerItemId !== null && sends.some(other => other !== own && other.providerItemId === own.providerItemId)) return fenced;
  if (own.recovered === true ||
      isRecord(own.answeredInTurn) && own.answeredInTurn.via !== 'start') return fenced;
  if (own.dispatchState !== 'accepted') return generic;
  const opener = rows.find(row => row.itemId === submissionItemId(own));
  const turnIndex = openedTurn(rows, sends, own, !opener || scope(opener)?.kind !== 'turn');
  if (turnIndex < 0) return generic;
  const turnRow = rows[turnIndex]!;
  const body = turn(turnRow)!;
  const latest = page.latestTurn;
  if (!isRecord(latest) || !key(latest.itemId)) return generic;
  if (latest.itemId !== turnRow.itemId || !displayableTurn(body)) return fenced;
  let previous = turnIndex - 1;
  while (previous >= 0 && !turn(rows[previous]!)) previous--;
  if (previous >= 0 && turn(rows[previous]!)?.state !== 'completed') return generic;
  const openerIds = new Set([submissionItemId(own), own.providerItemId]);
  const window = rows.slice(previous + 1);
  const ours = window.find(row => openerIds.has(row.itemId) && root(row) && row.body.kind === 'message' && row.body.role === 'user');
  if (!ours || typeof body.userItemId !== 'string' || !openerIds.has(body.userItemId) ||
      window.some(row => root(row) && row.shortened === true && row.body.kind !== 'tool-call')) return generic;
  if (ours.recovered === true || window.some(row => root(row) && row.body.kind === 'message' && row.body.role === 'user' &&
      !openerIds.has(row.itemId)) || !soleInput(rows, sends, own, turnIndex, turnRow.itemId, previous)) return fenced;

  const provider = result.providerSession;
  if (provider !== undefined && (!isRecord(provider) || !key(provider.id) ||
      (provider.key !== 'session_id' && provider.key !== 'conversation_id'))) return generic;
  const thoughts: OrcaThought[] = [];
  for (const row of window) {
    if (!root(row) || row.body.kind !== 'message' || row.body.role !== 'reasoning' ||
        scope(row)?.kind !== 'turn' || scope(row)?.turnItemId !== turnRow.itemId) continue;
    const { state, completedAt } = row.body;
    if (row.recovered === true || (state !== 'running' && state !== 'completed')) continue;
    const { itemId, sequence, revision, observedAt } = row;
    const durationMs = state === 'completed' && time(observedAt) && time(completedAt) && time(page.hostNow) &&
      completedAt >= observedAt && completedAt <= page.hostNow && (!time(body.startedAt) || body.startedAt <= observedAt) &&
      (!time(body.completedAt) || completedAt <= body.completedAt) ? completedAt - observedAt : undefined;
    thoughts.push({ itemId, sequence, revision, state, ...(durationMs === undefined ? {} : { durationMs }) });
  }
  if (thoughts.length > ORCA_THOUGHT_LIMIT) return generic;
  return { kind: 'own', turnId: turnRow.itemId, openerId: body.userItemId, head,
    ...(provider && { provider: `${provider.key}:${provider.id}` }), ended: body.state === 'completed', thoughts };
}
