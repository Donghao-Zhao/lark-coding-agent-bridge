import type { OrcaAccepted } from './checkpoint';
import { isRecord } from './prepared';

export interface OrcaDesktopTurn {
  turnId: string;
  itemId: string;
  fence: number;
}

const nativeTurnId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id);

export function validDesktopTurn(value: unknown): value is OrcaDesktopTurn {
  return isRecord(value) && Object.keys(value).length === 3 && nativeTurnId(value.turnId) &&
    typeof value.itemId === 'string' && value.itemId.length > 0 && value.itemId.length <= 4096 &&
    value.itemId !== value.turnId && typeof value.fence === 'number' && Number.isSafeInteger(value.fence) && value.fence > 0;
}

const root = (row: Record<string, unknown>) => row.agentId === undefined && row.parentAgentId === undefined &&
  row.providerParentRef === undefined && row.producerKind === undefined;

/** Bind the receipt's exact journal input, including a proven queue handoff, to the current native turn. */
export function desktopTurnFromHistory(result: unknown, accepted: OrcaAccepted, stopped?: OrcaDesktopTurn): OrcaDesktopTurn | undefined {
  const chat = accepted.chat;
  if (!chat || !isRecord(result) || result.ok !== true || !isRecord(result.page)) return;
  const page = result.page;
  if (page.sessionId !== chat.sessionId || page.epoch !== chat.epoch || page.direction !== 'tail' || page.hasNewer !== false ||
      typeof page.hasOlder !== 'boolean' || !isRecord(page.liveCursor) || page.liveCursor.epoch !== chat.epoch ||
      !Array.isArray(page.items) || !page.items.every(isRecord) || !Array.isArray(page.submissions) ||
      !page.submissions.every(isRecord) || !isRecord(page.latestTurn) || !isRecord(page.latestTurn.turn)) return;
  const latest = page.latestTurn;
  const [row, duplicate] = page.items.filter(item => item.itemId === latest.itemId);
  if (!row || duplicate || !root(row) || row.shortened === true || !isRecord(row.body)) return;
  const body = row.body.kind === 'turn' ? row.body : row.body.kind === 'status' ? row.body.turnLifecycle : undefined;
  if (!isRecord(body) || !isRecord(latest.turn) ||
      ['turnId', 'userItemId', 'state', 'outcome'].some(key => !isRecord(latest.turn) || latest.turn[key] !== body[key])) return;
  const binding = { turnId: body.turnId, itemId: row.itemId, fence: page.fence };
  if (!validDesktopTurn(binding) || binding.fence < chat.fence) return;
  if (stopped ? binding.turnId !== stopped.turnId || binding.itemId !== stopped.itemId || binding.fence < stopped.fence ||
      body.state !== 'interrupted' || body.outcome !== 'cancellation' : body.state !== 'running' || body.outcome !== undefined) return;

  const [own, ambiguous] = page.submissions.filter(entry => entry.clientMessageId === chat.operationId ||
    entry.queuedMessageId === chat.operationId);
  if (!own || ambiguous || own.payloadFingerprint !== chat.fingerprint || own.dispatchState !== 'accepted' || own.recovered === true ||
      typeof own.clientMessageId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(own.clientMessageId)) return;
  const explicit = own.answeredInTurn;
  if (explicit != null && (!isRecord(explicit) || explicit.turnItemId !== binding.itemId ||
      (explicit.via !== 'start' && explicit.via !== 'steer'))) return;
  const userIds = ['orca:' + own.clientMessageId];
  if (typeof own.providerItemId === 'string' && own.providerItemId && !page.submissions.some(other =>
    other !== own && other.providerItemId === own.providerItemId)) userIds.push(own.providerItemId);
  if (!page.items.some(item => root(item) && userIds.includes(item.itemId as string) &&
      isRecord(item.body) && item.body.kind === 'message' && item.body.role === 'user' && item.recovered !== true)) return;
  if (!explicit && (typeof body.userItemId !== 'string' || !userIds.includes(body.userItemId))) return;
  return binding;
}
