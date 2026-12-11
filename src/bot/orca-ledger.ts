import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as equal } from 'node:util';
import { hasOwnSuccessfulTurn, isBodylessTerminalProof, isExclusiveTerminalProof, matchesOrcaTerminal,
  type OrcaAnswerVerificationFailure, type OrcaTerminal, type OrcaWaitDisplay } from '../agent/orca/checkpoint';
import { validateOrcaSession, validateOrcaText } from '../agent/orca/send';
import { validDesktopTurn, type OrcaDesktopTurn } from '../agent/orca/desktop-stop-proof';
import { frame } from '../agent/orca/prepared';
import { isExecutionTrialGrant, orcaToolQuestion, validOrcaToolTrialGrant, validOrcaToolTrialProfile,
  type OrcaExecutionTrialGrant, type OrcaToolTrialGrant, type OrcaTrialGrant } from '../agent/orca/tool-trial';
import { orcaCardToken, orcaCardViewProof, validOrcaCardTrace, type OrcaCardGesture, type OrcaCardTrace } from './orca-execution-card';
import { withConfigFileLock } from '../config/profile-store';
import { writeFileAtomic } from '../platform/atomic-write';
import { failedLiveFrame, hasCompletedExecutionCard, renderLiveCard, terminalLiveFrame, validLiveCardProgress, validLiveCardThoughts, type LiveCardFrame, type LiveCardIntent, type LiveCardPayload,
  type LiveCardViewWrite, type OrcaLiveCardState } from './orca-live-card-frames';
import { renderOrcaFinalCard, type OrcaFinalCard } from './orca-reply';

export type OrcaLedgerStatus =
  | 'received' | 'send_prepared' | 'send_accepted' | 'answer_verified'
  | 'outbound_prepared' | 'outbound_claimed' | 'outbound_sent' | 'uncertain' | 'failed_terminal';
export type OrcaLedgerPhase = 'send' | 'answer' | 'outbound';

export interface OrcaLedgerSource {
  appId: string;
  messageId: string;
  chatId: string;
  replyToMessageId: string;
  threadId?: string;
  topicRootId?: string;
  chatType: 'p2p' | 'group' | 'topic';
  senderId?: string;
  /** Present only for a DM whose original raw open_id matched senderId at intake. */
  senderIdType?: 'open_id';
  /** Copied from the first raw IM event under the strict policy. Topic rooms have raw type 'group'. */
  original?: {
    appId: string;
    chatId: string;
    chatType: 'p2p' | 'group';
    senderOpenId: string;
    senderType: 'user';
    mentionedOpenId?: string;
  };
  /** Raw source proof retained on non-strict profiles for /stop targeting. */
  stopOrigin?: OrcaLedgerSource['original'];
}

export interface OrcaPrepared {
  version: 1;
  dispatchToken: string;
  session: string;
  nonce: string;
  prompt: string;
  runtimeId: string;
  baseline: { entries: Record<string, unknown>[]; limited: boolean };
}

export interface OrcaAccepted extends OrcaPrepared {
  requestId: string;
  orcaSessionId: string;
  delivery: 'admitted_queued' | 'admitted_submitted';
  chat?: {
    sessionId: string; operationId: string; fingerprint: string; commandFingerprint?: string;
    epoch: string; fence: number;
  };
}

type Answer = { text: string; requestId: string; orcaSessionId: string };
type ConfirmedStatus = Exclude<OrcaLedgerStatus, 'uncertain'>;
type OutcomeKind = 'proven_not_sent' | 'temporary_busy' | 'terminal' | 'uncertain';
type Failure = { phase: OrcaLedgerPhase; reasonCode: string; at: number };
export type StopNotice = 'choose_source' | 'not_admitted' | 'admission_unknown' |
  'answer_suppressed' | 'reply_unknown' | 'already_sent';
type StopAck = { notice: StopNotice; state: 'claimed' | 'sent' | 'unknown' | 'denied'; replyId?: string };
export type DesktopStopNotice = 'accepted' | 'stopped';
type DesktopStop = { state: 'pending' | 'unavailable' } |
  { state: 'reserved' | 'unknown' | 'accepted'; turn: OrcaDesktopTurn } |
  { state: 'stopped'; turn: OrcaDesktopTurn; shared?: { proof: OrcaTerminal; homeSettled?: true } };

type TypingPhase = 'pending' | 'add_unknown' | 'present' | 'remove_unknown' | 'settled';
export type OrcaReactionType = 'OneSecond' | 'Typing';
export interface OrcaTypingState {
  /** Missing on pre-card Typing records. */
  emojiType?: OrcaReactionType;
  phase: TypingPhase;
  cleanup: boolean;
  reactionId?: string;
  attempts: number;
  updatedAt: number;
  retryAt?: number;
  evidence?: 'create_started' | 'create_receipt' | 'create_rejected' | 'create_not_sent' | 'discovery_unresolved' |
    'listed_own' | 'delete_started' | 'delete_receipt' | 'listed_absent' | 'never_created';
}

export interface OrcaLedgerRecord {
  version: 1;
  key: string;
  appId: string;
  sourceMessageId: string;
  source: OrcaLedgerSource;
  scopeId: string;
  orcaSessionId?: string;
  dispatchToken: string;
  inboundText: string;
  toolTrial?: OrcaToolTrialGrant & { claimed?: true };
  executionTrial?: OrcaExecutionTrialGrant & { claimed?: true };
  toolRequest?: { profile: string; claimed?: true };
  status: OrcaLedgerStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
  sendPreparedAt?: number;
  sendGate?: 'prepared' | 'started';
  /** A positive non-admission observed while holding this prepared attempt's lease. */
  sendNotAdmitted?: true;
  prepared?: OrcaPrepared;
  accepted?: OrcaAccepted;
  verifiedAnswer?: Answer & { verifiedAt: number };
  outboundPreparedAt?: number;
  /** Immutable source reply payload and UUID, selected before claiming send. */
  outboundCard?: OrcaFinalCard;
  outboundClaim?: { token: string; ownerId: string; claimedAt: number };
  lastOutcome?: Failure & { kind: OutcomeKind };
  terminalFailure?: Failure;
  nextRetryAt?: number;
  sentReply?: { feishuMessageId: string; sentAt: number };
  uncertainty?: Failure & { lastConfirmedStatus: ConfirmedStatus };
  typing?: OrcaTypingState;
  dmDisplay?: { oneSecond: OrcaTypingState; observation?: OrcaWaitDisplay };
  dmLiveCard?: OrcaLiveCardState;
  stopRequestedBy?: string;
  desktopStop?: DesktopStop;
  stopHomeSettled?: true;
  /** Exact own-success proof for the accepted /stop request. Retains the legacy field name. */
  stoppedTerminal?: OrcaTerminal;
  /** Own successful wait proof paired with a definitive answer-unverifiable failure. */
  answerTerminal?: OrcaTerminal;
  answerVerificationFailure?: OrcaAnswerVerificationFailure;
  answerHomeSettled?: true;
  /** Exact own failure/refusal proof; it cannot authorize an answer body. */
  bodylessTerminal?: OrcaTerminal;
  bodylessHomeSettled?: true;
  stopCommand?: { targetKey?: string; ack?: StopAck; cardReply?: string; desktopNotice?: DesktopStopNotice };
}

export const orcaRecordTrial = (r: OrcaLedgerRecord) => r.executionTrial ?? r.toolTrial;

export function hasOwnAnswerFailure(r: OrcaLedgerRecord): boolean {
  return r.status === 'failed_terminal' && r.terminalFailure?.reasonCode === 'answer_unverifiable' &&
    !!r.accepted && isExclusiveTerminalProof(r.accepted, r.answerTerminal);
}

export function canAppendTerminalTrace(r: OrcaLedgerRecord): boolean {
  const update = r.dmLiveCard?.update;
  return !!r.sentReply || hasCompletedExecutionCard(r.dmLiveCard) ||
    !!update && failedLiveFrame(update.frame) && update.applied === true && hasOwnAnswerFailure(r);
}

type LiveCardViewGesture = OrcaCardGesture & {
  eventId: string;
  render(record: OrcaLedgerRecord, sequence: number): string | undefined;
  afterInteraction?: true;
};
type LiveCardViewOutcome = NonNullable<LiveCardViewWrite['outcome']> | 'confirmed' | 'refused';

export type OrcaOutboundAttempt =
  | { kind: 'sent'; feishuMessageId: string }
  | { kind: 'proven_not_sent'; reasonCode: string }
  | { kind: 'temporary_busy'; reasonCode: string }
  | { kind: 'uncertain'; reasonCode: string }
  | { kind: 'terminal'; reasonCode: string };

export type OrcaOutboundClaimResult =
  | { kind: 'executed'; record: OrcaLedgerRecord }
  | { kind: 'denied'; record: OrcaLedgerRecord }
  | { kind: 'already_delivered'; record: OrcaLedgerRecord }
  | { kind: 'busy'; record: OrcaLedgerRecord }
  | { kind: 'invalid_state'; record: OrcaLedgerRecord }
  | { kind: 'reconcile'; record: OrcaLedgerRecord; reasonCode: string };

export type OrcaRunOutcome =
  | { kind: 'proven_not_sent'; phase: 'send'; reasonCode: string; retryAfterMs?: number }
  | { kind: 'temporary_busy'; phase: 'send'; reasonCode: string; retryAfterMs?: number }
  | { kind: 'terminal'; phase: 'send' | 'answer'; reasonCode: string };

type RunRejection = 'revision_mismatch' | 'accepted_exists' | 'invalid_state';
export type OrcaRunOutcomeResult =
  | { applied: true; record: OrcaLedgerRecord }
  | { applied: false; reason: RunRejection; record: OrcaLedgerRecord };
type AnswerTerminalRejection = 'revision_mismatch' | 'invalid_state';
export type OrcaAnswerTerminalResult =
  | { applied: true; record: OrcaLedgerRecord }
  | { applied: false; reason: AnswerTerminalRejection; record: OrcaLedgerRecord };

type Inbound = {
  source: OrcaLedgerSource; scopeId: string; inboundText: string; orcaSessionId?: string; typing?: true;
  dmFinalCard?: true; dmLiveCard?: true; splitAnswer?: true; toolTrial?: OrcaTrialGrant; toolRequest?: string;
};
type SelectLiveCardFrame = (record: OrcaLedgerRecord) => LiveCardFrame | LiveCardIntent | undefined;
type LiveCardReceipt =
  | { kind: 'created'; uuid: string; cardId: string }
  | { kind: 'mounted'; uuid: string; replyId: string }
  | { kind: 'updated'; uuid: string; sequence: number };
type Attempt = (lease: { token: string; record: Readonly<OrcaLedgerRecord> }) => Promise<OrcaOutboundAttempt>;
type StageTypingClaim = { observation: OrcaWaitDisplay; allowed(source: OrcaLedgerSource): boolean };
type StartReaction = (source: OrcaLedgerSource, record: OrcaLedgerRecord) => void;

export interface OrcaMessageLedger {
  readonly filePath: string;
  now(): number;
  recordInbound(input: Inbound, allowed?: (source: OrcaLedgerSource) => boolean): Promise<{ record: OrcaLedgerRecord; duplicate: boolean }>;
  prepareSend(key: string, prepared: OrcaPrepared, guarded?: boolean, currentToolTrialProfile?: () => string | undefined): Promise<OrcaLedgerRecord>;
  claimSend(key: string, nonce: string, toolTrial?: OrcaTrialGrant, currentToolTrialProfile?: () => string | undefined): Promise<OrcaLedgerRecord>;
  startToolTrialSend<T>(key: string, nonce: string, toolTrial: OrcaTrialGrant | undefined, start: (record: OrcaLedgerRecord) => { pending: Promise<T> } | undefined):
    Promise<{ pending: Promise<T> } | undefined>;
  recordSendNotAdmitted(key: string, nonce: string): Promise<OrcaLedgerRecord>;
  recordSendAccepted(key: string, accepted: OrcaAccepted): Promise<OrcaLedgerRecord>;
  recordVerifiedAnswer(key: string, answer: Answer): Promise<OrcaLedgerRecord>;
  prepareOutbound(key: string, renderCard?: boolean): Promise<OrcaLedgerRecord>;
  withOutboundClaim(key: string, ownerId: string, attempt: Attempt,
    allowed?: (source: OrcaLedgerSource) => boolean): Promise<OrcaOutboundClaimResult>;
  markUncertain(key: string, phase: OrcaLedgerPhase, reasonCode: string, expectedRevision: number): Promise<OrcaLedgerRecord>;
  recordRunOutcome(key: string, expectedRevision: number, outcome: OrcaRunOutcome): Promise<OrcaRunOutcomeResult>;
  recordAnswerUnverifiable(key: string, expectedRevision: number, proof: OrcaTerminal,
    failure?: OrcaLedgerRecord['answerVerificationFailure']): Promise<OrcaAnswerTerminalResult>;
  settleAnswerHome(key: string, proof: OrcaTerminal): Promise<OrcaLedgerRecord>;
  recordBodylessTerminal(key: string, expectedRevision: number, proof: OrcaTerminal): Promise<OrcaAnswerTerminalResult>;
  settleBodylessHome(key: string, proof: OrcaTerminal): Promise<OrcaLedgerRecord>;
  resolveSendAccepted(key: string, accepted: OrcaAccepted): Promise<OrcaLedgerRecord>;
  resolveVerifiedAnswer(key: string, answer: Answer): Promise<OrcaLedgerRecord>;
  resolveOutboundSent(key: string, feishuMessageId: string): Promise<OrcaLedgerRecord>;
  get(key: string): Promise<OrcaLedgerRecord | undefined>;
  findLiveCard(appId: string, replyId: string): Promise<OrcaLedgerRecord | undefined>;
  prepareLiveCard(key: string, select: SelectLiveCardFrame, replacesUnconfirmedSequence?: number): Promise<OrcaLedgerRecord>;
  reserveLiveCardView(key: string, select: (record: OrcaLedgerRecord) => boolean,
    completedTrace?: OrcaCardTrace, gesture?: LiveCardViewGesture): Promise<OrcaLedgerRecord | undefined>;
  recordLiveCardViewOutcome(key: string, write: LiveCardViewWrite, outcome: LiveCardViewOutcome): Promise<OrcaLedgerRecord>;
  reserveSplitCardMount(key: string, cardId: string, uuid: string, allowed: (record: OrcaLedgerRecord) => boolean): Promise<boolean>;
  startLiveCardCall<T>(key: string, start: (record: OrcaLedgerRecord) => { pending: Promise<T> } | undefined):
    Promise<{ pending: Promise<T> } | undefined>;
  recordLiveCardReceipt(key: string, receipt: LiveCardReceipt): Promise<OrcaLedgerRecord>;
  listRecoverable(): Promise<OrcaLedgerRecord[]>;
  listTypingWork(appId: string, allowed?: (source: OrcaLedgerSource, record: OrcaLedgerRecord) => boolean, dmFinalCard?: () => boolean,
    isRunning?: (record: OrcaLedgerRecord) => boolean, currentWait?: (record: OrcaLedgerRecord) => OrcaWaitDisplay | undefined): Promise<OrcaLedgerRecord[]>;
  withTypingOwner(key: string, work: () => Promise<void>): Promise<void>;
  updateTyping(key: string, expected: TypingPhase, fields: {
    phase: TypingPhase; evidence: NonNullable<OrcaTypingState['evidence']>; reactionId?: string; backoff?: boolean;
  }, emoji?: OrcaReactionType, claim?: StageTypingClaim): Promise<OrcaLedgerRecord>;
  stopTyping(key: string, shouldStop: (source: OrcaLedgerSource) => boolean, typingOnly?: true): Promise<OrcaLedgerRecord>;
  startStageTypingCreate(key: string, sample: OrcaWaitDisplay, start: StartReaction): Promise<void>;
  startStageOneSecondCreate(key: string, start: StartReaction, currentWait?: (record: OrcaLedgerRecord) => OrcaWaitDisplay | undefined): Promise<void>;
  recordStop(input: Inbound & { desktopStop?: true }, targetId: string | undefined, allowed: StopAccess,
    card?: { replyId: string; token: string; allowed(record: OrcaLedgerRecord): boolean }): Promise<OrcaLedgerRecord | undefined>;
  reserveDesktopStop(key: string, accepted: OrcaAccepted, turn: OrcaDesktopTurn, allowed: DesktopStopAccess): Promise<boolean>;
  finishDesktopStop(key: string, turn: OrcaDesktopTurn | undefined, state: 'unknown' | DesktopStopNotice): Promise<OrcaLedgerRecord>;
  latestSettledDesktopStop(appId: string, sessionId: string): Promise<{ accepted: OrcaAccepted; turn: OrcaDesktopTurn } | undefined>;
  claimDesktopStopNotice(key: string, allowed: DesktopStopAccess): Promise<{ target: OrcaLedgerRecord; notice: DesktopStopNotice } | undefined>;
  listStopAcks(appId: string): Promise<OrcaLedgerRecord[]>;
  claimStopAck(key: string, allowed: StopAccess): Promise<{ record: OrcaLedgerRecord; notice?: StopNotice }>;
  finishStopAck(key: string, replyId?: string): Promise<OrcaLedgerRecord>;
  recordStoppedTerminal(key: string, proof: OrcaTerminal): Promise<OrcaLedgerRecord>;
  settleStoppedHome(key: string): Promise<OrcaLedgerRecord>;
}

type StopAccess = (source: OrcaLedgerSource) => boolean;
type DesktopStopAccess = (target: OrcaLedgerRecord, command: OrcaLedgerRecord) => boolean;

class LedgerError extends Error {}
class ReactionStartBusy extends LedgerError {
  constructor() { super('orca_ledger_busy'); }
}
type Code = 'invalid_input' | 'conflict' | 'invalid_state' | 'unknown_key' | 'invalid_snapshot' | 'storage' | 'busy' | 'authorization_denied';
function requireThat(condition: unknown, code: Code): asserts condition {
  if (!condition) throw new LedgerError('orca_ledger_' + code);
}

// Never surface a parser excerpt, a filesystem path, or an external callback's error.
async function safe<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LedgerError) throw error;
    throw new LedgerError('orca_ledger_storage');
  }
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const id = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && !v.includes('\0');
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const uuid = (v: unknown): v is string => typeof v === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const optionalId = (v: unknown) => v === undefined || id(v);
const outcomeKinds = new Set<OutcomeKind>(['proven_not_sent', 'temporary_busy', 'terminal', 'uncertain']);
const maxRetryDelay = 24 * 60 * 60 * 1000;
const safeReasons = new Set([
  ...outcomeKinds, 'target_busy', 'not_sent', 'resume_wait', 'reconcile', 'admission_unknown',
  'wait_timeout', 'reply_unknown', 'attempt_threw', 'invalid_outcome', 'missing_reply_id', 'unclassified',
  'authorization_denied', 'stopped', 'answer_unverifiable', 'card_too_large', 'card_intent_missing',
]);
const stopNotices = new Set<StopNotice>(['choose_source', 'not_admitted', 'admission_unknown',
  'answer_suppressed', 'reply_unknown', 'already_sent']);

// Callers supply short reason codes. Keep a closed disk vocabulary even if a secret happens
// to look like a code. The disposition remains distinguishable for unrecognized caller codes.
function reason(value: unknown): string {
  requireThat(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value), 'invalid_input');
  return safeReasons.has(value) ? value : 'unclassified';
}

export function orcaLedgerKey(appId: string, sourceMessageId: string): string {
  requireThat(id(appId) && id(sourceMessageId), 'invalid_input');
  return appId + '\0' + sourceMessageId;
}

export function orcaLedgerRootDir(rootDir: string, appId: string, ownerProfileId?: string): string {
  requireThat(id(rootDir) && id(appId), 'invalid_input');
  requireThat(ownerProfileId === undefined || id(ownerProfileId), 'invalid_input');
  return join(rootDir, 'orca-inbox', hash(appId), ...(ownerProfileId ? ['owner-' + ownerProfileId] : []));
}

function validSource(s: OrcaLedgerSource): boolean {
  if (s?.original && s.stopOrigin) return false;
  const original = s?.original ?? s?.stopOrigin;
  if (s?.original === null || s?.stopOrigin === null) return false;
  if (original !== undefined && (!original || original.appId !== s.appId || original.chatId !== s.chatId ||
    original.chatType !== (s.chatType === 'topic' ? 'group' : s.chatType) || s.replyToMessageId !== s.messageId ||
    original.senderType !== 'user' || !id(original.senderOpenId) || original.senderOpenId !== s.senderId ||
    !optionalId(original.mentionedOpenId))) return false;
  return !!s && id(s.appId) && id(s.messageId) && id(s.chatId) && id(s.replyToMessageId) &&
    (s.senderIdType === undefined || (s.senderIdType === 'open_id' && s.chatType === 'p2p' && id(s.senderId))) &&
    optionalId(s.threadId) && optionalId(s.topicRootId) && (!s.topicRootId || id(s.threadId)) &&
    optionalId(s.senderId) && ['topic', 'group', 'p2p'].includes(s.chatType);
}

export function hasOrcaDmSource(source: OrcaLedgerSource): boolean {
  const raw = source.original ?? source.stopOrigin;
  return source.chatType === 'p2p' && !!raw && /^ou_[A-Za-z0-9_-]+$/u.test(raw.senderOpenId) && validSource(source);
}

function sameStopSource(command: OrcaLedgerRecord, target: OrcaLedgerRecord): boolean {
  const a = command.source, b = target.source;
  const origin = a.original ?? a.stopOrigin, targetOrigin = b.original ?? b.stopOrigin;
  return a.appId === b.appId && a.chatId === b.chatId && a.chatType === b.chatType && a.threadId === b.threadId &&
    (!a.threadId || !!a.topicRootId && a.topicRootId === b.topicRootId) &&
    command.scopeId === target.scopeId && command.orcaSessionId === target.orcaSessionId &&
    !!origin && !!targetOrigin && origin.senderOpenId === targetOrigin.senderOpenId &&
    (a.chatType === 'p2p' || !!origin.mentionedOpenId && origin.mentionedOpenId === targetOrigin.mentionedOpenId);
}

function hasActiveReceipt(r: OrcaLedgerRecord) {
  return r.accepted?.chat && !r.verifiedAnswer && !r.answerTerminal && !r.bodylessTerminal && !r.stoppedTerminal &&
    !r.outboundClaim && !r.sentReply && (r.status === 'send_accepted' || r.uncertainty?.phase === 'answer');
}

function matchesDesktopTerminal(r: OrcaLedgerRecord, proof: OrcaTerminal) {
  return proof.status !== 'done' || !proof.desktopStop || r.desktopStop?.state === 'stopped' &&
    equal(r.desktopStop.turn, proof.desktopStop);
}

// An older Bridge can still read the terminal row and will respect its Home
// fence. Only Desktop-aware releases interpret the shared cancellation proof.
export function desktopSharedTerminal(r: OrcaLedgerRecord) {
  return r.desktopStop?.state === 'stopped' ? r.desktopStop.shared : undefined;
}

export function pendingBodylessHomeProof(r: OrcaLedgerRecord) {
  const shared = desktopSharedTerminal(r);
  return shared ? shared.homeSettled ? undefined : shared.proof : r.bodylessHomeSettled ? undefined : r.bodylessTerminal;
}

function stopNotice(target?: OrcaLedgerRecord): StopNotice {
  if (!target) return 'choose_source';
  if (target.sentReply) return 'already_sent';
  const live = target.dmLiveCard;
  if (target.outboundClaim || live?.update?.frame === 'answer' ||
      live?.initial?.frame === 'answer' && live.cardId) return 'reply_unknown';
  if (target.accepted) return 'answer_suppressed';
  if (target.sendNotAdmitted) return 'not_admitted';
  if (target.uncertainty || target.prepared && target.terminalFailure?.reasonCode !== 'stopped') return 'admission_unknown';
  return 'not_admitted';
}

export function stoppedBeforeAdmission(r: OrcaLedgerRecord): boolean {
  return !!r.stopRequestedBy && r.terminalFailure?.phase === 'send' && r.terminalFailure.reasonCode === 'stopped';
}

function validPrepared(p: OrcaPrepared): boolean {
  if (!p || p.version !== 1 || !id(p.dispatchToken) || !id(p.session) || !uuid(p.nonce) || !id(p.runtimeId) ||
      !p.baseline || Object.keys(p.baseline).some(key => key !== 'entries' && key !== 'limited') ||
      typeof p.baseline.limited !== 'boolean' || !Array.isArray(p.baseline.entries) ||
      !p.baseline.entries.every(object)) return false;
  try {
    validateOrcaText(p.session, p.prompt);
    // Reject lossy JSON values (e.g. NaN, dates, undefined) in opaque transcript entries.
    return equal(p.baseline.entries, JSON.parse(JSON.stringify(p.baseline.entries)));
  } catch {
    return false;
  }
}

function preparedPart(p: OrcaPrepared): OrcaPrepared {
  const { version, dispatchToken, session, nonce, prompt, runtimeId, baseline } = p;
  return { version, dispatchToken, session, nonce, prompt, runtimeId, baseline };
}

function validAccepted(a: OrcaAccepted, p: OrcaPrepared): boolean {
  if (!a || !equal(preparedPart(a), p) || !uuid(a.requestId) || !id(a.orcaSessionId) ||
      p.session !== 'orca_session_id:' + a.orcaSessionId ||
      !['admitted_submitted', 'admitted_queued'].includes(a.delivery)) return false;
  const chat = a.chat;
  return chat === undefined || (!!chat && id(chat.sessionId) && id(chat.operationId) &&
    id(chat.fingerprint) && optionalId(chat.commandFingerprint) && id(chat.epoch) && integer(chat.fence) &&
    Object.keys(chat).every(key => ['sessionId', 'operationId', 'fingerprint', 'commandFingerprint', 'epoch', 'fence'].includes(key)));
}

function matchesAnswer(a: Answer, accepted: OrcaAccepted): boolean {
  return !!a && typeof a.text === 'string' && a.text.trim().length > 0 &&
    a.requestId === accepted.requestId && a.orcaSessionId === accepted.orcaSessionId;
}

function matchesTarget(target: string | undefined, prepared: OrcaPrepared): boolean {
  return id(target) && (target === prepared.session || 'orca_session_id:' + target === prepared.session);
}

function phaseFor(status: ConfirmedStatus): OrcaLedgerPhase | undefined {
  switch (status) {
    case 'received': case 'send_prepared': return 'send';
    case 'send_accepted': return 'answer';
    case 'answer_verified': case 'outbound_prepared': case 'outbound_claimed': return 'outbound';
  }
}

function validFailure(f: Failure, start: number, end: number): boolean {
  return !!f && ['send', 'answer', 'outbound'].includes(f.phase) && safeReasons.has(f.reasonCode) &&
    integer(f.at) && f.at >= start && f.at <= end;
}

function ended(status: OrcaLedgerStatus): boolean {
  return status === 'uncertain' || status === 'failed_terminal' || status === 'outbound_sent';
}

function pendingReaction(at: number, emojiType?: OrcaReactionType): OrcaTypingState {
  return { phase: 'pending', cleanup: false, attempts: 0, updatedAt: at, ...(emojiType && { emojiType }) };
}

export function orcaReaction(record: OrcaLedgerRecord, emoji: OrcaReactionType) {
  return emoji === 'OneSecond' ? record.dmDisplay?.oneSecond : record.typing;
}

function cleanupReaction(state: OrcaTypingState): OrcaTypingState {
  return state.cleanup ? state : { ...state, cleanup: true };
}

function cleanupReactions(r: OrcaLedgerRecord): OrcaLedgerRecord {
  const typing = r.typing && cleanupReaction(r.typing);
  const wait = r.dmDisplay && cleanupReaction(r.dmDisplay.oneSecond);
  if (typing === r.typing && wait === r.dmDisplay?.oneSecond) return r;
  return { ...r, ...(typing && { typing }), ...(r.dmDisplay && wait && { dmDisplay: { ...r.dmDisplay, oneSecond: wait } }) };
}

export function matchesWaitDisplay(a: OrcaAccepted | undefined, sample: OrcaWaitDisplay): boolean {
  return !!a && !!sample &&
    a.runtimeId === sample.runtimeId && a.orcaSessionId === sample.orcaSessionId && a.requestId === sample.requestId;
}

function stageTypingAllowed(r: OrcaLedgerRecord, sample: OrcaWaitDisplay): boolean {
  return !!r.dmDisplay && !r.dmDisplay.oneSecond.cleanup && !r.typing?.cleanup &&
    r.status === 'send_accepted' && !r.stopRequestedBy && sample.state === 'running' && matchesWaitDisplay(r.accepted, sample);
}

export function stageWaitingAllowed(r: OrcaLedgerRecord, sample: OrcaWaitDisplay | undefined): boolean {
  if (!r.dmDisplay || !hasOrcaDmSource(r.source) || r.stopRequestedBy || r.stoppedTerminal) return false;
  if (!r.accepted) return r.status === 'received' || r.status === 'send_prepared' &&
    (r.sendGate === 'prepared' || r.sendNotAdmitted === true);
  return r.status === 'send_accepted' && !!sample && (sample.state === 'waiting' || sample.state === 'running') &&
    matchesWaitDisplay(r.accepted, sample);
}

function validTyping(t: OrcaTypingState, r: OrcaLedgerRecord): boolean {
  if (!t || !integer(t.attempts) || !integer(t.updatedAt) || t.updatedAt < r.createdAt ||
      typeof t.cleanup !== 'boolean' || ((ended(r.status) || r.stopRequestedBy) && !t.cleanup) ||
      (t.retryAt !== undefined && (!integer(t.retryAt) || t.retryAt < t.updatedAt)) || !optionalId(t.reactionId)) return false;
  switch (t.phase) {
    case 'pending': return !t.reactionId && (t.evidence === undefined || t.evidence === 'create_rejected' || t.evidence === 'create_not_sent');
    case 'add_unknown': return !t.reactionId && (t.evidence === 'create_started' || t.evidence === 'discovery_unresolved');
    case 'present': return id(t.reactionId) && (t.evidence === 'create_receipt' || t.evidence === 'listed_own');
    case 'remove_unknown': return t.cleanup && id(t.reactionId) &&
      (t.evidence === 'delete_started' || t.evidence === 'discovery_unresolved');
    case 'settled': return t.cleanup && (t.evidence === 'never_created' ? !t.reactionId :
      id(t.reactionId) && (t.evidence === 'delete_receipt' || t.evidence === 'listed_absent'));
    default: return false;
  }
}

function validLiveCard(r: OrcaLedgerRecord, live: OrcaLiveCardState): boolean {
  const text = r.verifiedAnswer?.text;
  const valid = (p: LiveCardPayload) => !!p && uuid(p.uuid) && p.uuid !== r.dispatchToken &&
    typeof p.content === 'string' && p.content === renderLiveCard(p.frame, text);
  if (!live || !hasOrcaDmSource(r.source) || !r.orcaSessionId || (!r.dmDisplay && r.typing) || r.stopCommand ||
      live.splitAnswer !== undefined && live.splitAnswer !== true ||
      r.outboundCard || !live.splitAnswer && (r.outboundClaim || r.outboundPreparedAt !== undefined)) return false;
  const { initial, cardId, replyId, update, viewWrite } = live;
  const displaysProgress = r.accepted?.chat && update && ['running', 'verifying', 'answer', 'completed'].includes(update.frame);
  const displaysTrace = displaysProgress || r.accepted?.chat && (update && failedLiveFrame(update.frame) && hasOwnAnswerFailure(r) ||
    update?.frame === 'stopped' && live.splitAnswer === true && !!r.stopRequestedBy);
  if (!(optionalId(cardId) && optionalId(replyId)) || cardId && !initial || replyId && !cardId ||
      live.mountStarted !== undefined && (live.mountStarted !== true || !live.splitAnswer || !cardId) ||
      live.splitAnswer && replyId && !live.mountStarted ||
      initial !== undefined && !valid(initial) ||
      live.viewSequence !== undefined && (!replyId || !integer(live.viewSequence) || live.viewSequence < 1) ||
      live.seenViews !== undefined && (!live.viewSequence || !Array.isArray(live.seenViews) || live.seenViews.length > 64 ||
        new Set(live.seenViews).size !== live.seenViews.length || live.seenViews.some(proof => typeof proof !== 'string' || !/^[a-f0-9]{24}$/u.test(proof))) ||
      viewWrite !== undefined && (!object(viewWrite) || viewWrite.sequence !== live.viewSequence ||
        !Object.keys(viewWrite).every(key => ['sequence', 'uuid', 'payloadSha256', 'proof', 'eventSha256', 'retried', 'outcome'].includes(key)) ||
        !uuid(viewWrite.uuid) || viewWrite.uuid === r.dispatchToken || viewWrite.uuid === initial?.uuid || viewWrite.uuid === update?.uuid ||
        typeof viewWrite.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(viewWrite.payloadSha256) ||
        typeof viewWrite.eventSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(viewWrite.eventSha256) ||
        !live.seenViews?.includes(viewWrite.proof) || viewWrite.retried !== undefined && viewWrite.retried !== true ||
        viewWrite.outcome !== undefined && (viewWrite.retried || !['interaction_busy', 'unknown'].includes(viewWrite.outcome))) ||
      live.completedTrace !== undefined && (!canAppendTerminalTrace(r) || !r.accepted?.chat || !live.viewSequence ||
        !validOrcaCardTrace(live.completedTrace) || live.completedTrace.rows.some(row => row.state === 'running')) ||
      update !== undefined && (!replyId || !initial || terminalLiveFrame(initial.frame) ||
        !valid(update) || update.thoughts !== undefined && (!displaysProgress || !validLiveCardThoughts(update.thoughts)) ||
        update.progress !== undefined && (!displaysProgress || update.thoughts !== undefined || !validLiveCardProgress(update.progress, update.frame)) ||
        update.execution !== undefined && update.execution !== true ||
        update.trace !== undefined && (!displaysTrace || !update.execution || update.progress !== undefined ||
          update.thoughts !== undefined || !validOrcaCardTrace(update.trace) ||
          update.frame !== 'running' && update.trace.rows.some(row => row.state === 'running')) ||
        update.uuid === initial.uuid || !integer(update.sequence) || update.sequence < 1 ||
        update.applied !== undefined && update.applied !== true)) return false;
  const answerShown = !!replyId && (initial?.frame === 'answer' || update?.frame === 'answer' && update.applied === true);
  if (live.splitAnswer) {
    if ([initial?.frame, update?.frame].includes('answer') ||
        [initial?.frame, update?.frame].includes('completed') && !r.verifiedAnswer) return false;
    if (r.sentReply) return hasCompletedExecutionCard(live) && r.sentReply.feishuMessageId !== replyId &&
      r.sentReply.feishuMessageId !== r.sourceMessageId;
    return r.outboundPreparedAt === undefined || hasCompletedExecutionCard(live) || r.stopRequestedBy !== undefined;
  }
  if ([initial?.frame, update?.frame].includes('completed')) return false;
  return answerShown ? r.sentReply?.feishuMessageId === replyId : !r.sentReply;
}

// Derive the confirmed state from the evidence itself. A checksum alone cannot establish that
// a claimed delivery actually has a prepared send, a matching receipt, an answer and a reply ID.
function validateRecord(r: OrcaLedgerRecord): void {
  const check = (ok: unknown) => requireThat(ok, 'invalid_snapshot');
  check(r && r.version === 1 && validSource(r.source) && r.appId === r.source.appId &&
    r.sourceMessageId === r.source.messageId && r.key === orcaLedgerKey(r.appId, r.sourceMessageId));
  check(id(r.scopeId) && optionalId(r.orcaSessionId) && id(r.dispatchToken) && typeof r.inboundText === 'string');
  if (r.toolTrial !== undefined || r.executionTrial !== undefined) {
    const trial = orcaRecordTrial(r);
    const keys = ['id', 'grantSha256', 'profile', 'claimed', ...(r.executionTrial ? ['nativeTool', 'nativeDocId'] : [])];
    check(trial && !(r.toolTrial && r.executionTrial) && validOrcaToolTrialGrant(trial, r.inboundText) &&
      r.dmDisplay && r.dmLiveCard && r.source.original && hasOrcaDmSource(r.source) && !r.stopCommand &&
      Object.keys(trial).every(key => keys.includes(key)) && (trial.claimed === undefined || trial.claimed === true) &&
      (!r.executionTrial || validOrcaToolTrialProfile(trial.profile) && isExecutionTrialGrant(trial)) &&
      (r.sendGate !== 'started' || trial.claimed === true) && (!r.accepted || trial.claimed === true) &&
      (!r.prepared || r.prepared.prompt === frame(r.inboundText, r.prepared.nonce, trial.id, r.executionTrial)));
  }
  if (r.toolRequest !== undefined) {
    check(r.toolRequest && !orcaRecordTrial(r) && r.dmDisplay && r.dmLiveCard && r.source.original && hasOrcaDmSource(r.source) &&
      !r.stopCommand && orcaToolQuestion(r.inboundText) && validOrcaToolTrialProfile(r.toolRequest.profile) &&
      Object.keys(r.toolRequest).every(key => key === 'profile' || key === 'claimed') &&
      (r.toolRequest.claimed === undefined || r.toolRequest.claimed === true) &&
      (r.sendGate !== 'started' || r.toolRequest.claimed) && (!r.accepted || r.toolRequest.claimed) &&
      (!r.prepared || r.prepared.prompt === frame(r.inboundText, r.prepared.nonce, undefined, undefined, true)));
  }
  check(r.typing === undefined || validTyping(r.typing, r) && r.typing.emojiType === (r.dmDisplay ? 'Typing' : undefined));
  check(r.dmLiveCard === undefined || validLiveCard(r, r.dmLiveCard));
  if (r.dmDisplay !== undefined) {
    const d = r.dmDisplay;
    check(d && hasOrcaDmSource(r.source) && !r.stopCommand &&
      validTyping(d.oneSecond, r) && d.oneSecond.emojiType === 'OneSecond');
    check(d.observation === undefined || matchesWaitDisplay(r.accepted, d.observation) &&
      (d.observation.state === 'running' || d.observation.state === 'human_wait'));
    check(!r.typing || (d.observation?.state === 'running' || d.observation?.state === 'human_wait' && r.typing.cleanup));
    check(!r.verifiedAnswer || d.oneSecond.cleanup && (!r.typing || r.typing.cleanup));
  }
  check(r.sendGate === undefined || r.prepared && (r.sendGate === 'started' || r.sendGate === 'prepared' && !r.accepted));
  check(r.sendNotAdmitted === undefined || r.sendNotAdmitted === true && r.prepared && r.sendGate &&
    !r.accepted && (r.status === 'send_prepared' || stoppedBeforeAdmission(r)));
  check(r.stoppedTerminal === undefined || r.accepted && matchesOrcaTerminal(r.accepted, r.stoppedTerminal) &&
    (r.stopRequestedBy || !hasOwnSuccessfulTurn(r.stoppedTerminal)));
  check(r.stopHomeSettled === undefined || r.stopHomeSettled === true && r.stopRequestedBy && !r.outboundClaim &&
    (stoppedBeforeAdmission(r) || r.verifiedAnswer));
  if (r.desktopStop) {
    const stop = r.desktopStop;
    const shared = desktopSharedTerminal(r);
    check(r.stopRequestedBy && r.prepared && !r.stopCommand &&
      ('turn' in stop ? Object.keys(stop).length === (shared ? 3 : 2) && r.accepted?.chat && validDesktopTurn(stop.turn) &&
        stop.turn.fence >= r.accepted.chat.fence && ['reserved', 'unknown', 'accepted', 'stopped'].includes(stop.state) :
        Object.keys(stop).length === 1 && (stop.state === 'pending' || stop.state === 'unavailable')));
    if (shared) check(r.accepted && r.status === 'failed_terminal' && r.terminalFailure?.phase === 'answer' &&
      r.terminalFailure.reasonCode === 'terminal' && !r.bodylessTerminal && !r.stoppedTerminal && !r.verifiedAnswer &&
      shared.proof.status === 'done' && shared.proof.turn === 'shared' && isBodylessTerminalProof(r.accepted, shared.proof) &&
      matchesDesktopTerminal(r, shared.proof) && (shared.homeSettled === undefined || shared.homeSettled === true) &&
      Object.keys(shared).length === (shared.homeSettled ? 2 : 1));
  }
  if (r.stopCommand) {
    const { targetKey, ack, cardReply, desktopNotice } = r.stopCommand;
    check(r.status === 'received' && !r.typing && !r.stopRequestedBy && r.inboundText === '/stop' &&
      (r.source.original || r.source.stopOrigin) &&
      (cardReply === undefined || !!targetKey && id(cardReply) && r.source.chatType === 'p2p') &&
      (targetKey === undefined || typeof targetKey === 'string'));
    check(ack === undefined || stopNotices.has(ack.notice) && ['claimed', 'sent', 'unknown', 'denied'].includes(ack.state) &&
      (ack.state === 'sent' ? id(ack.replyId) : ack.replyId === undefined));
    check(desktopNotice === undefined || !!targetKey && ack && ack.state !== 'denied' &&
      (desktopNotice === 'accepted' || desktopNotice === 'stopped'));
  }
  check(integer(r.createdAt) && integer(r.updatedAt) && r.updatedAt >= r.createdAt &&
    integer(r.revision) && r.revision > 0);
  let time = r.createdAt;
  function confirmTime(at: number | undefined) {
    requireThat(integer(at) && at >= time && at <= r.updatedAt, 'invalid_snapshot');
    time = at;
  }
  let status: ConfirmedStatus = 'received';
  let minRevision = 1;
  check((r.prepared === undefined) === (r.sendPreparedAt === undefined));
  if (r.prepared !== undefined) {
    check(validPrepared(r.prepared) && r.prepared.dispatchToken === r.dispatchToken && matchesTarget(r.orcaSessionId, r.prepared));
    confirmTime(r.sendPreparedAt);
    status = 'send_prepared';
    minRevision++;
  }
  if (r.accepted !== undefined) {
    check(r.prepared && validAccepted(r.accepted, r.prepared));
    status = 'send_accepted';
    minRevision++;
  }
  if (r.verifiedAnswer !== undefined) {
    check(r.accepted && matchesAnswer(r.verifiedAnswer, r.accepted));
    confirmTime(r.verifiedAnswer.verifiedAt);
    status = 'answer_verified';
    minRevision++;
  }
  if (r.outboundPreparedAt !== undefined) {
    check(status === 'answer_verified');
    confirmTime(r.outboundPreparedAt);
    status = 'outbound_prepared';
    minRevision++;
  }
  if (r.outboundCard !== undefined) {
    const card = r.outboundCard;
    check(status === 'outbound_prepared' && r.dmDisplay && r.verifiedAnswer && card &&
      uuid(card.uuid) && card.uuid !== r.dispatchToken && typeof card.content === 'string' &&
      card.content === renderOrcaFinalCard(r.verifiedAnswer.text, !!r.source.threadId));
  }
  if (r.outboundClaim !== undefined) {
    check(status === 'outbound_prepared' && r.outboundClaim && id(r.outboundClaim.token) && id(r.outboundClaim.ownerId));
    confirmTime(r.outboundClaim.claimedAt);
    status = 'outbound_claimed';
    minRevision++;
  }
  if (r.sentReply !== undefined) {
    const sameCardAnswer = r.dmLiveCard && !r.dmLiveCard.splitAnswer;
    check(status === (sameCardAnswer ? 'answer_verified' : 'outbound_prepared') && r.sentReply && id(r.sentReply.feishuMessageId) &&
      Object.keys(r.sentReply).every(key => key === 'feishuMessageId' || key === 'sentAt'));
    confirmTime(r.sentReply.sentAt);
    status = 'outbound_sent';
    minRevision += sameCardAnswer ? 1 : 2; // The separate delivery clears its outbound claim.
  }
  if (r.lastOutcome !== undefined) {
    check(validFailure(r.lastOutcome, r.createdAt, r.updatedAt) && outcomeKinds.has(r.lastOutcome.kind));
  }
  if (r.nextRetryAt !== undefined) {
    const outcome = r.lastOutcome;
    check(status === 'received' && r.status === 'received' && outcome?.phase === 'send' &&
      integer(r.nextRetryAt) && r.nextRetryAt >= outcome.at && r.nextRetryAt - outcome.at <= maxRetryDelay);
  }
  if (r.uncertainty !== undefined) {
    const u = r.uncertainty;
    check(r.status === 'uncertain' && !r.terminalFailure && validFailure(u, time, r.updatedAt) &&
      u.lastConfirmedStatus === status && u.phase === phaseFor(status) &&
      equal(r.lastOutcome, { phase: u.phase, reasonCode: u.reasonCode, at: u.at, kind: 'uncertain' }));
    minRevision++;
  } else if (r.terminalFailure !== undefined) {
    const f = r.terminalFailure;
    check(r.status === 'failed_terminal' && (f.phase !== 'outbound' || status === 'outbound_prepared') &&
      phaseFor(status) === f.phase &&
      validFailure(f, time, r.updatedAt) && equal(r.lastOutcome, { ...f, kind: 'terminal' }));
    if (f.reasonCode === 'answer_unverifiable') {
      check(f.phase === 'answer' && r.accepted && r.answerTerminal &&
        matchesOrcaTerminal(r.accepted, r.answerTerminal) && hasOwnSuccessfulTurn(r.answerTerminal) &&
        !r.verifiedAnswer && !r.stoppedTerminal && !r.bodylessTerminal && !r.outboundClaim && !r.sentReply);
    } else if (r.bodylessTerminal !== undefined) {
      check(f.phase === 'answer' && f.reasonCode === 'terminal' && r.accepted &&
        isBodylessTerminalProof(r.accepted, r.bodylessTerminal) && matchesDesktopTerminal(r, r.bodylessTerminal) && !r.verifiedAnswer &&
        (!r.stoppedTerminal || equal(r.stoppedTerminal, r.bodylessTerminal)) &&
        !r.answerTerminal && !r.outboundClaim && !r.sentReply);
    } else check(r.answerTerminal === undefined && r.answerHomeSettled === undefined && r.bodylessHomeSettled === undefined);
    // A policy denial can be committed before a claim exists.
    minRevision += f.phase === 'outbound' && !['authorization_denied', 'card_too_large'].includes(f.reasonCode) ? 2 : 1;
  } else {
    check(r.status === status);
    if (r.lastOutcome) {
      check(((status === 'outbound_prepared' && r.lastOutcome.phase === 'outbound') ||
        (status === 'received' && r.lastOutcome.phase === 'send')) &&
        ['proven_not_sent', 'temporary_busy'].includes(r.lastOutcome.kind));
      minRevision += 2;
    }
  }
  check(r.answerTerminal === undefined || r.terminalFailure?.reasonCode === 'answer_unverifiable');
  check(r.answerVerificationFailure === undefined || r.dmLiveCard?.splitAnswer && hasOwnAnswerFailure(r) &&
    (r.answerVerificationFailure === 'history_boundary' || r.answerVerificationFailure === 'reply_frame'));
  check(r.answerHomeSettled === undefined || r.answerHomeSettled === true && r.answerTerminal);
  check(r.bodylessTerminal === undefined || r.terminalFailure?.reasonCode === 'terminal');
  check(r.bodylessHomeSettled === undefined || r.bodylessHomeSettled === true && r.bodylessTerminal);
  if (r.answerHomeSettled) minRevision++;
  if (r.bodylessHomeSettled) minRevision++;
  check(r.revision >= minRevision);
}

function validateRecords(records: OrcaLedgerRecord[]): void {
  const keys = new Set<string>(), tokens = new Set<string>(), requests = new Set<string>(), trials = new Set<string>();
  const cardIds = new Set<string>(), cardReplyIds = new Set<string>();
  const byKey = new Map(records.map(record => [record.key, record]));
  for (const record of records) {
    validateRecord(record);
    requireThat(!keys.has(record.key) && !tokens.has(record.dispatchToken), 'invalid_snapshot');
    keys.add(record.key);
    tokens.add(record.dispatchToken);
    const trial = orcaRecordTrial(record);
    if (trial) {
      requireThat(!trials.has(trial.id), 'invalid_snapshot');
      trials.add(trial.id);
    }
    if (record.dmLiveCard?.cardId) {
      const card = record.appId + '\0' + record.dmLiveCard.cardId;
      requireThat(!cardIds.has(card), 'invalid_snapshot');
      cardIds.add(card);
    }
    if (record.dmLiveCard?.replyId) {
      const reply = record.appId + '\0' + record.dmLiveCard.replyId;
      requireThat(!cardReplyIds.has(reply), 'invalid_snapshot');
      cardReplyIds.add(reply);
    }
    if (record.stopRequestedBy !== undefined) {
      const command = byKey.get(record.stopRequestedBy);
      requireThat(command?.stopCommand?.targetKey === record.key, 'invalid_snapshot');
    }
    if (record.stopCommand?.targetKey !== undefined) {
      const target = byKey.get(record.stopCommand.targetKey);
      requireThat(target?.stopRequestedBy && !target.stopCommand && sameStopSource(record, target) &&
        (record.stopCommand.cardReply === undefined || record.stopCommand.cardReply === target.dmLiveCard?.replyId), 'invalid_snapshot');
    }
    if (record.accepted) {
      const request = record.accepted.orcaSessionId + '\0' + record.accepted.requestId;
      requireThat(!requests.has(request), 'conflict');
      requests.add(request);
    }
  }
}

type Snapshot = { version: 1 | 2 | 3 | 4 | 5 | 6; records: OrcaLedgerRecord[] };

function hasSeparateAnswers(records: OrcaLedgerRecord[]) {
  return records.some(r => r.dmLiveCard?.splitAnswer);
}

function needsCardFormat(records: OrcaLedgerRecord[]) {
  return records.some(r => r.dmDisplay !== undefined || r.outboundCard !== undefined);
}

function hasCombinedDisplay(records: OrcaLedgerRecord[]) {
  return records.some(r => r.dmLiveCard && r.dmDisplay);
}

// Old dispatchers interpret a settled /stop row as an ordinary received slash
// command. Keep the format fence even after all stop work has settled.
function needsFormatFence(records: OrcaLedgerRecord[]) {
  return records.some(r => r.stopCommand || r.sendNotAdmitted || r.stoppedTerminal);
}

async function writeSnapshot(file: string, version: Snapshot['version'], records: OrcaLedgerRecord[]) {
  const snapshot = { version, records, checksum: hash(JSON.stringify(records)) };
  await writeFileAtomic(file, JSON.stringify(snapshot) + '\n', { mode: 0o600 });
}

async function readEnvelope(file: string): Promise<Snapshot> {
  let bytes: string;
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      bytes = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // With no committed file an interrupted first write is not a known-empty ledger.
    const names = await readdir(dirname(file)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    requireThat(!names.some(name => name.startsWith('.' + basename(file) + '.tmp-')), 'invalid_snapshot');
    return { version: 1, records: [] };
  }
  try {
    const snapshot = JSON.parse(bytes);
    requireThat([1, 2, 3, 4, 5, 6].includes(snapshot?.version) && Array.isArray(snapshot.records) &&
      hash(JSON.stringify(snapshot.records)) === snapshot.checksum, 'invalid_snapshot');
    validateRecords(snapshot.records);
    requireThat(snapshot.version >= 3 || !needsCardFormat(snapshot.records), 'invalid_snapshot');
    requireThat(snapshot.version >= 4 || !snapshot.records.some((r: OrcaLedgerRecord) => r.dmLiveCard), 'invalid_snapshot');
    requireThat(snapshot.version >= 5 || !hasCombinedDisplay(snapshot.records), 'invalid_snapshot');
    requireThat(snapshot.version >= 6 || !hasSeparateAnswers(snapshot.records), 'invalid_snapshot');
    return snapshot;
  } catch {
    throw new LedgerError('orca_ledger_invalid_snapshot');
  }
}

async function readSnapshot(file: string) {
  return (await readEnvelope(file)).records;
}

/** Read-only cutover check. Keep this on the same validator as dispatch and
 * refuse a snapshot that is still being published. */
export function inspectOrcaLedger(root: string, appId: string, session: string) {
  return safe(async () => {
    const home = validateOrcaSession(session);
    const dir = join(orcaLedgerRootDir(root, appId), 'orca-ledger');
    const file = join(dir, 'messages.json');
    const checkCommitted = async () => {
      const names = await readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      requireThat(!names.some(name => name.startsWith('.messages.json.tmp-')), 'invalid_snapshot');
      return lstat(file).then(s => {
        requireThat(s.isFile(), 'invalid_snapshot');
        return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs];
      }, (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      });
    };
    const before = await checkCommitted();
    const { version, records } = await readEnvelope(file);
    requireThat(equal(before, await checkCommitted()), 'busy');
    requireThat(records.every(r => r.appId === appId && (ended(r.status) && !r.outboundClaim ||
      [home, session, undefined].includes(r.orcaSessionId))), 'invalid_snapshot');
    return {
      format: before ? version : null,
      records: records.length,
      checksum: before ? hash(JSON.stringify(records)) : null,
      oneSecond_pending: records.filter(r => r.dmDisplay && r.dmDisplay.oneSecond.phase !== 'settled').length,
      stage_typing_pending: records.filter(r => r.dmDisplay && r.typing && r.typing.phase !== 'settled').length,
      card_pending: records.filter(r => r.outboundCard && !r.stopHomeSettled &&
        ['outbound_prepared', 'outbound_claimed', 'uncertain'].includes(r.status)).length,
      live_entity_pending: records.filter(r => r.dmLiveCard?.initial && !r.dmLiveCard.cardId).length,
      live_mount_pending: records.filter(r => r.dmLiveCard?.cardId && !r.dmLiveCard.replyId).length,
      live_update_pending: records.filter(r => r.dmLiveCard?.update && !r.dmLiveCard.update.applied).length,
    };
  });
}

// Queue local contenders before taking the inter-process lock. Otherwise a normal burst
// of messages in one process can exhaust the shared file lock's bounded retry budget.
const writers = new Map<string, Promise<void>>();
function withSnapshotLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const pending = writers.get(path) ?? Promise.resolve();
  const work = pending.then(() => withConfigFileLock(path, fn));
  const tail = work.then(() => {}, () => {});
  writers.set(path, tail);
  return work.finally(() => { if (writers.get(path) === tail) writers.delete(path); });
}

interface LockOwner { pid: number; token: string }

async function readOwner(path: string): Promise<LockOwner | undefined> {
  try {
    const owner = JSON.parse(await readFile(path, 'utf8'));
    requireThat(owner && integer(owner.pid) && owner.pid > 0 && uuid(owner.token), 'invalid_snapshot');
    return owner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function ownerMayBeAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function needed(record: OrcaLedgerRecord | undefined): OrcaLedgerRecord {
  requireThat(record, 'unknown_key');
  return record;
}

type Transition<R = OrcaLedgerRecord> = (record: R, at: number) => OrcaLedgerRecord | Promise<OrcaLedgerRecord>;
function change(r: OrcaLedgerRecord, at: number, fields: Partial<OrcaLedgerRecord>): OrcaLedgerRecord {
  const next = { ...r, revision: r.revision + 1, updatedAt: at, ...fields };
  return ended(next.status) || next.dmDisplay && next.verifiedAnswer ? cleanupReactions(next) : next;
}

function uncertain(r: OrcaLedgerRecord, at: number, phase: OrcaLedgerPhase, reasonCode: string): OrcaLedgerRecord {
  if (r.status === 'uncertain') {
    requireThat(r.uncertainty?.phase === phase && r.uncertainty.reasonCode === reasonCode, 'conflict');
    return r;
  }
  requireThat(phaseFor(r.status) === phase, 'invalid_state');
  const failure = { phase, at, reasonCode };
  return change(r, at, { status: 'uncertain', nextRetryAt: undefined, uncertainty: { ...failure, lastConfirmedStatus: r.status },
    lastOutcome: { ...failure, kind: 'uncertain' } });
}

function terminal(r: OrcaLedgerRecord, at: number, phase: OrcaLedgerPhase, reasonCode: string): OrcaLedgerRecord {
  const failure = { phase, reasonCode, at };
  return change(r, at, { status: 'failed_terminal', terminalFailure: failure, nextRetryAt: undefined,
    uncertainty: undefined, lastOutcome: { ...failure, kind: 'terminal' } });
}

function delivered(r: OrcaLedgerRecord, at: number, feishuMessageId: string): OrcaLedgerRecord {
  requireThat(id(feishuMessageId), 'invalid_input');
  if (r.sentReply) {
    requireThat(r.sentReply.feishuMessageId === feishuMessageId, 'conflict');
    return r;
  }
  requireThat(r.outboundClaim, 'invalid_state');
  return change(r, at, { status: 'outbound_sent', sentReply: { feishuMessageId, sentAt: at },
    outboundClaim: undefined, uncertainty: undefined, lastOutcome: undefined });
}

function finishAttempt(r: OrcaLedgerRecord, at: number, outcome: OrcaOutboundAttempt): OrcaLedgerRecord {
  if (outcome.kind === 'sent') return delivered(r, at, outcome.feishuMessageId);
  if (outcome.kind === 'uncertain') return uncertain(r, at, 'outbound', outcome.reasonCode);
  const failure: Failure = { phase: 'outbound', at, reasonCode: outcome.reasonCode };
  return change(r, at, {
    status: outcome.kind === 'terminal' ? 'failed_terminal' : 'outbound_prepared',
    lastOutcome: { ...failure, kind: outcome.kind }, outboundClaim: undefined,
    terminalFailure: outcome.kind === 'terminal' ? failure : undefined,
  });
}

async function runAttempt(attempt: Attempt, token: string, record: OrcaLedgerRecord): Promise<OrcaOutboundAttempt> {
  try {
    const outcome = await attempt({ token, record });
    if (outcome?.kind === 'sent') {
      return id(outcome.feishuMessageId) ? { kind: 'sent', feishuMessageId: outcome.feishuMessageId }
        : { kind: 'uncertain', reasonCode: 'missing_reply_id' };
    }
    if (outcome && outcomeKinds.has(outcome.kind)) {
      return { kind: outcome.kind, reasonCode: reason(outcome.reasonCode) };
    }
    return { kind: 'uncertain', reasonCode: 'invalid_outcome' };
  } catch {
    return { kind: 'uncertain', reasonCode: 'attempt_threw' };
  }
}

export function createOrcaMessageLedger(options: {
  rootDir: string; clock?: () => number; createDispatchToken?: () => string;
}): OrcaMessageLedger {
  requireThat(id(options?.rootDir), 'invalid_input');
  const directory = resolve(options.rootDir, 'orca-ledger');
  const filePath = join(directory, 'messages.json');
  const ownerFile = (key: string) => join(directory, 'outbound-' + hash(key) + '.lock');
  const reactionStartFile = (key: string) => join(directory, 'reaction-start-' + hash(key) + '.lock');
  const clock = options.clock ?? Date.now;
  const mintToken = options.createDispatchToken ?? randomUUID;

  async function privateDirectory() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    requireThat((await lstat(directory)).isDirectory(), 'storage');
    await chmod(directory, 0o700);
  }

  // Call under the snapshot lock, which also orders owner registration and
  // release. A live or unconfirmed owner fences writes to this one source.
  async function checkReactionStart(key: string) {
    const path = reactionStartFile(key);
    const owner = await readOwner(path);
    if (owner) {
      if (ownerMayBeAlive(owner.pid)) throw new ReactionStartBusy();
      await unlink(path);
    }
  }

  function transact(key: string, apply: (record: OrcaLedgerRecord | undefined, at: number,
    records: OrcaLedgerRecord[]) => OrcaLedgerRecord | undefined | Promise<OrcaLedgerRecord | undefined>) {
    return safe(async () => {
      await privateDirectory();
      const attempt = () => withSnapshotLock(filePath, async () => {
        const { version, records } = await readEnvelope(filePath);
        const index = records.findIndex(record => record.key === key);
        const prior = records[index];
        if (prior?.dmDisplay) await checkReactionStart(key);
        const now = clock();
        requireThat(integer(now), 'invalid_input');
        const record = await apply(prior, Math.max(now, prior?.updatedAt ?? 0), records);
        if (!record || record === prior) return record;
        if (index < 0) records.push(record);
        else records[index] = record;
        validateRecords(records);
        // V4 readers reject a source row with both display intents.
        const format = version === 6 || hasSeparateAnswers(records) ? 6
          : version === 5 || hasCombinedDisplay(records) ? 5
          : version === 4 || records.some(r => r.dmLiveCard) ? 4
          : version === 3 || needsCardFormat(records) ? 3 : version === 2 || needsFormatFence(records) ? 2 : 1;
        await writeSnapshot(filePath, format, records);
        return record;
      });
      // Let short SDK entries finish without rescheduling the whole body run.
      // A live owner never makes these retries wait inside the snapshot lock.
      for (const pause of [5, 15, 40, 100, 200]) {
        try { return await attempt(); }
        catch (error) {
          if (!(error instanceof ReactionStartBusy)) throw error;
          await delay(pause);
        }
      }
      return attempt();
    });
  }

  const update = (key: string, fn: Transition) => transact(key, (r, at) => fn(needed(r), at)).then(needed);
  const get = (key: string) => safe(async () => (await readSnapshot(filePath)).find(r => r.key === key));

  function startStageReaction(key: string, emoji: OrcaReactionType, eligible: (r: OrcaLedgerRecord) => boolean, start: StartReaction) {
    return withKeyLock(reactionStartFile(key), busyError, async () => {
      const r = needed(await get(key));
      const reaction = orcaReaction(r, emoji);
      if (reaction?.emojiType === emoji && reaction.phase === 'add_unknown' && !reaction.cleanup &&
          reaction.evidence === 'create_started' && eligible(r)) {
        // Source writes are fenced by this owner. The snapshot lock is already
        // released, so dying inside the SDK cannot strand other ledger work.
        start(r.source, r);
      }
    });
  }

  async function readForRecovery() {
    const snapshot = await readEnvelope(filePath);
    if (snapshot.version !== 1 || !needsFormatFence(snapshot.records)) return snapshot.records;
    // A previous stop build could leave V1 rows, including settled commands.
    // Migrate the envelope atomically before dispatching anything from it.
    return withSnapshotLock(filePath, async () => {
      const current = await readEnvelope(filePath);
      if (current.version === 1 && needsFormatFence(current.records)) await writeSnapshot(filePath, 2, current.records);
      return current.records;
    });
  }

  // The per-key owner file spans the entire external call. The short snapshot lock makes
  // acquiring, reclaiming and releasing that file atomic across contenders. A paused PID
  // remains live regardless of file age. Even proven process exit cannot clear the claim.
  async function withKeyLock<T>(path: string, busy: () => Promise<T>, work: () => Promise<T>): Promise<T> {
    return safe(async () => {
      await privateDirectory();
      const owner: LockOwner = { pid: process.pid, token: randomUUID() };
      const acquired = await withSnapshotLock(filePath, async () => {
        const prior = await readOwner(path);
        if (prior && ownerMayBeAlive(prior.pid)) return false;
        await writeFileAtomic(path, JSON.stringify(owner), { mode: 0o600 });
        return true;
      });
      if (!acquired) return busy();
      try {
        return await work();
      } finally {
        await withSnapshotLock(filePath, async () => {
          requireThat(equal(await readOwner(path), owner), 'conflict');
          await unlink(path);
        });
      }
    });
  }
  const busyError = async (): Promise<never> => { throw new LedgerError('orca_ledger_busy'); };

  function acceptance(key: string, a: OrcaAccepted, reconcile: boolean) {
    return update(key, (r, at) => {
      requireThat(r.prepared && validAccepted(a, r.prepared), 'conflict');
      const { requestId, orcaSessionId, delivery, chat } = a;
      // Pin the exact typed payload. The caller may reuse or mutate its callback arguments.
      const accepted: OrcaAccepted = JSON.parse(JSON.stringify({ ...r.prepared, requestId, orcaSessionId, delivery, chat }));
      if (r.accepted) {
        requireThat(equal(r.accepted, accepted), 'conflict');
        return r;
      }
      requireThat(!r.sendNotAdmitted && r.sendGate !== 'prepared' && (reconcile ? r.uncertainty?.lastConfirmedStatus === 'send_prepared'
        : r.status === 'send_prepared'), 'invalid_state');
      return change(r, at, { status: 'send_accepted', accepted, uncertainty: undefined, lastOutcome: undefined });
    });
  }

  function answer(key: string, a: Answer, reconcile: boolean) {
    return update(key, (r, at) => {
      requireThat(r.accepted && matchesAnswer(a, r.accepted), 'conflict');
      if (r.verifiedAnswer) {
        requireThat(r.verifiedAnswer.text === a.text, 'conflict');
        return r;
      }
      requireThat(!r.stoppedTerminal && (reconcile ? r.uncertainty?.lastConfirmedStatus === 'send_accepted'
        : r.status === 'send_accepted'), 'invalid_state');
      return change(r, at, { status: 'answer_verified', uncertainty: undefined, lastOutcome: undefined,
        verifiedAnswer: { text: a.text, requestId: a.requestId, orcaSessionId: a.orcaSessionId, verifiedAt: at } });
    });
  }

  return {
    filePath, get, now: clock,
    async recordInbound(input, allowed) {
      requireThat(input && validSource(input.source) && id(input.scopeId) && optionalId(input.orcaSessionId) &&
        typeof input.inboundText === 'string' && (input.splitAnswer === undefined || input.splitAnswer === true && input.dmLiveCard) &&
        (!(input.dmFinalCard || input.dmLiveCard) ||
          !input.typing && input.orcaSessionId && hasOrcaDmSource(input.source)) &&
        (input.toolTrial === undefined || validOrcaToolTrialGrant(input.toolTrial, input.inboundText) && validOrcaToolTrialProfile(input.toolTrial.profile) &&
          input.dmFinalCard && input.dmLiveCard && input.source.original) &&
        (input.toolRequest === undefined || !input.toolTrial && orcaToolQuestion(input.inboundText) && validOrcaToolTrialProfile(input.toolRequest) &&
          input.dmFinalCard && input.dmLiveCard && input.source.original), 'invalid_input');
      const { appId, messageId, chatId, replyToMessageId, threadId, topicRootId, chatType, senderId, senderIdType } = input.source;
      const original = input.source.original && { ...input.source.original };
      const stopOrigin = input.source.stopOrigin && { ...input.source.stopOrigin };
      const source = { appId, messageId, chatId, replyToMessageId, chatType,
        ...(threadId === undefined ? {} : { threadId }), ...(topicRootId === undefined ? {} : { topicRootId }),
        ...(senderId === undefined ? {} : { senderId }) };
      const key = orcaLedgerKey(appId, messageId);
      let duplicate = false;
      const record = await transact(key, (r, at, records) => {
        if (r) {
          // Redelivery retains the first source's provenance, including its absence on CP4 rows.
          const { senderIdType: _storedType, original: _storedOriginal, stopOrigin: _storedStopOrigin,
            topicRootId: _storedRoot, ...originalSource } = r.source;
          const { topicRootId: _root, ...comparableSource } = source;
          requireThat(equal(originalSource, comparableSource) && r.scopeId === input.scopeId && r.inboundText === input.inboundText &&
            (!input.orcaSessionId || !r.orcaSessionId || r.orcaSessionId === input.orcaSessionId), 'conflict');
          duplicate = true;
          return !r.orcaSessionId && input.orcaSessionId ? change(r, at, { orcaSessionId: input.orcaSessionId }) : r;
        }
        requireThat(!allowed || allowed(input.source), 'authorization_denied');
        // Select the first persisted source and dispatch token under the same
        // lock that serializes identical messages with different Feishu IDs.
        const trial = input.toolTrial;
        requireThat(!trial || !records.some(entry => orcaRecordTrial(entry)?.id === trial.id), 'authorization_denied');
        return { version: 1, key, appId, sourceMessageId: messageId,
          source: { ...source, ...(senderIdType ? { senderIdType } : {}), ...(original ? { original } : {}),
            ...(stopOrigin ? { stopOrigin } : {}) }, scopeId: input.scopeId,
          inboundText: input.inboundText, orcaSessionId: input.orcaSessionId, dispatchToken: mintToken(),
          status: 'received', revision: 1, createdAt: at, updatedAt: at,
          ...(input.typing && { typing: pendingReaction(at) }),
          ...(input.dmFinalCard && { dmDisplay: { oneSecond: pendingReaction(at, 'OneSecond') } }),
          ...(input.dmLiveCard && { dmLiveCard: input.splitAnswer ? { splitAnswer: true as const } : {} }),
          ...(input.toolRequest && { toolRequest: { profile: input.toolRequest } }),
          ...(trial && (isExecutionTrialGrant(trial) ? { executionTrial: { id: trial.id, grantSha256: trial.grantSha256,
            profile: trial.profile, nativeTool: trial.nativeTool, ...(trial.nativeDocId && { nativeDocId: trial.nativeDocId }) } } :
            { toolTrial: { id: trial.id, grantSha256: trial.grantSha256, profile: trial.profile } })) };
      });
      return { record: needed(record), duplicate };
    },
    prepareSend: (key, prepared, guarded, currentToolTrialProfile) => update(key, (r, at) => {
      if (r.stopRequestedBy) return r;
      requireThat(r.status === 'received' && !r.stopCommand, 'invalid_state');
      requireThat(validPrepared(prepared) && equal(prepared, preparedPart(prepared)) &&
        prepared.dispatchToken === r.dispatchToken && (!r.orcaSessionId || matchesTarget(r.orcaSessionId, prepared)), 'conflict');
      const trial = orcaRecordTrial(r);
      if (trial) requireThat(!trial.claimed && guarded && !!trial.profile && trial.profile === currentToolTrialProfile?.() &&
        prepared.prompt === frame(r.inboundText, prepared.nonce, trial.id, r.executionTrial), 'conflict');
      if (r.toolRequest) requireThat(!r.toolRequest.claimed && guarded && r.toolRequest.profile === currentToolTrialProfile?.() &&
        prepared.prompt === frame(r.inboundText, prepared.nonce, undefined, undefined, true), 'conflict');
      return change(r, at, { status: 'send_prepared', prepared: JSON.parse(JSON.stringify(prepared)),
        sendPreparedAt: at, sendGate: guarded ? 'prepared' : undefined, lastOutcome: undefined, nextRetryAt: undefined,
        orcaSessionId: r.orcaSessionId ?? prepared.session });
    }),
    claimSend: (key, nonce, toolTrial, currentToolTrialProfile) => update(key, (r, at) => {
      if (r.stopRequestedBy) return r;
      const trial = orcaRecordTrial(r);
      requireThat(r.status === 'send_prepared' && r.sendGate === 'prepared' && !r.sendNotAdmitted &&
        r.prepared?.nonce === nonce && toolTrial?.id === trial?.id &&
        toolTrial?.grantSha256 === trial?.grantSha256 && !trial?.claimed, 'conflict');
      if (trial) requireThat(!!trial.profile && trial.profile === toolTrial?.profile && trial.profile === currentToolTrialProfile?.() &&
        (!r.executionTrial || toolTrial && isExecutionTrialGrant(toolTrial) && r.executionTrial.nativeTool === toolTrial.nativeTool &&
          r.executionTrial.nativeDocId === toolTrial.nativeDocId), 'conflict');
      if (r.toolRequest) requireThat(!r.toolRequest.claimed && r.toolRequest.profile === currentToolTrialProfile?.(), 'conflict');
      return change(r, at, { sendGate: 'started', ...(r.toolTrial && { toolTrial: { ...r.toolTrial, claimed: true } }),
        ...(r.executionTrial && { executionTrial: { ...r.executionTrial, claimed: true } }),
        ...(r.toolRequest && { toolRequest: { ...r.toolRequest, claimed: true } }) });
    }),
    startToolTrialSend: (key, nonce, toolTrial, start) => safe(() => withSnapshotLock(filePath, async () => {
      const r = needed(await get(key));
      const trial = orcaRecordTrial(r);
      if (r.status !== 'send_prepared' || r.sendGate !== 'started' || r.prepared?.nonce !== nonce ||
          r.stopRequestedBy || r.sendNotAdmitted || r.accepted) return;
      if (toolTrial ? !trial?.claimed || trial.id !== toolTrial.id || trial.grantSha256 !== toolTrial.grantSha256 || !trial.profile ||
          trial.profile !== toolTrial.profile || r.executionTrial && (!isExecutionTrialGrant(toolTrial) ||
            r.executionTrial.nativeTool !== toolTrial.nativeTool || r.executionTrial.nativeDocId !== toolTrial.nativeDocId) :
        !r.toolRequest?.claimed || !!trial) return;
      // Order stop and dispatch under the ledger lock. Do not await the RPC.
      return start(r);
    })),
    recordSendNotAdmitted: (key, nonce) => update(key, (r, at) => {
      requireThat(r.prepared?.nonce === nonce && r.sendGate && !r.accepted, 'conflict');
      if (r.sendNotAdmitted || stoppedBeforeAdmission(r)) return r;
      requireThat(r.status === 'send_prepared' || r.uncertainty?.lastConfirmedStatus === 'send_prepared', 'invalid_state');
      return change(r, at, { status: 'send_prepared', sendNotAdmitted: true,
        uncertainty: undefined, lastOutcome: undefined });
    }),
    recordSendAccepted: (key, a) => acceptance(key, a, false),
    resolveSendAccepted: (key, a) => acceptance(key, a, true),
    recordVerifiedAnswer: (key, a) => answer(key, a, false),
    resolveVerifiedAnswer: (key, a) => answer(key, a, true),
    findLiveCard: (appId, replyId) => safe(async () => (await readSnapshot(filePath)).find(r =>
      r.appId === appId && r.dmLiveCard?.replyId === replyId && !!r.dmLiveCard.cardId)),
    prepareLiveCard: (key, select, replacesUnconfirmedSequence) => update(key, r => {
      const live = r.dmLiveCard;
      requireThat(live, 'invalid_state');
      if (r.sentReply || live.cardId && !live.replyId) return r;
      const last = live.update ?? live.initial;
      const mayShowStop = live.splitAnswer && last?.frame === 'completed' && r.stopRequestedBy && !!live.replyId;
      if (last && terminalLiveFrame(last.frame) && (!live.update || live.update.applied) && !mayShowStop) return r;
      const intent = select(r);
      if (!intent) return r;
      const { frame, thoughts, progress, trace, execution } = typeof intent === 'string' ? { frame: intent } : intent;
      const replaceUnconfirmed = live.update && !live.update.applied && live.update.sequence === replacesUnconfirmedSequence;
      if (last?.frame === frame && equal(live.update?.thoughts, thoughts) && equal(live.update?.progress, progress) &&
          equal(live.update?.trace, trace) && (!live.update || live.update.execution === execution) && !replaceUnconfirmed ||
          ((frame === 'answer' || frame === 'completed') && r.stopRequestedBy)) return r;
      const content = renderLiveCard(frame, r.verifiedAnswer?.text);
      requireThat(content, 'invalid_state');
      const payload = { frame, content, uuid: randomUUID() };
      // Display writes don't change the business revision used by acceptance
      // and Home cleanup. Only a confirmed answer delivery changes that status.
      // Keep the V5 base content readable by the prior build. Thought labels
      // are rendered from this bounded extension only when invoking CardKit.
      return { ...r, dmLiveCard: live.replyId
        ? { ...live, viewWrite: undefined, ...(frame === 'stopped' && { completedTrace: undefined }), update: { ...payload, ...(thoughts && { thoughts }), ...(progress && { progress }),
          ...(execution && { execution }), ...(trace && { trace }), sequence: Math.max(live.update?.sequence ?? 0, live.viewSequence ?? 0) + 1 } }
        : { ...live, initial: payload } };
    }),
    reserveLiveCardView: (key, select, completedTrace, gesture) => transact(key, prior => {
      const r = needed(prior);
      const live = r.dmLiveCard;
      if (!live?.replyId || r.stopRequestedBy || live.update && !live.update.applied || !select(r) ||
          completedTrace && (!canAppendTerminalTrace(r) || equal(completedTrace, live.completedTrace ?? live.update?.trace))) return;
      const sequence = Math.max(live.update?.sequence ?? 0, live.viewSequence ?? 0);
      if (!gesture) return { ...r, dmLiveCard: { ...live, viewWrite: undefined, viewSequence: sequence + 1,
        ...(completedTrace && { completedTrace }) } };
      if (gesture.version > sequence || sequence - gesture.version > 64 ||
          gesture.proof !== orcaCardViewProof(r.dispatchToken, gesture.view, gesture.version) ||
          !/^[A-Za-z0-9_-]{1,128}$/u.test(gesture.eventId)) return;
      const eventSha256 = hash(gesture.eventId);
      if (live.seenViews?.includes(gesture.proof)) {
        const write = live.viewWrite;
        if (!write?.outcome || write.retried || write.proof !== gesture.proof || write.sequence !== sequence ||
            (gesture.afterInteraction ? write.outcome !== 'interaction_busy' || write.eventSha256 !== eventSha256 :
              write.eventSha256 === eventSha256)) return;
        const content = gesture.render(r, sequence);
        if (!content || hash(content) !== write.payloadSha256) return;
        // An unknown receipt can only replay the exact idempotent request.
        // CardKit's interaction rejection proves the earlier write did not apply.
        const { outcome, ...attempt } = write;
        if (outcome === 'unknown') {
          return { ...r, dmLiveCard: { ...live, viewWrite: { ...attempt, retried: true } } };
        }
        const replacement = gesture.render(r, sequence + 1);
        if (!replacement) return;
        return { ...r, dmLiveCard: { ...live, viewSequence: sequence + 1, viewWrite: { ...attempt, sequence: sequence + 1,
          uuid: randomUUID(), payloadSha256: hash(replacement), retried: true } } };
      }
      if (gesture.afterInteraction) return;
      const content = gesture.render(r, sequence + 1);
      if (!content) return;
      const viewWrite = { sequence: sequence + 1, uuid: randomUUID(), proof: gesture.proof, eventSha256, payloadSha256: hash(content) };
      return { ...r, dmLiveCard: { ...live, viewSequence: viewWrite.sequence, viewWrite,
        seenViews: [...(live.seenViews ?? []).slice(-63), gesture.proof] } };
    }),
    recordLiveCardViewOutcome: (key, write, outcome) => update(key, r => {
      const current = r.dmLiveCard?.viewWrite;
      if (!current || current.uuid !== write.uuid || current.sequence !== write.sequence || current.retried !== write.retried || current.outcome) return r;
      const viewWrite = !current.retried && (outcome === 'interaction_busy' || outcome === 'unknown') ? { ...current, outcome } : undefined;
      return { ...r, dmLiveCard: { ...r.dmLiveCard, viewWrite } };
    }),
    async reserveSplitCardMount(key, cardId, uuid, allowed) {
      let reserved = false;
      await update(key, r => {
        const card = r.dmLiveCard;
        if (!card?.splitAnswer || card.mountStarted || card.replyId || card.cardId !== cardId ||
            card.initial?.uuid !== uuid || r.stopRequestedBy || !allowed(r)) return r;
        reserved = true;
        return { ...r, dmLiveCard: { ...card, mountStarted: true } };
      });
      return reserved;
    },
    startLiveCardCall: (key, start) => safe(() => withSnapshotLock(filePath, async () => {
      const record = needed(await get(key));
      requireThat(record.dmLiveCard, 'invalid_state');
      // The result is a handle to the call, not its HTTP promise. Order
      // invocation against /stop without making the ledger wait for HTTP.
      return start(record);
    })),
    recordLiveCardReceipt: (key, receipt) => update(key, (r, at) => {
      const live = r.dmLiveCard;
      requireThat(live?.initial, 'invalid_state');
      const next = { ...live };
      let answerShown = false;
      if (receipt.kind === 'created') {
        requireThat(receipt.uuid === live.initial.uuid && id(receipt.cardId) &&
          (!live.cardId || live.cardId === receipt.cardId), 'conflict');
        if (live.cardId) return r;
        next.cardId = receipt.cardId;
      } else if (receipt.kind === 'mounted') {
        requireThat(receipt.uuid === live.initial.uuid && live.cardId && id(receipt.replyId) &&
          (!live.replyId || live.replyId === receipt.replyId), 'conflict');
        if (live.replyId) return r;
        next.replyId = receipt.replyId;
        answerShown = live.initial.frame === 'answer';
      } else {
        requireThat(live.replyId && live.update, 'conflict');
        if (receipt.sequence < live.update.sequence) return r; // A newer frozen sequence superseded this progress call.
        requireThat(live.update.sequence === receipt.sequence && live.update.uuid === receipt.uuid, 'conflict');
        if (live.update.applied) return r;
        next.update = { ...live.update, applied: true };
        answerShown = live.update.frame === 'answer';
      }
      if (!answerShown) return { ...r, dmLiveCard: next };
      requireThat(r.status === 'answer_verified', 'invalid_state');
      return change(r, at, { dmLiveCard: next, status: 'outbound_sent',
        sentReply: { feishuMessageId: next.replyId!, sentAt: at } });
    }),
    prepareOutbound: (key, renderCard) => update(key, (r, at) => {
      requireThat(!r.dmLiveCard || hasCompletedExecutionCard(r.dmLiveCard), 'invalid_state');
      if (r.stopRequestedBy || ['outbound_prepared', 'outbound_claimed', 'outbound_sent'].includes(r.status)) return r;
      requireThat(r.status === 'answer_verified', 'invalid_state');
      const prepared = change(r, at, { status: 'outbound_prepared', outboundPreparedAt: at });
      if (!renderCard || !r.dmDisplay || r.dmLiveCard?.splitAnswer) return prepared;
      const content = renderOrcaFinalCard(r.verifiedAnswer!.text, !!r.source.threadId);
      return content ? { ...prepared, outboundCard: { uuid: randomUUID(), content } }
        : finishAttempt(prepared, at, { kind: 'terminal', reasonCode: 'card_too_large' });
    }),
    withOutboundClaim: (key, ownerId, attempt, allowed) => withKeyLock<OrcaOutboundClaimResult>(ownerFile(key),
      async () => ({ kind: 'busy', record: needed(await get(key)) }), async () => {
        requireThat(id(ownerId) && typeof attempt === 'function', 'invalid_input');
        let token: string | undefined;
        const record = await update(key, (r, at) => {
          if (r.status !== 'outbound_prepared' || r.stopRequestedBy) return r;
          if (allowed && !allowed(r.source)) {
            return finishAttempt(r, at, { kind: 'terminal', reasonCode: 'authorization_denied' });
          }
          token = randomUUID();
          return change(r, at, { status: 'outbound_claimed', outboundClaim: { token, ownerId, claimedAt: at }, lastOutcome: undefined });
        });
        if (record.terminalFailure?.reasonCode === 'authorization_denied') return { kind: 'denied', record };
        if (record.status === 'outbound_sent') return { kind: 'already_delivered', record };
        if (record.status === 'uncertain') return { kind: 'reconcile', reasonCode: record.uncertainty!.reasonCode, record };
        if (record.status !== 'outbound_claimed') return { kind: 'invalid_state', record };
        if (token === undefined) return { kind: 'reconcile', reasonCode: 'claim_unresolved', record };
        const outcome = await runAttempt(attempt, token, record);
        const result = await update(key, (r, at) => {
          requireThat(r.status === 'outbound_claimed' && r.outboundClaim?.token === token, 'conflict');
          return finishAttempt(r, at, outcome);
        });
        return { kind: 'executed', record: result };
      }),
    markUncertain: (key, phase, reasonCode, expectedRevision) => update(key, async (r, at) => {
      requireThat(integer(expectedRevision) && expectedRevision > 0, 'invalid_input');
      if (r.revision !== expectedRevision || r.stoppedTerminal) return r;
      if (phase === 'outbound') {
        // Claim acquisition and release use this same snapshot lock. Ownership cannot
        // change between this read and the uncertainty write.
        const owner = await readOwner(ownerFile(key));
        requireThat(!owner || !ownerMayBeAlive(owner.pid), 'busy');
      }
      return uncertain(r, at, phase, reason(reasonCode));
    }),
    async recordRunOutcome(key, expectedRevision, outcome) {
      let rejection: RunRejection | undefined;
      const record = await update(key, (r, at) => {
        if (expectedRevision !== r.revision) rejection = 'revision_mismatch';
        else if (outcome.kind !== 'terminal' && r.accepted) rejection = 'accepted_exists';
        else if (outcome.kind === 'terminal' && outcome.reasonCode === 'answer_unverifiable') rejection = 'invalid_state';
        else if (outcome.kind === 'terminal') {
          const confirmed = r.uncertainty?.lastConfirmedStatus ?? r.status;
          if (confirmed !== 'uncertain' && (outcome.phase === 'send' || outcome.phase === 'answer') &&
              phaseFor(confirmed) === outcome.phase) {
            return terminal(r, at, outcome.phase, r.stoppedTerminal && r.stopRequestedBy ? 'stopped' : reason(outcome.reasonCode));
          }
          rejection = 'invalid_state';
        } else if (r.status === 'send_prepared' && outcome.phase === 'send' &&
                   (outcome.kind === 'proven_not_sent' || outcome.kind === 'temporary_busy')) {
          const delay = outcome.retryAfterMs;
          requireThat(delay === undefined || integer(delay), 'invalid_input');
          if (r.stopRequestedBy) return terminal(r, at, 'send', 'stopped');
          return change(r, at, { status: 'received', prepared: undefined, sendPreparedAt: undefined,
            sendGate: undefined, sendNotAdmitted: undefined,
            nextRetryAt: delay === undefined ? undefined : Math.min(Number.MAX_SAFE_INTEGER, at + Math.min(delay, maxRetryDelay)),
            lastOutcome: { kind: outcome.kind, phase: 'send', at, reasonCode: reason(outcome.reasonCode) } });
        } else rejection = 'invalid_state';
        return r;
      });
      return rejection ? { applied: false, reason: rejection, record } : { applied: true, record };
    },
    async recordAnswerUnverifiable(key, expectedRevision, proof, failureDetail) {
      let rejection: AnswerTerminalRejection | undefined;
      const record = await update(key, (r, at) => {
        if (expectedRevision !== r.revision) { rejection = 'revision_mismatch'; return r; }
        if (r.status === 'failed_terminal' && r.terminalFailure?.reasonCode === 'answer_unverifiable' &&
            equal(r.answerTerminal, proof)) return r;
        const confirmed = r.uncertainty?.lastConfirmedStatus ?? r.status;
        if (!r.accepted || r.stopRequestedBy || r.verifiedAnswer || r.stoppedTerminal ||
            confirmed !== 'send_accepted' || phaseFor(confirmed) !== 'answer' ||
            !(r.status === 'send_accepted' || r.status === 'uncertain' && r.uncertainty?.phase === 'answer') ||
            !matchesOrcaTerminal(r.accepted, proof) || !hasOwnSuccessfulTurn(proof)) {
          rejection = 'invalid_state';
          return r;
        }
        const failure: Failure = { phase: 'answer', reasonCode: 'answer_unverifiable', at };
        return change(r, at, { status: 'failed_terminal', terminalFailure: failure, nextRetryAt: undefined,
          uncertainty: undefined, lastOutcome: { ...failure, kind: 'terminal' }, answerTerminal: proof,
          ...(r.dmLiveCard?.splitAnswer && failureDetail && { answerVerificationFailure: failureDetail }),
          answerHomeSettled: undefined });
      });
      return rejection ? { applied: false, reason: rejection, record } : { applied: true, record };
    },
    settleAnswerHome: (key, proof) => update(key, (r, at) => {
      requireThat(r.status === 'failed_terminal' && r.terminalFailure?.reasonCode === 'answer_unverifiable' &&
        r.accepted && equal(r.answerTerminal, proof) && matchesOrcaTerminal(r.accepted, proof) &&
        hasOwnSuccessfulTurn(proof), 'conflict');
      return r.answerHomeSettled ? r : change(r, at, { answerHomeSettled: true });
    }),
    async recordBodylessTerminal(key, expectedRevision, proof) {
      let rejection: AnswerTerminalRejection | undefined;
      const record = await update(key, (r, at) => {
        if (expectedRevision !== r.revision) { rejection = 'revision_mismatch'; return r; }
        const confirmed = r.uncertainty?.lastConfirmedStatus ?? r.status;
        if (r.accepted && r.stoppedTerminal && equal(r.stoppedTerminal, proof) &&
            isBodylessTerminalProof(r.accepted, proof) && !r.verifiedAnswer && !r.answerTerminal &&
            (r.status === 'send_accepted' || r.status === 'uncertain' && r.uncertainty?.phase === 'answer')) {
          const failure: Failure = { phase: 'answer', reasonCode: 'terminal', at };
          return change(r, at, { status: 'failed_terminal', terminalFailure: failure, nextRetryAt: undefined,
            uncertainty: undefined, lastOutcome: { ...failure, kind: 'terminal' }, bodylessTerminal: proof,
            bodylessHomeSettled: undefined });
        }
        if (r.status === 'failed_terminal' && r.terminalFailure?.phase === 'answer' &&
            r.terminalFailure.reasonCode === 'terminal' && r.accepted &&
            isBodylessTerminalProof(r.accepted, proof) && equal(r.stoppedTerminal, proof)) {
          return r.bodylessTerminal ? equal(r.bodylessTerminal, proof) ? r : (rejection = 'invalid_state', r)
            : change(r, at, { bodylessTerminal: proof, bodylessHomeSettled: undefined });
        }
        if (r.status === 'failed_terminal' && r.terminalFailure?.reasonCode === 'terminal' &&
            equal(r.bodylessTerminal ?? desktopSharedTerminal(r)?.proof, proof)) return r;
        if (!r.accepted || r.verifiedAnswer || r.stoppedTerminal || r.answerTerminal ||
            confirmed !== 'send_accepted' || phaseFor(confirmed) !== 'answer' ||
            !(r.status === 'send_accepted' || r.status === 'uncertain' && r.uncertainty?.phase === 'answer') ||
            r.stoppedTerminal !== undefined ||
            !isBodylessTerminalProof(r.accepted, proof) || !matchesDesktopTerminal(r, proof)) {
          rejection = 'invalid_state';
          return r;
        }
        const failure: Failure = { phase: 'answer', reasonCode: 'terminal', at };
        const shared = proof.status === 'done' && proof.desktopStop && r.desktopStop?.state === 'stopped'
          ? { desktopStop: { ...r.desktopStop, shared: { proof } } } : undefined;
        return change(r, at, { status: 'failed_terminal', terminalFailure: failure, nextRetryAt: undefined,
          uncertainty: undefined, lastOutcome: { ...failure, kind: 'terminal' },
          ...(shared ?? { bodylessTerminal: proof, bodylessHomeSettled: undefined }) });
      });
      return rejection ? { applied: false, reason: rejection, record } : { applied: true, record };
    },
    settleBodylessHome: (key, proof) => update(key, (r, at) => {
      const shared = desktopSharedTerminal(r);
      if (r.desktopStop?.state === 'stopped' && shared && equal(shared.proof, proof)) {
        return shared.homeSettled ? r : change(r, at, { desktopStop: { ...r.desktopStop, shared: { proof, homeSettled: true } } });
      }
      requireThat(r.status === 'failed_terminal' && r.bodylessTerminal && r.accepted &&
        equal(r.bodylessTerminal, proof) && isBodylessTerminalProof(r.accepted, proof), 'conflict');
      return r.bodylessHomeSettled ? r : change(r, at, { bodylessHomeSettled: true });
    }),
    resolveOutboundSent: (key, messageId) => withKeyLock(ownerFile(key), busyError,
      () => update(key, (r, at) => delivered(r, at, messageId))),
    // This owner spans only reaction I/O. Never let a reaction write advance the
    // body's revision or invalidate an in-flight acceptance/outcome CAS.
    withTypingOwner: (key, work) => withKeyLock(join(directory, 'typing-' + hash(key) + '.lock'), async () => {}, work),
    updateTyping: (key, expected, fields, emoji = 'Typing', claim) => update(key, (r, at) => {
      let t = orcaReaction(r, emoji);
      if (r.dmDisplay && emoji === 'Typing' && expected === 'pending' && fields.phase === 'add_unknown') {
        if (!claim || !stageTypingAllowed(r, claim.observation) || !claim.allowed(r.source)) return r;
        t ??= pendingReaction(at, 'Typing');
      }
      requireThat(t && t.phase === expected, 'conflict');
      // A terminal transition can win between the worker's read and this claim.
      if (expected === 'pending' && fields.phase === 'add_unknown' && t.cleanup) return r;
      const attempts = fields.backoff ? Math.min(t.attempts + 1, 30) : t.attempts;
      const updatedAt = Math.max(at, t.updatedAt);
      const updated = { ...t, phase: fields.phase, evidence: fields.evidence, attempts, updatedAt,
        retryAt: fields.backoff ? updatedAt + Math.min(1000 * 2 ** (attempts - 1), 60_000) : undefined,
        reactionId: fields.reactionId ?? t.reactionId };
      if (emoji === 'OneSecond') return { ...r, dmDisplay: { ...r.dmDisplay!, oneSecond: updated } };
      // Only a receipt or the exact App's paginated discovery confirms add.
      // Commit that confirmation and release the waiting reaction together.
      if (r.dmDisplay && updated.phase === 'present') {
        return { ...r, typing: updated, dmDisplay: { ...r.dmDisplay, oneSecond: cleanupReaction(r.dmDisplay.oneSecond) } };
      }
      // Retain the v3 evidence shape for a claimed external operation. The
      // saved sample is historical, and does not grant permission to POST.
      if (claim && r.dmDisplay) return { ...r, typing: updated, dmDisplay: { ...r.dmDisplay, observation: { ...claim.observation } } };
      return { ...r, typing: updated };
    }),
    stopTyping: (key, shouldStop, typingOnly) => update(key, r => {
      if (!shouldStop(r.source)) return r;
      if (typingOnly) return !r.typing || r.typing.cleanup ? r : { ...r, typing: cleanupReaction(r.typing) };
      return cleanupReactions(r);
    }),
    startStageTypingCreate: (key, sample, start) => startStageReaction(key, 'Typing', r => stageTypingAllowed(r, sample), start),
    startStageOneSecondCreate: (key, start, currentWait) =>
      startStageReaction(key, 'OneSecond', r => stageWaitingAllowed(r, currentWait?.(r)), start),
    listTypingWork: (appId, allowed, dmFinalCard, isRunning, currentWait) => safe(async () => {
      const now = clock();
      return (await readSnapshot(filePath)).filter(r => {
        if (r.appId !== appId) return false;
        // Evaluate the live policy on this read-only scan, even while the body
        // dispatcher is waiting on another Home. process() rechecks under ownership.
        const disabled = r.dmDisplay && dmFinalCard?.() === false;
        const due = (t: OrcaTypingState | undefined) => {
          if (!t || t.phase === 'settled') return false;
          if (!t.cleanup && (disabled || allowed?.(r.source, r) === false)) return true;
          if (t.phase === 'present' && !t.cleanup) return false;
          return t.retryAt === undefined || t.retryAt <= now || t.phase === 'pending' && t.cleanup;
        };
        if (!r.dmDisplay) return due(r.typing);
        const waiting = r.dmDisplay.oneSecond;
        if (due(waiting) && (waiting.phase !== 'pending' || waiting.cleanup || disabled ||
            allowed?.(r.source, r) === false || stageWaitingAllowed(r, currentWait?.(r)))) return true;
        const running = isRunning?.(r) === true;
        const t = r.typing;
        if (!t) return running && !r.dmDisplay.oneSecond.cleanup;
        if (t.phase === 'present' && !t.cleanup && !running) return true;
        if (t.phase === 'pending' && !t.cleanup && !running && !disabled && allowed?.(r.source, r) !== false) return false;
        return due(t);
      });
    }),
    recordStop: (input, targetId, allowed, card) => {
      const { source, scopeId, orcaSessionId } = input;
      requireThat(validSource(source) && (source.original || source.stopOrigin) && id(scopeId) && id(orcaSessionId) &&
        input.inboundText === '/stop', 'invalid_input');
      const key = orcaLedgerKey(source.appId, source.messageId);
      return transact(key, async (prior, at, records) => {
        if (prior) {
          return prior.stopCommand && prior.stopCommand.cardReply === card?.replyId &&
            prior.orcaSessionId === orcaSessionId && equal(prior.source, source) && allowed(source)
            ? prior : undefined;
        }
        if (!allowed(source)) return;
        const command: OrcaLedgerRecord = { version: 1, key, appId: source.appId, sourceMessageId: source.messageId,
          source, scopeId, orcaSessionId, inboundText: '/stop', dispatchToken: mintToken(),
          status: 'received', revision: 1, createdAt: at, updatedAt: at, stopCommand: {} };
        if (!targetId || targetId === source.messageId) return card ? undefined : command;
        const targetKey = orcaLedgerKey(source.appId, targetId);
        const index = records.findIndex(r => r.key === targetKey);
        const target = records[index];
        if (!target || target.stopCommand || !target.toolRequest && /^\s*\/[\w-]+(?:\s|$)/u.test(target.inboundText) ||
            !sameStopSource(command, target) || !allowed(target.source)) return card ? undefined : command;
        const validCard = () => !card || target.dmLiveCard?.replyId === card.replyId && !!target.dmLiveCard.cardId &&
          card.token === orcaCardToken(target.dispatchToken, target.appId, target.sourceMessageId) && card.allowed(target);
        if (!validCard()) return;
        if (target.dmDisplay && !target.stopRequestedBy) {
          await checkReactionStart(targetKey);
          if (!allowed(source)) return;
          if (!allowed(target.source) || !validCard()) return card ? undefined : command;
        }
        if (card && target.sentReply) return; // Old buttons cannot affect a settled answer.
        command.stopCommand = { targetKey, ...(card && { cardReply: card.replyId }) };
        if (target.stopRequestedBy) return command;
        // Keep the body revision intact while a send receipt or outbound HTTP
        // result is in flight. Only the still-unclaimed work can be cancelled.
        const unclaimed = (target.sendGate === 'prepared' || target.sendNotAdmitted) &&
          (target.status === 'send_prepared' || target.uncertainty?.lastConfirmedStatus === 'send_prepared');
        const receiptCanArrive = target.sendGate === 'started' && !target.sendNotAdmitted && !target.accepted &&
          (target.status === 'send_prepared' || target.uncertainty?.phase === 'send');
        const stopped = cleanupReactions({ ...target, stopRequestedBy: key,
          ...(input.desktopStop && (hasActiveReceipt(target) || receiptCanArrive) && { desktopStop: { state: 'pending' as const } }) });
        records[index] = target.status === 'received' || unclaimed
          ? terminal(stopped, Math.max(at, target.updatedAt), 'send', 'stopped') : stopped;
        return command;
      });
    },
    async reserveDesktopStop(key, accepted, turn, allowed) {
      let reserved = false;
      await transact(key, (prior, _at, records) => {
        const r = needed(prior);
        const command = records.find(row => row.key === r.stopRequestedBy);
        if (r.desktopStop?.state !== 'pending' || !hasActiveReceipt(r) || !equal(r.accepted, accepted) ||
            command?.stopCommand?.targetKey !== key || !sameStopSource(command, r) || !allowed(r, command)) return r;
        reserved = true;
        // Commit before opening the mutation. A restart only has this named binding, never write authority.
        return { ...r, desktopStop: { state: 'reserved', turn } };
      });
      return reserved;
    },
    finishDesktopStop: (key, turn, state) => update(key, r => {
      const stop = r.desktopStop;
      if (!turn) return stop?.state === 'pending' ? { ...r, desktopStop: { state: 'unavailable' } } : r;
      if (!stop || !('turn' in stop) || !equal(turn, stop.turn) || stop.state === 'stopped' ||
          stop.state !== 'reserved' && state !== 'stopped') return r;
      return { ...r, desktopStop: { state, turn } };
    }),
    latestSettledDesktopStop: (appId, sessionId) => safe(async () => {
      const record = (await readSnapshot(filePath)).reverse().find(r => r.appId === appId && r.orcaSessionId === sessionId &&
        r.accepted && r.desktopStop?.state === 'stopped' && (r.desktopStop.shared?.homeSettled ||
          r.bodylessHomeSettled && r.bodylessTerminal?.status === 'done' && r.bodylessTerminal.outcome === 'cancellation'));
      if (record?.accepted && record.desktopStop?.state === 'stopped') {
        return { accepted: record.accepted, turn: record.desktopStop.turn };
      }
    }),
    async claimDesktopStopNotice(key, allowed) {
      let claimed: { target: OrcaLedgerRecord; notice: DesktopStopNotice } | undefined;
      await transact(key, (prior, at, records) => {
        const r = needed(prior), command = r.stopCommand;
        if (!command?.ack || command.ack.state === 'denied' || command.desktopNotice === 'stopped') return r;
        const target = records.find(row => row.key === command.targetKey && row.stopRequestedBy === key);
        const notice = target?.desktopStop?.state;
        if (!target || notice !== 'accepted' && notice !== 'stopped' || notice === command.desktopNotice || !allowed(target, r)) return r;
        claimed = { target, notice };
        return change(r, at, { stopCommand: { ...command, desktopNotice: notice } });
      });
      return claimed;
    },
    listStopAcks: appId => safe(async () => (await readSnapshot(filePath))
      .filter((r, _, records) => {
        if (r.appId !== appId || !r.stopCommand) return false;
        if (!r.stopCommand.ack) return true;
        if (r.stopCommand.ack.state === 'denied') return false;
        const state = records.find(row => row.key === r.stopCommand?.targetKey && row.stopRequestedBy === r.key)?.desktopStop?.state;
        return (state === 'accepted' || state === 'stopped') && state !== r.stopCommand.desktopNotice;
      })),
    async claimStopAck(key, allowed) {
      let notice: StopNotice | undefined;
      const record = needed(await transact(key, (prior, at, records) => {
        const r = needed(prior), command = r.stopCommand;
        requireThat(command, 'invalid_state');
        if (command.ack) return r;
        const target = command.targetKey ? needed(records.find(t => t.key === command.targetKey)) : undefined;
        const canReply = allowed(r.source) && (!target || allowed(target.source));
        if (canReply) notice = stopNotice(target);
        return change(r, at, { stopCommand: { ...command,
          ack: { notice: notice ?? 'choose_source', state: canReply ? 'claimed' : 'denied' } } });
      }));
      return { record, notice };
    },
    finishStopAck: (key, replyId) => update(key, (r, at) => {
      const command = r.stopCommand, ack = command?.ack;
      requireThat(ack?.state === 'claimed', 'invalid_state');
      return change(r, at, { stopCommand: { ...command,
        ack: { ...ack, ...(replyId ? { state: 'sent', replyId } : { state: 'unknown' }) } } });
    }),
    recordStoppedTerminal: (key, proof) => update(key, (r, at) => {
      requireThat(r.accepted && isExclusiveTerminalProof(r.accepted, proof), 'conflict');
      if (r.stoppedTerminal) {
        requireThat(equal(r.stoppedTerminal, proof), 'conflict');
        return r;
      }
      requireThat(r.stopRequestedBy && (r.status === 'send_accepted' || r.uncertainty?.phase === 'answer'), 'invalid_state');
      return change(r, at, { stoppedTerminal: proof });
    }),
    settleStoppedHome: key => update(key, r => r.stopHomeSettled || r.outboundClaim || r.sentReply
      ? r : { ...r, stopHomeSettled: true }),
    listRecoverable: () => safe(async () => (await readForRecovery())
      .filter(r => !r.stopCommand && !r.stopHomeSettled && r.status !== 'outbound_sent' &&
        (r.status !== 'failed_terminal' || r.prepared && stoppedBeforeAdmission(r) ||
          r.terminalFailure?.reasonCode === 'answer_unverifiable' && !r.answerHomeSettled ||
          pendingBodylessHomeProof(r) ||
          r.terminalFailure?.reasonCode === 'terminal' && r.accepted && r.stoppedTerminal &&
          isBodylessTerminalProof(r.accepted, r.stoppedTerminal) && !r.bodylessHomeSettled))
      .sort((a, b) => a.createdAt - b.createdAt || (a.key < b.key ? -1 : Number(a.key > b.key)))),
  };
}
