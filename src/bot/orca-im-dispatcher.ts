import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { LarkChannel, NormalizedMessage } from '@larksuite/channel';
import type { AgentAdapter, AgentEvent } from '../agent/types';
import { inspectPreparedOrcaHome, releaseVerifiedOrcaHome } from '../agent/orca/checkpoint';
import { log } from '../core/logger';
import type { ChatMode } from './chat-mode-cache';
import type { OrcaLedgerRecord, OrcaLedgerSource, OrcaMessageLedger } from './orca-ledger';
import { orcaLedgerKey } from './orca-ledger';
import { replyToOrcaSource } from './orca-reply';
import { OrcaTyping } from './orca-typing';

const slashCommand = /^\s*\/[\w-]+(?:\s|$)/u;

interface DispatcherOptions {
  agent: AgentAdapter;
  channel: LarkChannel;
  ledger: OrcaMessageLedger;
  appId: string;
  session: string;
  allowed(source: OrcaLedgerSource): boolean;
  strictPolicy?(): boolean;
}

/** One configured Home serves all the profile's IM scopes. Keep the queue
 * durable at intake, and keep only the order of work in memory. */
export class OrcaImDispatcher {
  private readonly keys = new Set<string>();
  private readonly retries = new Map<string, { delayMs: number; at: number }>();
  private readonly stopSignal = new AbortController();
  private readonly ownerId = randomUUID();
  private readonly target: string;
  private readonly typing: OrcaTyping;
  private ready = false;
  private activation?: Promise<void>;
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;

  constructor(private readonly opts: DispatcherOptions) {
    this.target = opts.session.slice('orca_session_id:'.length);
    this.typing = new OrcaTyping(opts.ledger, opts.channel, opts.appId, opts.allowed);
  }

  async receive(msg: NormalizedMessage, scopeId: string, chatType: ChatMode,
    senderIdType?: OrcaLedgerSource['senderIdType'], original?: OrcaLedgerSource['original']): Promise<void> {
    const source: OrcaLedgerSource = {
      appId: this.opts.appId, messageId: msg.messageId, chatId: msg.chatId,
      replyToMessageId: msg.messageId, threadId: msg.threadId,
      chatType: msg.chatType === 'group' && chatType === 'topic' ? 'topic' : msg.chatType, senderId: msg.senderId,
      ...(senderIdType ? { senderIdType } : {}),
      ...(original ? { original } : {}),
    };
    const direct = original?.mentionedOpenId !== undefined || msg.mentionedBot && !msg.mentionAll;
    const typing = !slashCommand.test(msg.content) && (msg.chatType === 'p2p' || direct);
    const input = { source, scopeId, inboundText: msg.content, orcaSessionId: this.target, ...(typing ? { typing: true as const } : {}) };
    // SDK 0.6.0 releases its delivery lock even when the handler throws.
    // Retain this exact authorized input through bounded local storage retries.
    for (const pause of [0, 75, 250, 750]) {
      if (pause) await delay(pause);
      try {
        const { record, duplicate } = await this.opts.ledger.recordInbound(input);
        if (!duplicate && record.typing) this.typing.wake(record.key);
        this.enqueue(record);
        this.wake();
        return;
      } catch (err) {
        if (!(err instanceof Error)) throw err;
        if (err.message === 'orca_ledger_conflict') {
          // A later REST lookup may reveal a thread absent from the first
          // delivery. Keep its original routing and immutable source identity.
          const prior = await this.opts.ledger.get(orcaLedgerKey(source.appId, msg.messageId));
          if (prior?.source.chatId === source.chatId && prior.source.senderId === source.senderId &&
              (prior.source.chatType === 'p2p') === (source.chatType === 'p2p') && prior.source.replyToMessageId === msg.messageId &&
              prior.inboundText === input.inboundText && prior.orcaSessionId === this.target) {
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

  private async recover(): Promise<void> {
    const records = await this.opts.ledger.listRecoverable();
    const arriving = [...this.keys];
    this.keys.clear();
    // The accepted request owns the transcript boundary. Resume it before
    // allowing even a previously received message to extend that transcript.
    for (const record of records.filter(r => r.accepted)) this.enqueue(record);
    for (const record of records.filter(r => !r.accepted)) this.enqueue(record);
    for (const key of arriving) this.keys.add(key);
    this.ready = true;
    this.typing.start();
    this.wake();
  }

  async stop(): Promise<void> {
    this.stopSignal.abort();
    this.typing.stop();
    clearTimeout(this.timer);
    await Promise.all([this.activation, this.running]);
  }

  private enqueue(record: OrcaLedgerRecord): void {
    if (record.appId !== this.opts.appId || record.orcaSessionId !== this.target ||
        ['outbound_sent', 'failed_terminal', 'uncertain'].includes(record.status)) return;
    if (record.status === 'send_prepared' && !this.keys.has(record.key)) log.warn('orca', 'send-awaiting-receipt');
    this.keys.add(record.key);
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
    for (const key of this.keys) {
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
        const allowed = record && this.opts.allowed(record.source);
        if (record?.typing && !allowed && !finishAccepted) {
          // Preserve the body's existing disposition. A storage failure here
          // leaves the key queued for the next drain, including after restart.
          await this.opts.ledger.stopTyping(key, source => !this.stopSignal.signal.aborted && !this.opts.allowed(source));
        }
        if (record && (allowed || finishAccepted) && await this.process(record) === 'defer') {
          deferred = true;
          if (!record.verifiedAnswer) homeBlocked = true;
          continue;
        }
        if (record?.typing) this.typing.wake(key);
      } catch {
        // Always reread durable state on retry. A failed commit after an
        // external call must never repeat that call using an in-memory guess.
        log.warn('orca', 'ledger-operation-failed');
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

  private async process(record: OrcaLedgerRecord): Promise<'defer' | void> {
    const { ledger } = this.opts;
    switch (record.status) {
      case 'received':
      case 'send_accepted': {
        if (record.status === 'received' && Math.max(record.nextRetryAt ?? 0, this.retries.get(record.key)?.at ?? 0) > Date.now()) return 'defer';
        if (record.status === 'received' && slashCommand.test(record.inboundText)) {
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
        record = next;
        break;
      }
      case 'send_prepared': {
        // An abandoned matching lease cannot prove non-admission. Keep the
        // Home fence, and let a concurrently persisted acceptance win the CAS.
        if (!record.prepared || record.prepared.session !== this.opts.session ||
            await inspectPreparedOrcaHome(record.prepared) !== 'orphaned') return 'defer';
        const current = await ledger.markUncertain(record.key, 'send', 'admission_unknown', record.revision);
        if (current.status !== 'uncertain') return 'defer';
        log.warn('orca', 'orphaned-send-unconfirmed');
        return;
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
    if (record.status === 'answer_verified') await ledger.prepareOutbound(record.key);
    const result = await ledger.withOutboundClaim(record.key, this.ownerId, async ({ record: owned }) => {
      if (this.stopSignal.signal.aborted) return { kind: 'proven_not_sent', reasonCode: 'not_sent' };
      if (!owned.verifiedAnswer) return { kind: 'terminal', reasonCode: 'terminal' };
      if (!this.opts.allowed(owned.source)) {
        return { kind: 'terminal', reasonCode: this.requiresStrictCheck(owned.source) ? 'authorization_denied' : 'terminal' };
      }
      try {
        const feishuMessageId = await replyToOrcaSource(this.opts.channel, owned.source, owned.verifiedAnswer.text, owned.dispatchToken);
        return { kind: 'sent', feishuMessageId };
      } catch {
        return { kind: 'uncertain', reasonCode: 'reply_unknown' };
      }
    }, source => !this.requiresStrictCheck(source) || this.opts.allowed(source));
    if (result.kind === 'busy') return 'defer';
    if (result.kind === 'reconcile' && result.record.status === 'outbound_claimed') {
      await ledger.markUncertain(record.key, 'outbound', 'reply_unknown', result.record.revision);
      log.warn('orca', 'reply-claim-unconfirmed');
      return;
    }
    log.info('orca', 'reply-status', { status: result.record.status, outcome: result.kind });
  }

  private async ask(initial: OrcaLedgerRecord): Promise<OrcaLedgerRecord | 'defer' | undefined> {
    const { agent, ledger } = this.opts;
    const { key, dispatchToken } = initial;
    const signal = this.stopSignal.signal;
    if (signal.aborted) return;
    let record = initial;
    // This callback runs under the adapter's Home lock. Once another profile
    // extends Home history, a fresh read might no longer verify this answer.
    const onVerified = async (answer: { text: string; requestId: string; orcaSessionId: string }) => {
      record = await ledger.recordVerifiedAnswer(key, answer);
      if (record.verifiedAnswer?.requestId !== answer.requestId || record.verifiedAnswer.text !== answer.text) {
        throw new Error('orca-answer-not-persisted');
      }
    };
    let finalText: string | undefined;
    let terminal: Extract<AgentEvent, { type: 'done' | 'error' }> | undefined;
    const run = agent.run({
      runId: dispatchToken, prompt: record.inboundText, signal,
      orcaCheckpoint: record.accepted ? { mode: 'resume', dispatchToken, accepted: record.accepted, onVerified } : {
        mode: 'new', dispatchToken, onVerified,
        beforeSend: async (prepared) => {
          if (signal.aborted || record.status !== 'received') throw new Error('orca-send-unavailable');
          const claimed = await ledger.prepareSend(key, prepared);
          if (claimed.status !== 'send_prepared' || claimed.prepared?.nonce !== prepared.nonce) {
            throw new Error('orca-send-already-owned');
          }
          record = claimed;
          // If the policy changed while the checkpoint was being written, the
          // adapter still has positive non-admission evidence and releases Home.
          if (this.requiresStrictCheck(record.source) && !this.opts.allowed(record.source)) throw new Error('orca-send-unavailable');
        },
        onAccepted: async (accepted) => {
          record = await ledger.recordSendAccepted(key, accepted);
          if (record.status !== 'send_accepted' || record.accepted?.requestId !== accepted.requestId) {
            throw new Error('orca-acceptance-not-persisted');
          }
        },
      },
    });
    for await (const event of run.events) {
      if (event.type === 'final_text') finalText = event.content;
      if (event.type === 'error' || event.type === 'done') terminal = event;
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
    // Even during shutdown, commit the adapter's last proven outcome (for
    // example, cancellation after beforeSend but before invoking the CLI).
    if (signal.aborted && !disposition) return;
    if (disposition === 'target_busy' || (disposition === 'resume_wait' && record.accepted)) return 'defer';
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
      const current = await ledger.markUncertain(key, phase,
        record.accepted ? 'reconcile' : 'admission_unknown', record.revision);
      if (current.status !== 'uncertain') return 'defer';
    }
    log.warn('orca', 'request-incomplete', { phase, disposition: disposition ?? 'unconfirmed' });
  }
}
