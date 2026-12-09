import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import {
  hasOwnSuccessfulTurn, inspectPreparedOrcaHome, isBodylessTerminalProof, isExclusiveTerminalProof, matchesOrcaTerminal, recoverBodylessOrcaTerminal,
  recoverOrcaHomeAcceptance, recoverStoppedOrcaTerminal, releaseBodylessOrcaHome, releaseStoppedOrcaHome, releaseUnstartedOrcaHome,
  releaseVerifiedOrcaHome, type OrcaRunCheckpoint, type OrcaTerminal,
} from '../agent/orca/checkpoint';
import { acquireOrcaHome } from '../agent/orca/home-lock';
import { createOrcaThoughtReader, stopOrcaDesktopTurn, verifyOrcaDesktopStop } from '../agent/orca/thought-local';
import type { OrcaDesktopTurn } from '../agent/orca/desktop-stop-proof';
import { frame, isRecord, validPrepared } from '../agent/orca/prepared';
import { approvedOrcaToolTrial, executionTrialFromText, isExecutionTrialGrant, isOrcaToolRequest, orcaToolQuestion,
  validOrcaToolTrialProfile } from '../agent/orca/tool-trial';
import { claimNextOrcaAnswerRecoveryRequest, finishOrcaAnswerRecoveryRequest } from './orca-recovery-control';
import { log } from '../core/logger';
import type { ChatMode } from './chat-mode-cache';
import type { OrcaLedgerRecord, OrcaLedgerSource, OrcaMessageLedger, StopNotice } from './orca-ledger';
import { desktopSharedTerminal, hasOrcaDmSource, hasOwnAnswerFailure, matchesWaitDisplay, orcaLedgerKey, orcaRecordTrial,
  pendingBodylessHomeProof, stoppedBeforeAdmission } from './orca-ledger';
import { replyToOrcaSource } from './orca-reply';
import { orcaCardTransport, OrcaLiveCards } from './orca-live-card';
import { hasCompletedExecutionCard } from './orca-live-card-frames';
import { isExactOrcaStop, orcaStopReplyTarget, orcaTopicRoot } from './orca-stop-source';
import { OrcaTyping } from './orca-typing';
import { orcaCardToken, readOrcaCardAction } from './orca-execution-card';

const slashCommand = /^\s*\/[\w-]+(?:\s|$)/u;
const stopNotices: Record<StopNotice, string> = {
  choose_source: '请用「回复」引用你发给我的原提问。私聊只发 /stop，群里直接 @ 我并发送 /stop。若原提问是话题根消息，目前无法从飞书的引用信息确认目标。普通群还需机器人可读取该群、指令消息和原提问，请联系群管理员检查权限。',
  not_admitted: '已取消这条提问的桥接发送。',
  admission_unknown: '已记录停止请求。这条提问是否送达 Orca 尚未确认，桥接不会重发或发送后续答案。',
  answer_suppressed: '已停止桥接发送这条提问的答案。Orca 运行取消未获确认。',
  reply_unknown: '这条提问的回复已进入发送流程，送达尚未确认。桥接不会重发。',
  already_sent: '这条提问的回复已发送。',
};
const desktopStopNotices = {
  accepted: 'Orca 已接纳停止请求，正在核实该轮次是否停止。',
  stopped: '已核实 Orca 的对应轮次停止。桌面 Stop 也可能中止同轮输入或暂停此会话的队列。',
};

interface DispatcherOptions {
  agent: AgentAdapter;
  channel: LarkChannel;
  ledger: OrcaMessageLedger;
  appId: string;
  session: string;
  allowed(source: OrcaLedgerSource): boolean;
  allowedStop?(source: OrcaLedgerSource): boolean;
  strictPolicy?(): boolean;
  dmFinalCard?(): boolean;
  dmLiveCard?(): boolean;
  splitAnswer?(): boolean;
  dmLiveThought?(): boolean;
  toolTrialProfile?(): string | undefined;
  toolTrialOwner?(source: OrcaLedgerSource): boolean;
}

/** One configured Home serves all the profile's IM scopes. Keep the queue
 * durable at intake, and keep only the order of work in memory. */
export class OrcaImDispatcher {
  private readonly keys = new Map<string, symbol>();
  private readonly acks = new Map<string, symbol>();
  private readonly desktopStops = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, { delayMs: number; at: number }>();
  private readonly targetedRecoveryAttempts = new Set<string>();
  private readonly stopSignal = new AbortController();
  private readonly ownerId = randomUUID();
  private readonly target: string;
  private readonly typing: OrcaTyping;
  private readonly liveCards: OrcaLiveCards;
  private ready = false;
  private activation?: Promise<void>;
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private recoveryControlTimer?: NodeJS.Timeout;
  private recoveryControlRunning?: Promise<void>;
  private ackRunning?: Promise<void>;
  private ackTimer?: NodeJS.Timeout;

  constructor(private readonly opts: DispatcherOptions) {
    this.target = opts.session.slice('orca_session_id:'.length);
    this.typing = new OrcaTyping(opts.ledger, opts.channel, opts.appId, (source, r) => this.opts.allowed(source) &&
      (!this.requiresDmSource(source) || hasOrcaDmSource(source) && r.orcaSessionId === this.target), this.dmFinalCardEnabled);
    this.liveCards = new OrcaLiveCards(opts.ledger, orcaCardTransport(opts.channel), r =>
      this.dmLiveCardEnabled() && r.appId === opts.appId && r.orcaSessionId === this.target && opts.allowed(r.source) &&
      (!(orcaRecordTrial(r) || r.toolRequest) || this.ownsToolRequest(r) && opts.toolTrialOwner?.(r.source) === true),
    { enabled: () => opts.dmLiveThought?.() === true, read: createOrcaThoughtReader() }, this.executionEligible);
  }

  private readonly dmFinalCardEnabled = () => this.opts.dmFinalCard?.() === true;
  private readonly dmLiveCardEnabled = () => this.opts.dmLiveCard?.() === true;
  private readonly executionEligible = (record: OrcaLedgerRecord) => this.dmLiveCardEnabled() &&
    this.opts.dmLiveThought?.() === true && !record.toolTrial &&
    (!(record.executionTrial || record.toolRequest) || this.ownsToolRequest(record)) &&
    this.opts.toolTrialOwner?.(record.source) === true;
  private ownsToolRequest(record: OrcaLedgerRecord) {
    const request = orcaRecordTrial(record) ?? record.toolRequest;
    return !!request?.profile && request.profile === this.opts.toolTrialProfile?.();
  }
  private toolSourceAllowed(source: OrcaLedgerSource) {
    return !!source.original && hasOrcaDmSource(source) && this.mayAdmit(source) && this.dmLiveCardEnabled() &&
      this.dmFinalCardEnabled() && this.opts.dmLiveThought?.() === true && this.opts.toolTrialOwner?.(source) === true;
  }
  private requiresDmSource(source: OrcaLedgerSource): boolean {
    return source.chatType === 'p2p' && (this.dmFinalCardEnabled() || this.dmLiveCardEnabled());
  }

  setConnected(up: boolean): void {
    this.liveCards.setConnected(up);
    this.typing.setConnected(up);
  }

  private mayAdmit(source: OrcaLedgerSource): boolean {
    if (this.requiresDmSource(source)) return hasOrcaDmSource(source) && this.opts.allowed(source);
    return !this.requiresStrictCheck(source) || this.opts.allowed(source);
  }

  async receive(msg: NormalizedMessage, scopeId: string, chatType: ChatMode,
    senderIdType?: OrcaLedgerSource['senderIdType'], original?: OrcaLedgerSource['original'],
    stopOrigin?: OrcaLedgerSource['stopOrigin']): Promise<void> {
    const provenance = original ?? stopOrigin;
    const topicRootId = provenance && orcaTopicRoot(msg);
    const source: OrcaLedgerSource = {
      appId: this.opts.appId, messageId: msg.messageId, chatId: msg.chatId,
      replyToMessageId: msg.messageId,
      chatType: msg.chatType === 'group' && chatType === 'topic' ? 'topic' : msg.chatType, senderId: msg.senderId,
      ...(msg.threadId === undefined ? {} : { threadId: msg.threadId }),
      ...(senderIdType ? { senderIdType } : {}),
      ...(original ? { original } : {}),
      ...(stopOrigin ? { stopOrigin } : {}),
      ...(topicRootId ? { topicRootId } : {}),
    };
    if (this.requiresDmSource(source) && (!hasOrcaDmSource(source) || !this.opts.allowed(source))) return;
    if (msg.content.trim() === '/stop') {
      if (isExactOrcaStop(msg, provenance) && this.allowedStop(source)) {
        const replyTarget = await orcaStopReplyTarget(this.opts.channel, msg, chatType);
        await this.receiveStop(source, scopeId, replyTarget);
      }
      return;
    }
    const direct = original?.mentionedOpenId !== undefined || msg.mentionedBot && !msg.mentionAll;
    const explicitTools = isOrcaToolRequest(msg.content);
    const toolProfile = explicitTools ? this.opts.toolTrialProfile?.() : undefined;
    if (explicitTools && (!orcaToolQuestion(msg.content) || !validOrcaToolTrialProfile(toolProfile) || !this.toolSourceAllowed(source))) return;
    const typing = (explicitTools || !slashCommand.test(msg.content)) && (msg.chatType === 'p2p' || direct);
    // SDK 0.6.0 releases its delivery lock even when the handler throws.
    // Retain this exact authorized input through bounded local storage retries.
    for (const pause of [0, 75, 250, 750]) {
      if (pause) await delay(pause);
      try {
        // Intake also checked policy. Re-check after any local intake retry
        // so a revoked sender cannot create a card intent while queued here.
        const checkedDm = this.requiresDmSource(source);
        if (checkedDm && (!hasOrcaDmSource(source) || !this.opts.allowed(source))) return;
        const stage = checkedDm && typing;
        const live = stage && this.dmLiveCardEnabled();
        const reactions = stage && this.dmFinalCardEnabled();
        const toolTrial = live && reactions && this.toolSourceAllowed(source)
          ? approvedOrcaToolTrial(this.opts.ledger.filePath, source, this.opts.session, msg.content, this.opts.toolTrialProfile?.()) : undefined;
        if (!toolTrial && executionTrialFromText(msg.content.trim()) || toolProfile && !this.toolSourceAllowed(source)) return;
        const input = { source, scopeId, inboundText: msg.content, orcaSessionId: this.target,
          ...(toolTrial && { toolTrial }),
          ...(toolProfile && { toolRequest: toolProfile }),
          ...(live && { dmLiveCard: true as const }),
          ...(live && this.opts.splitAnswer?.() && { splitAnswer: true as const }),
          ...(reactions ? { dmFinalCard: true as const } : typing && !live ? { typing: true as const } : {}) };
        const { record, duplicate } = await this.opts.ledger.recordInbound(input, checkedDm ? latest => this.opts.allowed(latest) &&
          (!(toolTrial || toolProfile) || (toolTrial?.profile ?? toolProfile) === this.opts.toolTrialProfile?.() &&
            this.toolSourceAllowed(latest)) : undefined);
        if (!duplicate && record.dmLiveCard) this.liveCards.schedule(record.key);
        if (!duplicate && (record.typing || record.dmDisplay)) this.typing.wake(record.key);
        this.enqueue(record);
        this.wake();
        return;
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        if (err.message === 'orca_ledger_authorization_denied') return;
        if (err.message === 'orca_ledger_conflict') {
          // A later REST lookup may reveal a thread absent from the first
          // delivery. Keep its original routing and immutable source identity.
          const prior = await this.opts.ledger.get(orcaLedgerKey(source.appId, msg.messageId));
          if (prior?.source.chatId === source.chatId && prior.source.senderId === source.senderId &&
              (prior.source.chatType === 'p2p') === (source.chatType === 'p2p') && prior.source.replyToMessageId === msg.messageId &&
              prior.inboundText === msg.content && prior.orcaSessionId === this.target) {
            this.enqueue(prior);
            this.wake();
            return;
          }
        }
        if (err.message !== 'orca_ledger_storage' && err.message !== 'orca_ledger_busy') throw err;
      }
    }
    throw new Error('orca-inbound-not-persisted');
  }

  private readonly allowedStop = (source: OrcaLedgerSource) => this.opts.allowedStop?.(source) === true;

  private readonly desktopStopAllowed = (target: OrcaLedgerRecord, command: OrcaLedgerRecord) =>
    !this.stopSignal.signal.aborted && target.appId === this.opts.appId && target.orcaSessionId === this.target &&
    command.appId === this.opts.appId && command.orcaSessionId === this.target &&
    this.allowedStop(target.source) && this.allowedStop(command.source) &&
    (!command.stopCommand?.cardReply || this.executionEligible(target)) &&
    (!(orcaRecordTrial(target) || target.toolRequest) || this.ownsToolRequest(target));

  async cardAction(evt: CardActionEvent) {
    const rawApp = isRecord(evt.raw) ? evt.raw.app_id : undefined;
    const app = typeof rawApp !== 'string' ? 'missing' : rawApp === this.opts.appId ? 'matched' : 'mismatch';
    const tag = evt.action.tag === 'button' ? 'button' : 'unsupported';
    const action = readOrcaCardAction(evt.action.value);
    const kind = !action ? 'invalid' : 'view' in action ? 'view' : 'stop';
    log.localInfo('orca', 'card-callback-ingress', { app, tag, kind });
    const localOutcome = (outcome: 'unavailable' | 'invalid_envelope' | 'binding_denied' | 'missing_event' |
      'stop_denied' | 'answer_already_sent' | 'stop_recorded' | 'stop_not_committed' | 'handling_error' | 'callback_deadline') =>
      log.localInfo('orca', 'card-callback-outcome', { kind, outcome });
    if (this.stopSignal.signal.aborted) return localOutcome('unavailable');
    if (app !== 'matched' || tag !== 'button' || !action || !isRecord(evt.raw)) return localOutcome('invalid_envelope');
    const eventId = evt.raw.event_id;
    const toast = (content: string) => ({ toast: { type: 'info', content } });
    const current = (record: OrcaLedgerRecord) => !this.stopSignal.signal.aborted && this.executionEligible(record) &&
      record.appId === this.opts.appId && record.orcaSessionId === this.target && hasOrcaDmSource(record.source) &&
      record.source.chatId === evt.chatId && record.source.original?.senderOpenId === evt.operator.openId &&
      record.dmLiveCard?.replyId === evt.messageId && !!record.dmLiveCard.cardId && this.opts.allowed(record.source) &&
      action.token === orcaCardToken(record.dispatchToken, record.appId, record.sourceMessageId);
    const run = async () => {
      const record = await this.opts.ledger.findLiveCard(this.opts.appId, evt.messageId);
      if (!record || !current(record)) {
        localOutcome('binding_denied');
        return toast('当前无法操作这张卡片。');
      }
      if ('view' in action) {
        if (typeof eventId !== 'string') return localOutcome('missing_event');
        return () => this.liveCards.queueViewAfterCallback(record, current, { ...action, eventId });
      }
      if (!this.allowedStop(record.source)) {
        localOutcome('stop_denied');
        return toast('当前无法操作这张卡片。');
      }
      if (record.sentReply) {
        localOutcome('answer_already_sent');
        return toast(stopNotices.already_sent);
      }
      const messageId = 'orca_card_stop_' + createHash('sha256').update(record.key).digest('hex');
      const source = { ...record.source, messageId, replyToMessageId: messageId };
      const command = await this.receiveStop(source, record.scopeId, record.sourceMessageId,
        { replyId: evt.messageId, token: action.token, allowed: current });
      localOutcome(command ? 'stop_recorded' : 'stop_not_committed');
      return command ? toast('已记录停答请求。') : toast('卡片状态已变化，请查看原回复。');
    };
    // The SDK sends its WebSocket ACK after the handler returns. Only queue
    // navigation if its binding check finishes within the callback budget.
    const controller = new AbortController();
    try {
      const result = await Promise.race([run().catch(() => {
        localOutcome('handling_error');
        return toast('当前无法确认卡片操作。');
      }), delay(1_500, undefined, { signal: controller.signal, ref: false }).then(() => localOutcome('callback_deadline'))]);
      if (typeof result !== 'function') return result;
      void result();
      return {};
    } finally { controller.abort(); }
  }

  private async receiveStop(source: OrcaLedgerSource, scopeId: string, replyTarget?: string,
    card?: Parameters<OrcaMessageLedger['recordStop']>[3]) {
    for (const pause of [0, 75, 250, 750]) {
      if (pause) await delay(pause);
      try {
        const command = await this.opts.ledger.recordStop({
          source, scopeId, inboundText: '/stop', orcaSessionId: this.target,
          ...(process.platform === 'darwin' && { desktopStop: true as const }),
        }, replyTarget, this.allowedStop, card);
        if (!command?.stopCommand) return;
        if (command.stopCommand.targetKey) {
          this.liveCards.endThought(command.stopCommand.targetKey, false);
          const target = await this.opts.ledger.get(command.stopCommand.targetKey);
          if (target) {
            this.enqueue(target);
            this.scheduleDesktopStop(target);
          }
          this.typing.wake(command.stopCommand.targetKey);
          this.liveCards.wake(command.stopCommand.targetKey);
          this.wake();
        }
        if (!command.stopCommand.ack) this.queueAck(command.key);
        return command;
      } catch (err) {
        if (!(err instanceof Error) || !['orca_ledger_storage', 'orca_ledger_busy'].includes(err.message)) throw err;
      }
    }
    throw new Error('orca-stop-not-persisted');
  }

  start(retryAfterHandoff = false): Promise<void> {
    if (this.ready || this.stopSignal.signal.aborted) return Promise.resolve();
    return this.activation ??= this.recover().catch(err => {
      if (!retryAfterHandoff) throw err;
      // The replacement connection is already receiving. Keep its accepted
      // input on disk until a complete scan establishes the recovery order.
      log.warn('orca', 'handoff-scan-failed');
      this.retryLater(() => { void this.start(true); });
    }).finally(() => { this.activation = undefined; });
  }

  /** One explicit attempt against one authorized legacy answer/reconcile row. */
  async recoverAnswerOnce(appId: string, sourceMessageId: string): Promise<'recovered' | 'refused' | 'deferred' | 'terminal'> {
    let key: string;
    try { key = orcaLedgerKey(appId, sourceMessageId); }
    catch { return 'refused'; }
    if (appId !== this.opts.appId) return 'refused';
    if (this.targetedRecoveryAttempts.has(key)) return 'deferred';
    this.targetedRecoveryAttempts.add(key);
    try {
      let record: OrcaLedgerRecord | undefined;
      try { record = await this.opts.ledger.get(key); }
      catch { return 'deferred'; }
      const accepted = record?.accepted;
      const source = record?.source;
      if (!record || !accepted || !source || record.status !== 'uncertain' || record.uncertainty?.phase !== 'answer' ||
          record.uncertainty.lastConfirmedStatus !== 'send_accepted' || record.uncertainty.reasonCode !== 'reconcile' ||
          record.appId !== appId || record.sourceMessageId !== sourceMessageId ||
          source.appId !== appId || source.messageId !== sourceMessageId ||
          source.replyToMessageId !== sourceMessageId || !source.original ||
          (source.chatType === 'topic' && (!source.threadId || !source.topicRootId)) ||
          record.stopRequestedBy || record.stopCommand || record.dmLiveCard || record.verifiedAnswer || record.outboundPreparedAt ||
          record.outboundClaim || record.sentReply || record.orcaSessionId !== this.target ||
          accepted.session !== this.opts.session || accepted.orcaSessionId !== this.target ||
          accepted.dispatchToken !== record.dispatchToken || !record.prepared || !validPrepared(accepted) ||
          accepted.prompt !== frame(record.inboundText, accepted.nonce) || !this.opts.allowed(source)) return 'refused';
      try {
        if (await inspectPreparedOrcaHome(accepted) !== 'orphaned') return 'refused';
        const receipt = await recoverOrcaHomeAcceptance(record.prepared);
        if (!receipt || !isDeepStrictEqual(receipt, accepted)) return 'refused';
      } catch { return 'refused'; }

      const selected = {
        key: record.key, appId: record.appId, sourceMessageId: record.sourceMessageId,
        source: structuredClone(source), dispatchToken: record.dispatchToken, accepted: structuredClone(accepted),
      };
      const result = await this.ask(record);
      if (!result || result === 'defer') return 'deferred';
      await this.process(result);
      let committed: OrcaLedgerRecord | undefined;
      try { committed = await this.opts.ledger.get(key); }
      catch { return 'deferred'; }
      if (!committed || committed.key !== selected.key || committed.appId !== selected.appId ||
          committed.sourceMessageId !== selected.sourceMessageId || committed.dispatchToken !== selected.dispatchToken ||
          !isDeepStrictEqual(committed.source, selected.source) ||
          !isDeepStrictEqual(committed.accepted, selected.accepted)) return 'deferred';
      if (committed.status === 'outbound_sent' && typeof committed.sentReply?.feishuMessageId === 'string' &&
          committed.sentReply.feishuMessageId.trim().length > 0 &&
          committed.verifiedAnswer?.requestId === selected.accepted.requestId &&
          committed.verifiedAnswer.orcaSessionId === selected.accepted.orcaSessionId) return 'recovered';
      if (committed.status === 'failed_terminal' && committed.terminalFailure && !committed.sentReply &&
          !committed.outboundClaim &&
          (committed.terminalFailure.reasonCode !== 'answer_unverifiable' || committed.answerHomeSettled === true) &&
          (!committed.bodylessTerminal || committed.bodylessHomeSettled === true) &&
          (!committed.stopRequestedBy || committed.stopHomeSettled === true)) return 'terminal';
      return 'deferred';
    } catch { return 'deferred'; }
    finally { this.targetedRecoveryAttempts.delete(key); }
  }

  private async recover(): Promise<void> {
    const [records, commands] = await Promise.all([
      this.opts.ledger.listRecoverable(), this.opts.ledger.listStopAcks(this.opts.appId),
    ]);
    const arriving = [...this.keys];
    this.keys.clear();
    // The accepted request owns the transcript boundary. Resume it before
    // allowing even a previously received message to extend that transcript.
    for (let record of records.filter(r => r.accepted && (!(orcaRecordTrial(r) || r.toolRequest) || this.ownsToolRequest(r)))) {
      if (record.accepted && record.stoppedTerminal && isBodylessTerminalProof(record.accepted, record.stoppedTerminal)) {
        const upgraded = await this.opts.ledger.recordBodylessTerminal(record.key, record.revision, record.stoppedTerminal);
        if (upgraded.applied) record = upgraded.record;
      }
      if (record.status === 'uncertain' && record.uncertainty?.phase === 'answer' && record.accepted?.session === this.opts.session) {
        const proof = await recoverBodylessOrcaTerminal(record.accepted);
        if (proof) {
          const recovered = await this.opts.ledger.recordBodylessTerminal(record.key, record.revision, proof);
          if (recovered.applied) record = recovered.record;
        }
      }
      this.enqueue(record);
    }
    for (const record of records.filter(r => !r.accepted)) this.enqueue(record);
    for (const [key, visit] of arriving) this.keys.set(key, visit);
    for (const command of commands) this.acks.set(command.key, Symbol());
    this.ready = true;
    this.typing.start();
    this.wake();
    this.wakeAcks();
    this.startRecoveryControlPump();
  }

  private startRecoveryControlPump() {
    if (this.recoveryControlTimer || this.stopSignal.signal.aborted) return;
    this.recoveryControlTimer = setInterval(() => this.wakeRecoveryControl(), 200);
    this.recoveryControlTimer.unref();
    this.wakeRecoveryControl();
  }

  private wakeRecoveryControl() {
    if (!this.ready || this.stopSignal.signal.aborted || this.recoveryControlRunning) return;
    this.recoveryControlRunning = (async () => {
      for (;;) {
        if (this.stopSignal.signal.aborted) return;
        const claim = await claimNextOrcaAnswerRecoveryRequest(this.opts.ledger.filePath);
        if (!claim) return;
        let outcome: 'recovered' | 'refused' | 'deferred' | 'terminal' = 'deferred';
        try { outcome = await this.recoverAnswerOnce(claim.request.appId, claim.request.sourceMessageId); }
        catch { outcome = 'deferred'; }
        await finishOrcaAnswerRecoveryRequest(claim.file, claim.request.requestId, outcome).catch(() => {});
      }
    })().catch(() => { log.warn('orca', 'recovery-control-failed'); })
      .finally(() => { this.recoveryControlRunning = undefined; });
  }

  async stop(): Promise<void> {
    this.stopSignal.abort();
    this.typing.stop();
    this.liveCards.stop();
    clearTimeout(this.timer);
    clearTimeout(this.ackTimer);
    clearInterval(this.recoveryControlTimer);
    await Promise.all([this.activation, this.running, this.ackRunning, this.recoveryControlRunning, ...this.desktopStops.values()]);
  }

  private queueAck(key: string) {
    this.acks.set(key, Symbol());
    this.wakeAcks();
  }

  private scheduleDesktopStop(record: OrcaLedgerRecord) {
    const { accepted, prepared, stopRequestedBy, key } = record;
    const signal = this.stopSignal.signal;
    if (!this.ready || signal.aborted || record.desktopStop?.state !== 'pending' ||
        !stopRequestedBy || !accepted || !prepared || accepted.session !== this.opts.session || this.desktopStops.has(key)) return;
    const ledger = this.opts.ledger;
    const run = async () => {
      const command = await ledger.get(stopRequestedBy);
      let bound: OrcaDesktopTurn | undefined;
      const allowed = () => !!command && this.desktopStopAllowed(record, command);
      const outcome = allowed() && isDeepStrictEqual(accepted, await recoverOrcaHomeAcceptance(prepared))
        ? await stopOrcaDesktopTurn(accepted, signal, async turn => {
          if (!await ledger.reserveDesktopStop(key, accepted, turn, this.desktopStopAllowed)) return false;
          bound = turn;
          return true;
        }, allowed) : undefined;
      if (signal.aborted) return;
      const current = await ledger.finishDesktopStop(key, bound, outcome ?? 'unknown');
      if (current.desktopStop?.state === 'accepted') this.queueAck(stopRequestedBy);
    };
    this.desktopStops.set(key, run().catch(() => log.warn('orca', 'desktop-stop-unconfirmed'))
      .finally(() => this.desktopStops.delete(key)));
  }

  private wakeAcks(): void {
    if (!this.ready || this.stopSignal.signal.aborted || this.ackRunning || this.ackTimer || !this.acks.size) return;
    this.ackRunning = this.drainAcks().finally(() => {
      this.ackRunning = undefined;
      this.wakeAcks();
    });
  }

  private async drainAcks(): Promise<void> {
    for (const [key, visit] of this.acks) {
      if (this.stopSignal.signal.aborted) return;
      try {
        const { record, notice } = await this.opts.ledger.claimStopAck(key, this.allowedStop);
        if (notice) {
          let receipt: string | undefined;
          const targetKey = record.stopCommand?.targetKey;
          const target = targetKey ? await this.opts.ledger.get(targetKey) : undefined;
          if (!this.stopSignal.signal.aborted && this.allowedStop(record.source) &&
              (!targetKey || target && this.allowedStop(target.source))) {
            if (!record.stopCommand?.cardReply || target && this.executionEligible(target)) {
              receipt = await replyToOrcaSource(this.opts.channel, record.stopCommand?.cardReply ? target!.source : record.source,
                stopNotices[notice], record.dispatchToken)
              .catch(() => undefined);
            }
          }
          // Once claimed, a lost receipt or a crash can never emit this ack again.
          await this.opts.ledger.finishStopAck(key, receipt);
        }
        const update = await this.opts.ledger.claimDesktopStopNotice(key, this.desktopStopAllowed);
        if (update && this.desktopStopAllowed(update.target, record)) {
          await replyToOrcaSource(this.opts.channel, record.stopCommand?.cardReply ? update.target.source : record.source,
            desktopStopNotices[update.notice], randomUUID()).catch(() => undefined);
        }
        if (this.acks.get(key) === visit) this.acks.delete(key);
      } catch {
        log.warn('orca', 'stop-ack-unconfirmed');
        if (this.stopSignal.signal.aborted) return;
        this.ackTimer = setTimeout(() => { this.ackTimer = undefined; this.wakeAcks(); }, 1000);
        this.ackTimer.unref();
        return;
      }
    }
  }

  private enqueue(record: OrcaLedgerRecord): void {
    if (record.appId !== this.opts.appId || record.orcaSessionId !== this.target || record.stopCommand || record.stopHomeSettled ||
        record.status === 'outbound_sent' ||
        record.status === 'failed_terminal' && !(record.prepared && stoppedBeforeAdmission(record) ||
          record.terminalFailure?.reasonCode === 'answer_unverifiable' && record.answerTerminal && !record.answerHomeSettled ||
          pendingBodylessHomeProof(record) ||
          record.terminalFailure?.reasonCode === 'terminal' && record.accepted && record.stoppedTerminal &&
          isBodylessTerminalProof(record.accepted, record.stoppedTerminal) && !record.bodylessHomeSettled) ||
        record.status === 'uncertain' && !record.stopRequestedBy) return;
    if (record.status === 'send_prepared' && !this.keys.has(record.key)) log.warn('orca', 'send-awaiting-receipt');
    this.keys.set(record.key, Symbol());
  }

  private wake(): void {
    if (!this.ready || this.stopSignal.signal.aborted || this.running || this.timer || !this.keys.size) return;
    this.running = this.drain().finally(() => {
      this.running = undefined;
      this.wake();
    });
  }

  private async drain(): Promise<void> {
    let deferred = false;
    let homeBlocked = false;
    for (const [key, visit] of this.keys) {
      if (this.stopSignal.signal.aborted) return;
      try {
        const record = await this.opts.ledger.get(key);
        // Preserve admission order. A different record's persisted answer
        // and receipt can advance independently of a blocked Home or HTTP call.
        if (homeBlocked && record?.status === 'received') continue;
        // The first delivery and the accepted receipt establish a passive wait/read
        // on this Home, even when the profile has since switched to DM-only.
        const original = record?.source.original;
        const finishAccepted = record?.accepted?.session === this.opts.session && original &&
          (original.chatType === 'p2p' || original.mentionedOpenId !== undefined);
        const allowed = record && this.opts.allowed(record.source) &&
          (record.status !== 'received' || !this.requiresDmSource(record.source) || hasOrcaDmSource(record.source));
        if (record?.typing && !record.dmDisplay && !allowed && !finishAccepted) {
          // Preserve the body's existing disposition. A storage failure here
          // leaves the key queued for the next drain, including after restart.
          await this.opts.ledger.stopTyping(key, source => !this.stopSignal.signal.aborted && !this.opts.allowed(source));
        }
        // Local proof can retire the exact lease after revocation. A new
        // send or observation still needs authority for this request.
        if (record && await this.process(record, !!(allowed || finishAccepted || record.stopRequestedBy)) === 'defer') {
          deferred = true;
          if (!record.verifiedAnswer) homeBlocked = true;
          continue;
        }
        if (record?.typing || record?.dmDisplay) this.typing.wake(key);
      } catch {
        // Always reread durable state on retry. A failed commit after an
        // external call must never repeat that call using an in-memory guess.
        log.warn('orca', 'ledger-operation-failed');
        deferred = true;
        homeBlocked = true;
        continue;
      } finally {
        this.liveCards.wake(key);
      }
      // A later intake may have committed stop after this visit read or
      // wrote its snapshot. That intake owns a new visit even on the same key.
      // Another receiver queues on its own dispatcher. Supervisor handoff
      // scans durable rows after the outgoing dispatcher has finished.
      if (this.keys.get(key) !== visit) {
        deferred = true;
        homeBlocked = true;
        continue;
      }
      this.keys.delete(key);
      this.retries.delete(key);
    }
    if (deferred) this.retryLater();
  }

  private retryLater(retry = () => this.wake()): void {
    if (this.stopSignal.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      retry();
    }, 1000);
    this.timer.unref();
  }

  private requiresStrictCheck(source: OrcaLedgerSource): boolean {
    return source.original !== undefined || this.opts.strictPolicy?.() === true;
  }

  private async recoverStoppedSend(record: OrcaLedgerRecord): Promise<OrcaLedgerRecord | 'defer' | undefined> {
    const { prepared, status, key } = record;
    if (prepared?.session !== this.opts.session) return 'defer';
    const accepted = await recoverOrcaHomeAcceptance(prepared);
    if (!accepted) return;
    // A racing sender may already have persisted this same receipt. The
    // ledger only accepts identical evidence for this preparation.
    return status === 'uncertain'
      ? this.opts.ledger.resolveSendAccepted(key, accepted)
      : this.opts.ledger.recordSendAccepted(key, accepted);
  }

  private async process(record: OrcaLedgerRecord, mayObserve = true): Promise<'defer' | void> {
    const { ledger } = this.opts;
    if ((orcaRecordTrial(record) || record.toolRequest) && !this.ownsToolRequest(record)) return;
    if (record.stopHomeSettled) return;
    if (stoppedBeforeAdmission(record) && record.prepared) {
      const released = await releaseUnstartedOrcaHome(record.prepared);
      if (released === 'busy' || released === 'unmatched') return 'defer';
      await ledger.settleStoppedHome(record.key);
      return;
    }
    if (record.accepted && record.stoppedTerminal && isBodylessTerminalProof(record.accepted, record.stoppedTerminal) &&
        !record.bodylessTerminal) {
      const upgraded = await ledger.recordBodylessTerminal(record.key, record.revision, record.stoppedTerminal);
      if (!upgraded.applied) return 'defer';
      record = upgraded.record;
    }
    if (record.status === 'failed_terminal') {
      if (pendingBodylessHomeProof(record)) return this.settleBodylessTerminalHome(record);
      if (record.terminalFailure?.reasonCode === 'answer_unverifiable' && record.answerTerminal && !record.answerHomeSettled) {
        return this.settleUnverifiableAnswerHome(record);
      }
      return;
    }
    if (record.sendNotAdmitted && record.prepared) {
      const released = await releaseUnstartedOrcaHome(record.prepared);
      if (released === 'busy' || released === 'unmatched') return 'defer';
      await ledger.recordRunOutcome(record.key, record.revision,
        { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent', retryAfterMs: 1000 });
      return 'defer';
    }
    if (record.accepted?.session === this.opts.session && !record.verifiedAnswer && !record.bodylessTerminal && !record.stoppedTerminal) {
      const proof = await recoverBodylessOrcaTerminal(record.accepted);
      if (proof) {
        const recovered = await ledger.recordBodylessTerminal(record.key, record.revision, proof);
        if (!recovered.applied) return 'defer';
        record = recovered.record;
      }
    }
    if (record.accepted?.session === this.opts.session && !record.verifiedAnswer && !record.stoppedTerminal) {
      const proof = await recoverStoppedOrcaTerminal(record.accepted);
      if (proof) record = await ledger.recordStoppedTerminal(record.key, proof);
    }
    if (record.stoppedTerminal && record.accepted) {
      // Legacy snapshots may contain a shared/non-own terminal observation.
      // It remains readable but is not authority to retire this Home lease.
      if (!isExclusiveTerminalProof(record.accepted, record.stoppedTerminal)) return 'defer';
      const released = await releaseStoppedOrcaHome(record.accepted, record.stoppedTerminal);
      if (released === 'busy' || released === 'unmatched') return 'defer';
      const outcome = await ledger.recordRunOutcome(record.key, record.revision,
        { kind: 'terminal', phase: 'answer', reasonCode: 'terminal' });
      if (!outcome.applied && outcome.record.status !== 'failed_terminal') return 'defer';
      return;
    }
    if (!mayObserve) return;
    if (record.stopRequestedBy && (record.status === 'send_prepared' || record.uncertainty?.phase === 'send') && record.prepared) {
      const recovered = await this.recoverStoppedSend(record);
      if (recovered === 'defer') return recovered;
      if (recovered) record = recovered;
      else if (record.status === 'uncertain') return 'defer';
    }
    this.scheduleDesktopStop(record);
    switch (record.status) {
      case 'received':
      case 'send_accepted': {
        if (record.status === 'received' && Math.max(record.nextRetryAt ?? 0, this.retries.get(record.key)?.at ?? 0) > Date.now()) return 'defer';
        if (record.status === 'received' && !record.toolRequest && slashCommand.test(record.inboundText)) {
          // A command cannot control this Home. One winner may return a
          // static notice; redelivery must never execute it or repeat it.
          const denied = await ledger.recordRunOutcome(record.key, record.revision,
            { kind: 'terminal', phase: 'send', reasonCode: 'terminal' });
          if (denied.applied && this.opts.allowed(record.source)) await replyToOrcaSource(this.opts.channel, record.source,
            '此 Orca 会话支持普通文字提问。', record.dispatchToken).catch(() => log.warn('orca', 'notice-unconfirmed'));
          return;
        }
        const next = await this.ask(record);
        if (next === 'defer' || !next) return next;
        if (next.stoppedTerminal || next.answerTerminal || pendingBodylessHomeProof(next)) return this.process(next);
        record = next;
        break;
      }
      case 'uncertain': {
        if (!record.stopRequestedBy || record.uncertainty?.phase !== 'answer' || !record.accepted) return;
        const next = await this.ask(record);
        if (next === 'defer' || !next) return next;
        return this.process(next);
      }
      case 'send_prepared': {
        // An abandoned matching lease cannot prove non-admission. Keep the
        // Home fence, and let a concurrently persisted acceptance win the CAS.
        if (!record.prepared || record.prepared.session !== this.opts.session ||
            await inspectPreparedOrcaHome(record.prepared) !== 'orphaned') return 'defer';
        const current = await ledger.markUncertain(record.key, 'send', 'admission_unknown', record.revision);
        if (current.status !== 'uncertain') return 'defer';
        log.warn('orca', 'orphaned-send-unconfirmed');
        return current.stopRequestedBy ? 'defer' : undefined;
      }
      case 'answer_verified':
      case 'outbound_prepared':
      case 'outbound_claimed':
        break;
      default:
        return;
    }

    if (this.stopSignal.signal.aborted) return;
    const { accepted, verifiedAnswer } = record;
    if (!accepted || !verifiedAnswer || accepted.session !== this.opts.session) return;
    const cleanup = await releaseVerifiedOrcaHome(accepted, verifiedAnswer);
    if (cleanup === 'busy') return 'defer';
    if (cleanup === 'unmatched') log.warn('orca', 'verified-lock-unmatched');
    if (record.stopRequestedBy && record.status !== 'outbound_claimed') {
      if (record.dmLiveCard?.splitAnswer) this.liveCards.schedule(record.key);
      await ledger.settleStoppedHome(record.key);
      return;
    }
    if (record.dmLiveCard) {
      // A reopened ledger can already have a mounted card, without an in-memory job.
      if (record.dmLiveCard.replyId || record.dmLiveCard.splitAnswer) this.liveCards.schedule(record.key);
      this.liveCards.answerReady(record.key);
      if (!record.dmLiveCard.splitAnswer) return;
      if (!this.dmLiveCardEnabled() || !this.opts.allowed(record.source)) return;
      if (!hasCompletedExecutionCard(record.dmLiveCard)) return 'defer';
    }
    if (record.status === 'answer_verified') await ledger.prepareOutbound(record.key, this.dmFinalCardEnabled());
    const result = await ledger.withOutboundClaim(record.key, this.ownerId, async ({ record: owned }) => {
      if (this.stopSignal.signal.aborted) return { kind: 'proven_not_sent', reasonCode: 'not_sent' };
      if (!owned.verifiedAnswer) return { kind: 'terminal', reasonCode: 'terminal' };
      if (owned.dmDisplay && this.dmFinalCardEnabled() && !owned.outboundCard && !owned.dmLiveCard?.splitAnswer) {
        return { kind: 'terminal', reasonCode: 'card_intent_missing' };
      }
      if (!this.opts.allowed(owned.source)) {
        return { kind: 'terminal', reasonCode: this.requiresStrictCheck(owned.source) ? 'authorization_denied' : 'terminal' };
      }
      try {
        if ((await ledger.get(owned.key))?.stopRequestedBy) return { kind: 'proven_not_sent', reasonCode: 'not_sent' };
        if (this.stopSignal.signal.aborted) return { kind: 'proven_not_sent', reasonCode: 'not_sent' };
        if (!this.opts.allowed(owned.source)) return { kind: 'terminal', reasonCode: 'authorization_denied' };
        const send = () => replyToOrcaSource(this.opts.channel, owned.source, owned.verifiedAnswer!.text,
          owned.dispatchToken, owned.outboundCard).catch(() => undefined);
        const started = owned.dmLiveCard?.splitAnswer
          ? await ledger.startLiveCardCall(owned.key, latest => !latest.stopRequestedBy &&
            !this.stopSignal.signal.aborted && this.opts.allowed(latest.source) && latest.outboundClaim?.token === owned.outboundClaim?.token &&
            hasCompletedExecutionCard(latest.dmLiveCard) ? { pending: send() } : undefined)
          : { pending: send() };
        if (!started) return { kind: 'proven_not_sent', reasonCode: 'not_sent' };
        const feishuMessageId = await started.pending;
        if (!feishuMessageId || owned.dmLiveCard?.splitAnswer &&
            (feishuMessageId === owned.dmLiveCard.replyId || feishuMessageId === owned.sourceMessageId)) {
          return { kind: 'uncertain', reasonCode: 'reply_unknown' };
        }
        return { kind: 'sent', feishuMessageId };
      } catch {
        return { kind: 'uncertain', reasonCode: 'reply_unknown' };
      }
    }, source => !record.dmDisplay && !this.requiresStrictCheck(source) || this.opts.allowed(source));
    if (result.kind === 'busy') return 'defer';
    if (result.kind === 'reconcile' && result.record.status === 'outbound_claimed') {
      await ledger.markUncertain(record.key, 'outbound', 'reply_unknown', result.record.revision);
      log.warn('orca', 'reply-claim-unconfirmed');
      return;
    }
    log.info('orca', 'reply-status', { status: result.record.status, outcome: result.kind });
  }

  private async settleUnverifiableAnswerHome(record: OrcaLedgerRecord): Promise<'defer' | void> {
    const { accepted, answerTerminal } = record;
    if (!accepted || !answerTerminal) return 'defer';
    let status = await releaseStoppedOrcaHome(accepted, answerTerminal);
    if (status === 'busy') return 'defer';
    if (status === 'unmatched') {
      let lease: Awaited<ReturnType<typeof acquireOrcaHome>>;
      try { lease = await acquireOrcaHome(accepted.orcaSessionId, accepted.nonce, accepted); }
      catch { return 'defer'; }
      let released = false;
      try {
        await lease.recordStoppedTerminal(accepted, answerTerminal);
        await lease.release();
        released = true;
      } catch {
        return 'defer';
      } finally {
        if (!released) await lease.preserve().catch(() => {});
      }
      status = 'cleared';
    }
    if (status !== 'cleared' && status !== 'absent') return 'defer';
    try { await this.opts.ledger.settleAnswerHome(record.key, answerTerminal); }
    catch { return 'defer'; }
  }

  private async settleBodylessTerminalHome(record: OrcaLedgerRecord): Promise<'defer' | void> {
    const { accepted } = record;
    const bodylessTerminal = pendingBodylessHomeProof(record);
    if (!accepted || !bodylessTerminal) return 'defer';
    let status = await releaseBodylessOrcaHome(accepted, bodylessTerminal);
    if (status === 'busy') return 'defer';
    if (status === 'unmatched') {
      let lease: Awaited<ReturnType<typeof acquireOrcaHome>>;
      try { lease = await acquireOrcaHome(accepted.orcaSessionId, accepted.nonce, accepted); }
      catch { return 'defer'; }
      let released = false;
      try {
        await lease.recordBodylessTerminal(accepted, bodylessTerminal);
        await lease.release();
        released = true;
      } catch {
        return 'defer';
      } finally {
        if (!released) await lease.preserve().catch(() => {});
      }
      status = 'cleared';
    }
    if (status !== 'cleared' && status !== 'absent') return 'defer';
    try { await this.opts.ledger.settleBodylessHome(record.key, bodylessTerminal); }
    catch { return 'defer'; }
  }

  private async ask(initial: OrcaLedgerRecord): Promise<OrcaLedgerRecord | 'defer' | undefined> {
    const { agent, ledger } = this.opts;
    const { key, dispatchToken } = initial;
    const signal = this.stopSignal.signal;
    const toolTrial = orcaRecordTrial(initial);
    const toolRequest = initial.toolRequest;
    if (signal.aborted || (toolTrial || toolRequest) && !this.ownsToolRequest(initial)) return;
    const toolTrialId = toolTrial?.id;
    const toolTrialNative = initial.executionTrial;
    const toolOptIn = toolRequest && true as const;
    const toolRequestAllowed = (source: OrcaLedgerSource) => toolRequest?.profile === this.opts.toolTrialProfile?.() && this.toolSourceAllowed(source);
    const trialStillAuthorized = (source = initial.source) => {
      if (!toolTrial || !this.toolSourceAllowed(source)) return;
      const grant = approvedOrcaToolTrial(ledger.filePath, source, this.opts.session, initial.inboundText, this.opts.toolTrialProfile?.());
      if (grant?.id === toolTrial.id && grant.grantSha256 === toolTrial.grantSha256 && grant.profile === toolTrial.profile &&
          (!toolTrialNative || isExecutionTrialGrant(grant) && grant.nativeTool === toolTrialNative.nativeTool &&
            grant.nativeDocId === toolTrialNative.nativeDocId)) return grant;
    };
    if (!initial.accepted && (toolTrial && (toolTrial.claimed || !trialStillAuthorized()) ||
        toolRequest && (toolRequest.claimed || !toolRequestAllowed(initial.source)))) {
      await ledger.recordRunOutcome(key, initial.revision, { kind: 'terminal', phase: 'send', reasonCode: 'authorization_denied' });
      return;
    }
    let record = initial;
    const display = record.dmDisplay ? this.typing.watch(key) : undefined;
    const liveDisplay = record.dmLiveCard && this.liveCards.watch(key);
    const onWaitDisplay: OrcaRunCheckpoint['onWaitDisplay'] = (display || liveDisplay) && (sample => {
      if (!matchesWaitDisplay(record.accepted, sample)) return;
      display?.observe(sample);
      liveDisplay?.(sample);
    });
    // This callback runs under the adapter's Home lock. Once another profile
    // extends Home history, a fresh read might no longer verify this answer.
    const onVerified = async (answer: { text: string; requestId: string; orcaSessionId: string }) => {
      this.liveCards.endThought(key, true);
      const current = await ledger.get(key);
      record = current?.status === 'uncertain' && current.uncertainty?.phase === 'answer'
        ? await ledger.resolveVerifiedAnswer(key, answer)
        : await ledger.recordVerifiedAnswer(key, answer);
      if (record.verifiedAnswer?.requestId !== answer.requestId || record.verifiedAnswer.text !== answer.text) {
        throw new Error('orca-answer-not-persisted');
      }
    };
    const confirmDesktopStop: NonNullable<OrcaRunCheckpoint['confirmDesktopStop']> = async proof => {
      const current = await ledger.get(key);
      const stop = current?.desktopStop;
      const accepted = current?.accepted;
      if (!accepted || !stop || !('turn' in stop) || !matchesOrcaTerminal(accepted, proof) ||
          proof.status !== 'done' || proof.outcome !== 'cancellation') return;
      if (stop.state !== 'stopped') {
        if (!await verifyOrcaDesktopStop(accepted, stop.turn, signal)) return;
        const verified = await ledger.finishDesktopStop(key, stop.turn, 'stopped');
        if (verified.stopRequestedBy) this.queueAck(verified.stopRequestedBy);
      }
      return stop.turn;
    };
    const onTerminal: NonNullable<OrcaRunCheckpoint['onTerminal']> = async (proof, persistHomeProof) => {
      const stopped = (await ledger.get(key))?.stopRequestedBy;
      // A wait result is not exclusive terminal authority unless it proves
      // this exact request's own successful turn. Shared/non-own results stay fenced.
      if (!stopped || !isExclusiveTerminalProof(record.accepted!, proof)) return false;
      await persistHomeProof();
      record = await ledger.recordStoppedTerminal(key, proof);
      return isExclusiveTerminalProof(record.accepted!, record.stoppedTerminal);
    };
    const onBodylessTerminal: NonNullable<OrcaRunCheckpoint['onBodylessTerminal']> = async (proof, persistHomeProof) => {
      if (!record.accepted || !isBodylessTerminalProof(record.accepted, proof)) return false;
      this.liveCards.endThought(key, false);
      await persistHomeProof();
      const current = await ledger.get(key);
      if (!current?.accepted || current.accepted.requestId !== proof.requestId ||
          current.accepted.orcaSessionId !== proof.orcaSessionId) return false;
      const saved = await ledger.recordBodylessTerminal(key, current.revision, proof);
      record = saved.record;
      return saved.applied;
    };
    const onAnswerUnverifiable: NonNullable<OrcaRunCheckpoint['onAnswerUnverifiable']> = async (proof, persistHomeProof, failure) => {
      if (!hasOwnSuccessfulTurn(proof)) return false;
      const current = await ledger.get(key);
      if (current?.stopRequestedBy) return onTerminal(proof, persistHomeProof);
      if (!current?.accepted || !isExclusiveTerminalProof(current.accepted, proof)) return false;
      this.liveCards.endThought(key, true);
      const saved = await ledger.recordAnswerUnverifiable(key, current.revision, proof, failure);
      record = saved.record;
      if (!saved.applied) {
        if (saved.reason === 'revision_mismatch') return false;
        throw new Error('orca-answer-terminal-conflict');
      }
      await persistHomeProof();
      return true;
    };
    let finalText: string | undefined;
    let terminal: Extract<AgentEvent, { type: 'done' | 'error' }> | undefined;
    const afterDesktopStop = !record.accepted ? await ledger.latestSettledDesktopStop(this.opts.appId, this.target) : undefined;
    const answerOnly = record.dmLiveCard?.splitAnswer;
    const run = agent.run({
      runId: dispatchToken, prompt: record.inboundText, signal,
      orcaCheckpoint: record.accepted ? { mode: 'resume', dispatchToken, accepted: record.accepted, toolTrialId, toolTrialNative,
        toolOptIn, answerOnly, onWaitDisplay, onVerified, onTerminal,
        onAnswerUnverifiable, onBodylessTerminal, confirmDesktopStop } : {
        mode: 'new', dispatchToken, toolTrialId, toolTrialNative, toolOptIn, answerOnly,
        onWaitDisplay, onVerified, onTerminal, afterDesktopStop,
        onAnswerUnverifiable, onBodylessTerminal, confirmDesktopStop,
        beforeSend: async (prepared) => {
          if (signal.aborted || record.status !== 'received') throw new Error('orca-send-unavailable');
          const claimed = await ledger.prepareSend(key, prepared, true, this.opts.toolTrialProfile);
          if (claimed.status !== 'send_prepared' || claimed.prepared?.nonce !== prepared.nonce) {
            throw new Error('orca-send-already-owned');
          }
          record = claimed;
          // If the policy changed while the checkpoint was being written, the
          // adapter still has positive non-admission evidence and releases Home.
          if (!this.mayAdmit(record.source)) throw new Error('orca-send-unavailable');
        },
        claimSend: async (nonce) => {
          const grant = toolTrial ? trialStillAuthorized() : undefined;
          if ((toolTrial || toolRequest) && (signal.aborted || (toolTrial ? !grant : !toolRequestAllowed(record.source)))) {
            throw new Error('orca-tools-unavailable');
          }
          record = await ledger.claimSend(key, nonce, grant, this.opts.toolTrialProfile);
          if (record.stopRequestedBy || record.sendGate !== 'started' || !this.mayAdmit(record.source) ||
              (toolTrial || toolRequest) && !this.toolSourceAllowed(record.source)) {
            throw new Error('orca-send-unavailable');
          }
        },
        startToolTrialSend: (toolTrial || toolRequest) && ((nonce, start) => ledger.startToolTrialSend(key, nonce, toolTrial, latest => {
          if (signal.aborted || (toolTrial ? !trialStillAuthorized(latest.source) : !toolRequestAllowed(latest.source))) return;
          return start();
        })),
        onNotAdmitted: async () => {
          // The adapter still owns this lease. Commit positive non-admission
          // for its exact nonce before release, regardless of stop timing.
          if (record.status === 'send_prepared' && record.prepared) {
            record = await ledger.recordSendNotAdmitted(key, record.prepared.nonce);
          }
        },
        onAccepted: async (accepted, observationDeadline) => {
          record = await ledger.recordSendAccepted(key, accepted);
          if (record.status !== 'send_accepted' || record.accepted?.requestId !== accepted.requestId) {
            throw new Error('orca-acceptance-not-persisted');
          }
          const admitted = record;
          this.scheduleDesktopStop(record);
          void Promise.resolve().then(() => this.liveCards.observeThought(admitted, observationDeadline)).catch(() => {});
          this.liveCards.wake(key);
        },
      },
    });
    try {
      for await (const event of run.events) {
        if (event.type === 'final_text') finalText = event.content;
        if (event.type === 'error' || event.type === 'done') terminal = event;
      }
    } finally {
      this.liveCards.endThought(key, !record.stopRequestedBy && (!!record.verifiedAnswer || hasOwnAnswerFailure(record)));
      display?.close();
    }
    if (record.verifiedAnswer) {
      if (signal.aborted) return; // The replacement connection owns delivery after shutdown.
      if (terminal?.type === 'done' && terminal.terminationReason === 'normal' && finalText === record.verifiedAnswer.text) return record;
      // The locked onVerified commit is independent of subsequent local
      // timeout/teardown. Recover from disk without another Orca invocation.
      log.warn('orca', 'verified-before-run-exit');
      return ledger.get(key);
    }

    const disposition = terminal?.type === 'error' ? terminal.orcaDisposition : undefined;
    if (record.stoppedTerminal) return signal.aborted ? undefined : record;
    if (record.answerTerminal || record.bodylessTerminal || desktopSharedTerminal(record)) return signal.aborted ? undefined : record;
    // Even during shutdown, commit the adapter's last proven outcome (for
    // example, cancellation after beforeSend but before invoking the CLI).
    if (signal.aborted && !disposition) return;
    if (disposition === 'target_busy' || (disposition === 'resume_wait' && record.accepted)) return 'defer';
    if (record.sendNotAdmitted && disposition !== 'not_sent') return 'defer';
    const phase = record.accepted ? 'answer' : 'send';
    if (!record.accepted && (disposition === 'not_sent' || record.status === 'received' && disposition === 'reconcile')) {
      // Before this run's beforeSend succeeds, a Home fence describes a
      // previous request. This message retains its own received state.
      const previous = this.retries.get(key);
      const delayMs = Math.min((previous?.delayMs ?? 500) * 2, 60_000);
      this.retries.set(key, { delayMs, at: Date.now() + delayMs });
      if (record.status === 'send_prepared') await ledger.recordRunOutcome(key, record.revision,
        { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent', retryAfterMs: delayMs });
      if (!previous) log.warn('orca', 'waiting-before-admission', { disposition });
      return 'defer';
    } else if (disposition === 'terminal') {
      await ledger.recordRunOutcome(key, record.revision, { kind: 'terminal', phase, reasonCode: 'terminal' });
    } else {
      // A stale received snapshot has no authority over a newer sender's
      // prepared attempt, even though both records are in the send phase.
      // A stopped accepted request is still observable if the local wait ends,
      // including when Orca is waiting for human input.
      if (record.accepted && (await ledger.get(key))?.stopRequestedBy) return 'defer';
      const current = await ledger.markUncertain(key, phase,
        record.accepted ? 'reconcile' : 'admission_unknown', record.revision);
      if (current.stopRequestedBy) return 'defer';
      if (current.status !== 'uncertain') return 'defer';
    }
    log.warn('orca', 'request-incomplete', { phase, disposition: disposition ?? 'unconfirmed' });
  }
}
