import type { LarkChannel } from '@larksuite/channel';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { OrcaAccepted, OrcaWaitDisplay } from '../agent/orca/checkpoint';
import { isRecord } from '../agent/orca/prepared';
import { canReadOrcaThought, followsOrcaProgress, safeOrcaToolName, type OrcaProgressDisplay, type OrcaProgressItem,
  type OrcaThoughtSample, type OrcaThoughtSnapshot }
  from '../agent/orca/thought-history';
import { log } from '../core/logger';
import { canAppendTerminalTrace, hasOrcaDmSource, hasOwnAnswerFailure, matchesWaitDisplay,
  type OrcaLedgerRecord, type OrcaMessageLedger } from './orca-ledger';
import { failedLiveFrame, renderLiveCard, terminalLiveFrame, type LiveCardFrame, type LiveCardIntent, type LiveCardUpdate } from './orca-live-card-frames';
import { cardTrace, orcaCardToken, renderOrcaExecutionCard, type OrcaCardGesture, type OrcaCardTrace, type OrcaCardView } from './orca-execution-card';

export interface OrcaCardTransport {
  create(content: string): Promise<string>;
  mount(sourceMessageId: string, cardId: string, uuid: string, inThread: boolean): Promise<string>;
  update(cardId: string, content: string, sequence: number, uuid: string): Promise<void>;
  /** Requires evidence for replay of an identical source reply UUID. */
  retryMount?: true;
  /** Requires evidence that an older sequence cannot overwrite a newer one. */
  orderedUpdates?: true;
  /** CardKit documents that the same UUID can apply a batch only once. */
  replayView?: true;
}

type ViewResult = 'confirmed' | 'interaction_busy' | 'refused' | 'unknown';
class CardUpdateFailure extends Error {
  constructor(readonly outcome: Exclude<ViewResult, 'confirmed'>) { super('orca-card-unconfirmed'); }
}
const cardRejections = new Set([10002, 200220, 200740, 200750, 200770, 200860, 300301, 300302, 300303, 300305, 300307, 300311, 300317]);
const interactionGraceMs = 400;
function cardUpdateFailure(code: unknown) {
  return new CardUpdateFailure(code === 200810 ? 'interaction_busy' : typeof code === 'number' && cardRejections.has(code) ? 'refused' : 'unknown');
}

export function orcaCardTransport(channel: LarkChannel): OrcaCardTransport {
  const client = channel.rawClient;
  const confirmedId = (code: number | undefined, id: unknown) => {
    if (code !== 0 || typeof id !== 'string' || !id.trim()) throw new Error('orca-card-unconfirmed');
    return id;
  };
  return {
    orderedUpdates: true, // Feishu rejected a lower sequence with a fresh UUID (300317).
    replayView: true,
    async create(content) {
      const result = await client.cardkit.v1.card.create({ data: { type: 'card_json', data: content } });
      return confirmedId(result.code, result.data?.card_id);
    },
    async mount(sourceMessageId, cardId, uuid, inThread) {
      const result = await client.im.v1.message.reply({ path: { message_id: sourceMessageId }, data: {
        msg_type: 'interactive', content: JSON.stringify({ type: 'card', data: { card_id: cardId } }), uuid,
        ...(inThread && { reply_in_thread: true }),
      } });
      const replyId = confirmedId(result.code, result.data?.message_id);
      if (replyId === sourceMessageId || result.data?.msg_type && result.data.msg_type !== 'interactive') {
        throw new Error('orca-card-unconfirmed');
      }
      return replyId;
    },
    async update(cardId, content, sequence, uuid) {
      const result = await client.cardkit.v1.card.update({ path: { card_id: cardId }, data: {
        card: { type: 'card_json', data: content }, sequence, uuid,
      } }).catch((error: unknown) => {
        const response = isRecord(error) && isRecord(error.response) ? error.response : undefined;
        throw cardUpdateFailure(isRecord(response?.data) ? response.data.code : undefined);
      });
      if (result.code !== 0) throw cardUpdateFailure(result.code);
    },
  };
}

type StartedProgress = { epoch: number; sequence: number; inFlight: boolean };
type ThoughtReader = {
  enabled(): boolean;
  read(accepted: OrcaAccepted, signal: AbortSignal, deadline: number, previous?: OrcaThoughtSnapshot,
    rich?: boolean, reconcile?: boolean): Promise<OrcaThoughtSample>;
};
type ThoughtObservation = {
  accepted: OrcaAccepted;
  controller: AbortController;
  deadline: number;
  expiry: NodeJS.Timeout;
  previous?: OrcaThoughtSnapshot;
  visible?: OrcaProgressItem[];
  retainCompleted?: true;
  rich: boolean;
  reconciliation?: AbortController;
  reconciling?: true;
  finalTrusted?: true;
};

type Job = {
  dirty: boolean;
  running?: Promise<void>;
  sample?: OrcaWaitDisplay;
  answerReady?: true;
  progress?: StartedProgress;
  thought?: ThoughtObservation;
};

function selectFrame(r: OrcaLedgerRecord, { sample, answerReady }: Job): LiveCardFrame {
  if (r.stopRequestedBy) return 'stopped';
  if (r.verifiedAnswer) {
    if (!answerReady) return 'verifying';
    return r.dmLiveCard?.splitAnswer ? 'completed' : 'answer';
  }
  if (r.status === 'failed_terminal') {
    if (r.answerVerificationFailure === 'reply_frame') return 'unverified_frame';
    return r.answerVerificationFailure === 'history_boundary' ? 'unverified_history' : 'failed';
  }
  if (!r.accepted) return r.status === 'uncertain' ? 'unavailable' : 'received';
  if (sample && matchesWaitDisplay(r.accepted, sample)) {
    if (sample.state === 'human_wait') return 'human_wait';
    if (r.status === 'send_accepted') {
      if (sample.state === 'waiting' && sample.stage) return sample.stage;
      if (sample.state === 'running') return 'running';
      if (sample.state === 'terminal') return 'verifying';
      if (sample.state === 'unavailable') return 'accepted_unavailable';
    }
  }
  return r.status === 'send_accepted' ? 'accepted' : 'accepted_unavailable';
}

type CallResult<T> = { confirmed: true; value: T } | { confirmed: false };
function invoke<T>(call: () => Promise<T>): { pending: Promise<CallResult<T>> } {
  try {
    return { pending: call().then(value => ({ confirmed: true, value }), () => ({ confirmed: false })) };
  } catch {
    return { pending: Promise.resolve({ confirmed: false }) };
  }
}

/** Only the receiver that inserted the row owns this delivery loop. A
 * duplicate event or a new process cannot claim an existing card intent. */
export class OrcaLiveCards {
  private readonly jobs = new Map<string, Job>();
  private connected = true;
  private stopped = false;
  private connectionEpoch = 0;

  constructor(private readonly ledger: OrcaMessageLedger, private readonly transport: OrcaCardTransport,
    private readonly allowed: (record: OrcaLedgerRecord) => boolean,
    private readonly thoughts?: ThoughtReader,
    private readonly executionEligible?: (record: OrcaLedgerRecord) => boolean) {}

  schedule(key: string) {
    if (this.stopped || this.jobs.has(key)) return;
    this.jobs.set(key, { dirty: true });
    this.wake(key);
  }

  setConnected(connected: boolean) {
    this.connected = connected;
    if (!connected) this.connectionEpoch++;
    for (const [key, job] of this.jobs) {
      if (!connected) {
        job.sample = undefined;
        this.endThought(key, false);
      }
      else this.wake(key);
    }
  }

  stop() {
    this.stopped = true;
    for (const key of this.jobs.keys()) this.endThought(key, false);
    this.jobs.clear();
  }

  watch(key: string) {
    const current = this.jobs.get(key);
    if (!current) return;
    current.sample = undefined;
    const epoch = this.connectionEpoch;
    return (sample: OrcaWaitDisplay) => {
      const job = this.jobs.get(key);
      if (!job || !this.connected || epoch !== this.connectionEpoch) return;
      job.sample = sample;
      if (sample.state === 'terminal') this.reconcileThought(key, job);
      this.wake(key);
    };
  }

  answerReady(key: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    job.answerReady = true;
    this.wake(key);
  }

  /** Called exclusively from the fresh send checkpoint, after admission is durable. */
  observeThought(r: OrcaLedgerRecord, deadline?: number) {
    const job = this.jobs.get(r.key);
    if (!job || job.thought || !r.accepted || !canReadOrcaThought(r.accepted) || !this.mayObserve(r)) return;
    if (deadline === undefined || !Number.isFinite(deadline)) return;
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) return;
    // The business adapter can still be finalizing the Home lease when this deadline expires.
    const expiry = setTimeout(() => this.expireThought(r.key, job), ms).unref();
    const observation: ThoughtObservation = { accepted: r.accepted, controller: new AbortController(), deadline, expiry,
      rich: this.executionEligible?.(r) === true };
    job.thought = observation;
    void this.pollThought(r.key, job, observation).catch(() => {
      this.endThought(r.key, false);
      this.wake(r.key);
    });
  }

  endThought(key: string, keep: boolean) {
    const observation = this.jobs.get(key)?.thought;
    if (!observation) return;
    clearTimeout(observation.expiry);
    observation.controller.abort();
    if (!keep) {
      observation.reconciliation?.abort();
      observation.visible = undefined;
      observation.retainCompleted = undefined;
      observation.finalTrusted = undefined;
    }
  }

  private consistent(old: OrcaThoughtSnapshot | undefined, next: OrcaThoughtSnapshot) {
    return !old || old.turnId === next.turnId && old.openerId === next.openerId && next.head >= old.head &&
      (old.provider === undefined || old.provider === next.provider) && (!old.ended || next.ended) &&
      old.items.every(earlier => followsOrcaProgress(earlier, next.items.find(item => item.itemId === earlier.itemId)));
  }

  private reconcileThought(key: string, job: Job) {
    const observation = job.thought;
    this.endThought(key, true);
    if (!observation?.rich || observation.reconciliation || observation.finalTrusted || !this.thoughts) return;
    const controller = observation.reconciliation = new AbortController();
    const deadline = Math.min(observation.deadline, performance.now() + 1_500);
    observation.reconciling = true;
    const reconcile = async () => {
      const current = async () => {
        const r = await this.ledger.get(key);
        return r && this.jobs.get(key) === job && !controller.signal.aborted && this.canPublish(r) &&
          !r.stopRequestedBy && this.executionEligible?.(r) && isDeepStrictEqual(r.accepted, observation.accepted);
      };
      if (performance.now() >= deadline || !await current()) return;
      const next = await Promise.race([
        this.thoughts!.read(observation.accepted, controller.signal, deadline - 40, observation.previous, true, true),
        delay(Math.max(1, Math.ceil(deadline - performance.now())), { kind: 'generic' } as const, { signal: controller.signal, ref: false }),
      ]);
      if (!await current()) return;
      if (next.kind === 'fenced' || next.kind === 'own' && !this.consistent(observation.previous, next)) {
        this.endThought(key, false);
      } else if (next.kind === 'own' && next.ended) {
        observation.previous = next;
        observation.finalTrusted = true;
        observation.retainCompleted = true;
      } else return;
    };
    void reconcile().catch(() => {}).finally(() => {
      controller.abort();
      observation.reconciling = undefined;
      this.wake(key);
    });
  }

  private expireThought(key: string, job: Job) {
    if (this.jobs.get(key) !== job || job.thought?.controller.signal.aborted) return;
    if (job.sample?.state === 'running') job.sample = { ...job.sample, state: 'unavailable' };
    this.endThought(key, false);
    this.wake(key);
  }

  private mayObserve(r: OrcaLedgerRecord) {
    return this.thoughts?.enabled() && this.canPublish(r) && r.status === 'send_accepted' && !r.stopRequestedBy;
  }

  private async pollThought(key: string, job: Job, observation: ThoughtObservation) {
    const { signal } = observation.controller;
    const read = () => this.thoughts!.read(observation.accepted, signal, observation.deadline,
      observation.retainCompleted ? observation.previous : undefined, observation.rich);
    const current = async () => {
      const r = await this.ledger.get(key);
      return r && this.mayObserve(r) && (!observation.rich || this.executionEligible?.(r)) &&
        isDeepStrictEqual(r.accepted, observation.accepted);
    };
    while (!signal.aborted) {
      if (!await current()) break;
      if (signal.aborted) return;
      if (performance.now() >= observation.deadline) return this.expireThought(key, job);
      const sample = await read().catch(() => ({ kind: 'generic' } as const));
      if (signal.aborted) return;
      if (!await current()) break;
      if (signal.aborted) return;
      if (performance.now() >= observation.deadline) return this.expireThought(key, job);
      if (sample.kind === 'fenced') break;
      if (sample.kind === 'own') {
        const old = observation.previous;
        if (!this.consistent(old, sample)) break;
        observation.previous = old && old.head === sample.head && old.ended === sample.ended && isDeepStrictEqual(old.items, sample.items)
          ? old : sample;
        observation.visible = sample.items;
        observation.retainCompleted = sample.items.some(item => item.state !== 'running') ? true : undefined;
        this.wake(key);
        if (sample.ended) return;
      } else {
        // Suspend live display on any unreadable sample. Only a transport or
        // pagination gap with no contradictory evidence can keep a completion.
        if (sample.kind !== 'transient') observation.retainCompleted = undefined;
        if (observation.visible) {
          observation.visible = undefined;
          this.wake(key);
        }
      }
      await delay(1_000, undefined, { signal, ref: false }).catch(() => {});
    }
    if (signal.aborted) return;
    this.endThought(key, false);
    this.wake(key);
  }

  wake(key: string) {
    const job = this.jobs.get(key);
    if (!job) return;
    job.dirty = true;
    if (job.running || !this.connected || this.stopped) return;
    job.running = this.drain(key, job).catch(() => {
      this.endThought(key, false);
      this.jobs.delete(key);
      log.warn('orca', 'live-card-ledger-unconfirmed');
    }).finally(() => {
      job.running = undefined;
      if (job.dirty) this.wake(key);
    });
  }

  private async drain(key: string, job: Job) {
    while (job.dirty && this.connected && !this.stopped) {
      job.dirty = false;
      if (await this.step(key, job) === 'done') {
        const observation = job.thought;
        if (observation?.reconciling) return;
        if (observation?.finalTrusted && observation.previous) {
          const r = await this.ledger.get(key);
          if (r && canAppendTerminalTrace(r)) {
            const trace = cardTrace(observation.previous, true, true, r.dispatchToken);
            await this.showView(r, { page: 0 }, current => isDeepStrictEqual(current.accepted, observation.accepted), trace);
          }
        }
        this.endThought(key, false);
        this.jobs.delete(key);
        return;
      }
    }
  }

  private canPublish(r: OrcaLedgerRecord) {
    return this.connected && !this.stopped && !!r.dmLiveCard && hasOrcaDmSource(r.source) && this.allowed(r);
  }

  queueViewAfterCallback(record: OrcaLedgerRecord, current: (record: OrcaLedgerRecord) => boolean,
    gesture: OrcaCardGesture & { eventId: string }) {
    const epoch = this.connectionEpoch;
    // The SDK has no ACK-completion hook. Let it send the empty response
    // first, then keep CardKit as the sole sequence-ordered writer.
    log.localInfo('orca', 'card-callback-outcome', { kind: 'view', outcome: 'queued_after_callback' });
    return delay(interactionGraceMs, undefined, { ref: false }).then(() => {
      if (epoch !== this.connectionEpoch || !this.connected || this.stopped) {
        log.localInfo('orca', 'card-callback-outcome', { kind: 'view', outcome: 'connection_changed' });
        return;
      }
      return this.showView(record, gesture.view, current, undefined, gesture);
    }).catch(() => log.localInfo('orca', 'card-callback-outcome', { kind: 'view', outcome: 'handling_error' }));
  }

  private async showView(record: OrcaLedgerRecord, view: OrcaCardView, current: (record: OrcaLedgerRecord) => boolean,
    completedTrace?: OrcaCardTrace, gesture?: OrcaCardGesture & { eventId: string }, afterInteraction?: true): Promise<boolean> {
    const epoch = this.connectionEpoch;
    const eligible = (r: OrcaLedgerRecord) => epoch === this.connectionEpoch && this.canPublish(r) &&
      this.executionEligible?.(r) === true && current(r) && !r.stopRequestedBy;
    const render = (r: OrcaLedgerRecord, sequence: number) => {
      const live = r.dmLiveCard;
      const update = live?.update;
      if (!live?.cardId || update && (!update.applied || !update.execution) || !live.initial) return;
      return renderOrcaExecutionCard(update?.frame ?? live.initial.frame, r.verifiedAnswer?.text, completedTrace ?? live.completedTrace ?? update?.trace,
        orcaCardToken(r.dispatchToken, r.appId, r.sourceMessageId), view, sequence, r.dispatchToken);
    };
    const reserved = await this.ledger.reserveLiveCardView(record.key, eligible, completedTrace,
      gesture && { ...gesture, render, afterInteraction });
    if (!reserved) {
      if (gesture) log.localInfo('orca', 'card-callback-outcome', { kind: 'view', outcome: 'unreserved' });
      return false;
    }
    const { viewSequence: sequence, viewWrite } = reserved.dmLiveCard!;
    const started = await this.ledger.startLiveCardCall<ViewResult>(record.key, r => {
      if (!eligible(r) || sequence === undefined || r.dmLiveCard?.viewSequence !== sequence ||
          (r.dmLiveCard.update?.sequence ?? 0) >= sequence || !isDeepStrictEqual(r.dmLiveCard.viewWrite, viewWrite)) return;
      const content = render(r, sequence);
      if (!content || viewWrite && createHash('sha256').update(content).digest('hex') !== viewWrite.payloadSha256) return;
      const update = async (): Promise<ViewResult> => {
        try {
          await this.transport.update(r.dmLiveCard!.cardId!, content, sequence, viewWrite?.uuid ?? randomUUID());
          return 'confirmed';
        } catch (error) { return error instanceof CardUpdateFailure ? error.outcome : 'unknown'; }
      };
      return { pending: update() };
    });
    const outcome = started ? await started.pending : 'refused';
    if (!viewWrite) return outcome === 'confirmed';
    await this.ledger.recordLiveCardViewOutcome(record.key, viewWrite, outcome === 'unknown' && !this.transport.replayView ? 'refused' : outcome);
    log.localInfo('orca', 'card-callback-outcome', { kind: 'view', outcome });
    if (outcome === 'interaction_busy' && gesture && !viewWrite.retried) {
      // 200810 explicitly rejects a write while the original callback is open.
      // Give Feishu time to finish the interaction before the ordered retry.
      void delay(interactionGraceMs, undefined, { ref: false }).then(() => {
        if (epoch === this.connectionEpoch) return this.showView(record, view, current, undefined, gesture, true);
      }).catch(() => log.warn('orca', 'live-card-view-retry-unconfirmed'));
    }
    return outcome === 'confirmed';
  }

  private async step(key: string, job: Job): Promise<'done' | void> {
    const epoch = this.connectionEpoch;
    const select = (r: OrcaLedgerRecord): LiveCardIntent | undefined => {
      if (epoch !== this.connectionEpoch || !this.canPublish(r)) return;
      const execution = this.executionEligible?.(r) === true ? { execution: true as const } : {};
      if (!r.dmLiveCard?.replyId) {
        if (r.stopRequestedBy) return;
        // Create can finish after a reconnect. The frozen entity must be
        // safe to mount even when the current wait sample has expired.
        return { frame: !r.dmLiveCard?.splitAnswer && r.verifiedAnswer && job.answerReady ? 'answer' : 'received', ...execution };
      }
      const frame = selectFrame(r, job);
      if (job.progress?.epoch === epoch && job.progress.inFlight && !terminalLiveFrame(frame)) return;
      const observation = job.thought;
      const completed = frame === 'answer' || frame === 'completed';
      const canDisplay = observation && this.thoughts?.enabled() && isDeepStrictEqual(r.accepted, observation.accepted);
      if (execution.execution) {
        const ownAnswerFailure = failedLiveFrame(frame) && hasOwnAnswerFailure(r);
        const snapshot = canDisplay && observation.rich && (frame === 'running' && observation.visible ||
          (completed || frame === 'verifying' || ownAnswerFailure) && (observation.retainCompleted || observation.finalTrusted))
          ? observation.previous : undefined;
        const showFailedTrace = ownAnswerFailure && snapshot?.items.some(item => item.state !== 'running');
        const previousTrace = r.dmLiveCard?.update?.trace;
        const retainTrace = r.dmLiveCard?.splitAnswer && (completed || frame === 'stopped') && previousTrace;
        const trace = !snapshot && retainTrace
          ? { ...previousTrace, rows: previousTrace.rows.filter(item => item.state !== 'running') }
          : cardTrace(snapshot, frame !== 'running', frame !== 'running' && observation?.finalTrusted === true, r.dispatchToken);
        return { frame, ...execution, ...(r.accepted?.chat && (completed || ['running', 'verifying'].includes(frame) ||
          showFailedTrace || retainTrace) && { trace }) };
      }
      const items = !canDisplay ? undefined : frame === 'running' ? observation.visible :
        (frame === 'verifying' || completed) && observation.retainCompleted
          ? observation.previous?.items.filter(item => item.state !== 'running') : undefined;
      if (!items?.length) return { frame };
      const timing = ({ durationMs }: OrcaProgressItem) => durationMs === undefined ? {} : { durationMs };
      if (items.some(item => 'tool' in item)) return { frame, progress: items.flatMap<OrcaProgressDisplay>(item =>
        'tool' in item ? safeOrcaToolName(item.tool) ? [{ tool: item.tool, state: item.state, ...timing(item) }] : [] :
          [{ state: item.state, ...timing(item) }]) };
      return { frame, thoughts: items.flatMap(item => 'tool' in item ? [] : [{ state: item.state, ...timing(item) }]) };
    };
    // The current connection can fence an unconfirmed write from a previous
    // connection, including an identical frame whose receipt is still unknown.
    const replace = job.progress?.epoch !== epoch ? job.progress?.sequence : undefined;
    const r = await this.ledger.prepareLiveCard(key, select, replace);
    const { initial, cardId, replyId, update } = r.dmLiveCard!;
    if (!this.connected || epoch !== this.connectionEpoch || this.stopped) return;
    if (!this.canPublish(r) || r.stopRequestedBy && !replyId) return 'done';
    if (!initial) return;

    // Use the latest frame up to the first create invocation. After it
    // starts, its payload remains frozen and the visible reply reuses its ID.
    if (!cardId) {
      const started = await this.ledger.startLiveCardCall(key, latest => {
        const intent = select(latest);
        if (intent?.frame !== initial.frame || latest.dmLiveCard?.initial?.uuid !== initial.uuid || latest.dmLiveCard.cardId) return;
        const content = intent.execution ? renderOrcaExecutionCard(initial.frame, latest.verifiedAnswer?.text, undefined,
          orcaCardToken(latest.dispatchToken, latest.appId, latest.sourceMessageId)) : initial.content;
        if (content) return invoke(() => this.transport.create(content));
      });
      if (!started) { job.dirty = true; return; }
      const result = await started.pending;
      if (!result.confirmed) {
        log.warn('orca', 'live-card-create-unconfirmed');
        return 'done';
      }
      await this.ledger.recordLiveCardReceipt(key, { kind: 'created', uuid: initial.uuid, cardId: result.value });
      job.dirty = true;
      return;
    }
    if (!replyId) {
      if (r.dmLiveCard?.splitAnswer &&
          !await this.ledger.reserveSplitCardMount(key, cardId, initial.uuid, current => this.canPublish(current))) return 'done';
      const mount = () => this.ledger.startLiveCardCall(key, latest =>
        this.canPublish(latest) && !latest.stopRequestedBy && latest.dmLiveCard?.initial?.uuid === initial.uuid &&
        latest.dmLiveCard.cardId === cardId && !latest.dmLiveCard.replyId
          ? invoke(() => this.transport.mount(latest.source.replyToMessageId, cardId, initial.uuid, !!latest.source.threadId))
          : undefined);
      const started = await mount();
      if (!started) return;
      let result = await started.pending;
      if (!result.confirmed && !r.dmLiveCard?.splitAnswer && this.transport.retryMount) {
        // Same source, frozen card ID and UUID. Recheck authority before replay.
        const retry = await mount();
        if (retry) result = await retry.pending;
      }
      if (!result.confirmed) {
        log.warn('orca', 'live-card-mount-unconfirmed');
        return 'done';
      }
      await this.ledger.recordLiveCardReceipt(key, { kind: 'mounted', uuid: initial.uuid, replyId: result.value });
      if (terminalLiveFrame(initial.frame)) return 'done';
      job.dirty = true;
      return;
    }

    if (!update || update.applied) {
      const shown = update?.frame ?? initial.frame;
      if (terminalLiveFrame(shown)) return 'done';
      return;
    }
    if (job.progress?.sequence === update.sequence) return;
    const started = await this.ledger.startLiveCardCall(key, latest => {
      const intent = select(latest);
      if (latest.dmLiveCard?.update?.uuid !== update.uuid || latest.dmLiveCard.update.applied ||
          intent?.frame !== update.frame || !isDeepStrictEqual(intent.thoughts, update.thoughts) ||
          !isDeepStrictEqual(intent.progress, update.progress) || !isDeepStrictEqual(intent.trace, update.trace) ||
          intent.execution !== update.execution) return;
      const progress = update.progress ?? update.thoughts;
      const token = orcaCardToken(latest.dispatchToken, latest.appId, latest.sourceMessageId);
      const content = update.execution ? renderOrcaExecutionCard(update.frame, latest.verifiedAnswer?.text, update.trace, token,
        undefined, update.sequence, latest.dispatchToken) ?? renderOrcaExecutionCard(update.frame, latest.verifiedAnswer?.text, undefined, token,
        undefined, update.sequence, latest.dispatchToken) :
        progress ? renderLiveCard(update.frame, latest.verifiedAnswer?.text, progress) : update.content;
      if (content) return invoke(() => this.transport.update(cardId, content, update.sequence, update.uuid));
    });
    if (!started) { job.dirty = true; return; }
    const final = terminalLiveFrame(update.frame);
    if (!final && this.transport.orderedUpdates) {
      // Coalesce within one connection. A terminal frame or a new
      // connection can supersede this sequence without awaiting its HTTP.
      const progress = { epoch, sequence: update.sequence, inFlight: true };
      job.progress = progress;
      void this.finishUpdate(key, update, started.pending).catch(() => {
        log.warn('orca', 'live-card-ledger-unconfirmed');
      }).finally(() => {
        progress.inFlight = false;
        if (job.progress === progress) this.wake(key);
      });
      return;
    }
    if (!await this.finishUpdate(key, update, started.pending) || final) return 'done';
    job.dirty = true;
  }

  private async finishUpdate(key: string, update: LiveCardUpdate, pending: Promise<CallResult<void>>): Promise<boolean> {
    const result = await pending;
    if (!result.confirmed) {
      log.warn('orca', 'live-card-update-unconfirmed');
      return false;
    }
    await this.ledger.recordLiveCardReceipt(key, { kind: 'updated', uuid: update.uuid, sequence: update.sequence });
    return true;
  }
}
