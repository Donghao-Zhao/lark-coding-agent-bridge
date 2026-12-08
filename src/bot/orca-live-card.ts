import type { LarkChannel } from '@larksuite/channel';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { OrcaAccepted, OrcaWaitDisplay } from '../agent/orca/checkpoint';
import { canReadOrcaThought, followsOrcaProgress, type OrcaProgressItem, type OrcaThoughtSample, type OrcaThoughtSnapshot }
  from '../agent/orca/thought-history';
import { log } from '../core/logger';
import { hasOrcaDmSource, matchesWaitDisplay, type OrcaLedgerRecord, type OrcaMessageLedger } from './orca-ledger';
import { renderLiveCard, terminalLiveFrame, type LiveCardFrame, type LiveCardIntent, type LiveCardUpdate } from './orca-live-card-frames';

export interface OrcaCardTransport {
  create(content: string): Promise<string>;
  mount(sourceMessageId: string, cardId: string, uuid: string, inThread: boolean): Promise<string>;
  update(cardId: string, content: string, sequence: number, uuid: string): Promise<void>;
  /** Requires evidence for replay of an identical source reply UUID. */
  retryMount?: true;
  /** Requires evidence that an older sequence cannot overwrite a newer one. */
  orderedUpdates?: true;
}

export function orcaCardTransport(channel: LarkChannel): OrcaCardTransport {
  const client = channel.rawClient;
  const confirmedId = (code: number | undefined, id: unknown) => {
    if (code !== 0 || typeof id !== 'string' || !id.trim()) throw new Error('orca-card-unconfirmed');
    return id;
  };
  return {
    orderedUpdates: true, // Feishu rejected a lower sequence with a fresh UUID (300317).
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
      } });
      if (result.code !== 0) throw new Error('orca-card-unconfirmed');
    },
  };
}

type StartedProgress = { epoch: number; sequence: number; inFlight: boolean };
type ThoughtReader = {
  enabled(): boolean;
  read(accepted: OrcaAccepted, signal: AbortSignal, deadline: number, previous?: OrcaThoughtSnapshot): Promise<OrcaThoughtSample>;
};
type ThoughtObservation = {
  accepted: OrcaAccepted;
  controller: AbortController;
  deadline: number;
  expiry: NodeJS.Timeout;
  previous?: OrcaThoughtSnapshot;
  visible?: OrcaProgressItem[];
  retainCompleted?: true;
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
  if (r.verifiedAnswer) return answerReady ? 'answer' : 'verifying';
  if (r.status === 'failed_terminal') return 'failed';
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
    private readonly thoughts?: ThoughtReader) {}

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
      if (sample.state === 'terminal') this.endThought(key, true);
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
    const observation: ThoughtObservation = { accepted: r.accepted, controller: new AbortController(), deadline, expiry };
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
      observation.visible = undefined;
      observation.retainCompleted = undefined;
    }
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
      observation.retainCompleted ? observation.previous : undefined);
    const current = async () => {
      const r = await this.ledger.get(key);
      return r && this.mayObserve(r) && isDeepStrictEqual(r.accepted, observation.accepted);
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
        if (old && (old.turnId !== sample.turnId || old.openerId !== sample.openerId || sample.head < old.head ||
            old.provider !== undefined && old.provider !== sample.provider)) break;
        const missingOrConflicting = old?.items.some(earlier => !followsOrcaProgress(earlier,
          sample.items.find(item => item.itemId === earlier.itemId)));
        if (missingOrConflicting) break;
        observation.previous = sample;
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
        this.endThought(key, false);
        this.jobs.delete(key);
        return;
      }
    }
  }

  private canPublish(r: OrcaLedgerRecord) {
    return this.connected && !this.stopped && !!r.dmLiveCard && hasOrcaDmSource(r.source) && this.allowed(r);
  }

  private async step(key: string, job: Job): Promise<'done' | void> {
    const epoch = this.connectionEpoch;
    const select = (r: OrcaLedgerRecord): LiveCardIntent | undefined => {
      if (epoch !== this.connectionEpoch || !this.canPublish(r)) return;
      if (!r.dmLiveCard?.replyId) {
        if (r.stopRequestedBy) return;
        // Create can finish after a reconnect. The frozen entity must be
        // safe to mount even when the current wait sample has expired.
        return { frame: r.verifiedAnswer && job.answerReady ? 'answer' : 'received' };
      }
      const frame = selectFrame(r, job);
      if (job.progress?.epoch === epoch && job.progress.inFlight && !terminalLiveFrame(frame)) return;
      const observation = job.thought;
      const canDisplay = observation && this.thoughts?.enabled() && isDeepStrictEqual(r.accepted, observation.accepted);
      const items = !canDisplay ? undefined : frame === 'running' ? observation.visible :
        (frame === 'verifying' || frame === 'answer') && observation.retainCompleted
          ? observation.previous?.items.filter(item => item.state !== 'running') : undefined;
      if (!items?.length) return { frame };
      const timing = ({ durationMs }: OrcaProgressItem) => durationMs === undefined ? {} : { durationMs };
      if (items.some(item => 'tool' in item)) return { frame, progress: items.map(item =>
        'tool' in item ? { tool: item.tool, state: item.state, ...timing(item) } : { state: item.state, ...timing(item) }) };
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
      const started = await this.ledger.startLiveCardCall(key, latest =>
        select(latest)?.frame === initial.frame && latest.dmLiveCard?.initial?.uuid === initial.uuid &&
        !latest.dmLiveCard.cardId ? invoke(() => this.transport.create(initial.content)) : undefined);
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
      const mount = () => this.ledger.startLiveCardCall(key, latest =>
        this.canPublish(latest) && !latest.stopRequestedBy && latest.dmLiveCard?.initial?.uuid === initial.uuid &&
        latest.dmLiveCard.cardId === cardId && !latest.dmLiveCard.replyId
          ? invoke(() => this.transport.mount(latest.source.replyToMessageId, cardId, initial.uuid, !!latest.source.threadId))
          : undefined);
      const started = await mount();
      if (!started) return;
      let result = await started.pending;
      if (!result.confirmed && this.transport.retryMount) {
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
          !isDeepStrictEqual(intent.progress, update.progress)) return;
      const progress = update.progress ?? update.thoughts;
      const content = progress ? renderLiveCard(update.frame, latest.verifiedAnswer?.text, progress)! : update.content;
      return invoke(() => this.transport.update(cardId, content, update.sequence, update.uuid));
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
