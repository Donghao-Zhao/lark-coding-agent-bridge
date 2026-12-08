import type { LarkChannel } from '@larksuite/channel';
import type { OrcaWaitDisplay } from '../agent/orca/checkpoint';
import { log } from '../core/logger';
import { matchesWaitDisplay, orcaReaction, stageWaitingAllowed, type OrcaLedgerRecord, type OrcaLedgerSource, type OrcaMessageLedger,
  type OrcaReactionType } from './orca-ledger';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
type ReactionApi = LarkChannel['rawClient']['im']['v1']['messageReaction'];
type Discovery = { kind: 'own'; id: string } | { kind: 'absent' | 'unknown' };

// The list schema identifies app operators by app_id. user_id_type controls
// only user operators. A match on an early page cannot establish uniqueness.
async function discover(api: ReactionApi, messageId: string, appId: string, emojiType: OrcaReactionType,
  knownId?: string): Promise<Discovery> {
  const tokens = new Set<string>();
  const ids = new Set<string>();
  let token: string | undefined;
  let own: string | undefined;
  do {
    const result = await api.list({ path: { message_id: messageId },
      params: { reaction_type: emojiType, page_size: 50, ...(token ? { page_token: token } : {}) } });
    const page = result?.data;
    if (result?.code !== 0 || !Array.isArray(page?.items) || typeof page.has_more !== 'boolean') return { kind: 'unknown' };
    for (const item of page.items) {
      const id = item?.reaction_id, operator = item?.operator, emoji = item?.reaction_type?.emoji_type;
      if (!validId(id) || !validId(emoji) || !operator || !validId(operator.operator_id) ||
          !['app', 'user'].includes(operator.operator_type) || ids.has(id)) return { kind: 'unknown' };
      ids.add(id);
      if (emoji !== emojiType || operator.operator_type !== 'app' || operator.operator_id !== appId) {
        if (id === knownId) return { kind: 'unknown' };
        continue;
      }
      if (own) return { kind: 'unknown' };
      own = id;
    }
    if (!page.has_more) return own ? { kind: 'own', id: own } : { kind: 'absent' };
    token = page.page_token;
    if (!validId(token) || tokens.has(token)) return { kind: 'unknown' };
    tokens.add(token);
  } while (true);
}

// An HTTP 429 rejects this create. Timeouts, transport errors, missing or
// contradictory receipts leave an attempted POST with an unknown effect.
async function create(api: ReactionApi, messageId: string, appId: string, emojiType: OrcaReactionType) {
  try {
    const result = await api.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } } });
    const data = result?.data;
    if (result?.code === 0 && validId(data?.reaction_id) &&
        (data.operator === undefined || data.operator?.operator_type === 'app' && data.operator.operator_id === appId) &&
        (data.reaction_type === undefined || data.reaction_type?.emoji_type === emojiType)) {
      return { kind: 'created', id: data.reaction_id } as const;
    }
  } catch (err) {
    if ((err as { response?: { status?: number } } | null)?.response?.status === 429) return { kind: 'rejected' } as const;
  }
  return { kind: 'unknown' } as const;
}

/** The source app and original message bind every network call. The independent
 * per-key owner covers discovery and mutation, including a late create receipt. */
export class OrcaTyping {
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private scanning = false;
  private connected = true;
  private connectionEpoch = 0;
  private readonly active = new Set<string>();
  private readonly revisit = new Set<string>();
  private readonly waitSamples = new Map<string, OrcaWaitDisplay>();

  constructor(private readonly ledger: OrcaMessageLedger, private readonly channel: LarkChannel,
    private readonly appId: string, private readonly allowed: (source: OrcaLedgerSource, record: OrcaLedgerRecord) => boolean,
    private readonly dmFinalCard = () => false) {}

  /** One observation lifetime per adapter run, scoped to this connection. */
  watch(key: string) {
    const epoch = this.connectionEpoch;
    let sample: OrcaWaitDisplay | undefined;
    let closed = false;
    const clear = () => {
      if (sample && this.waitSamples.get(key) === sample) {
        this.waitSamples.delete(key);
        this.wake(key, true);
      }
      sample = undefined;
    };
    const close = () => { closed = true; clear(); };
    return { close, observe: (next: OrcaWaitDisplay) => {
      if (closed || this.stopped || !this.connected || epoch !== this.connectionEpoch) return;
      if (next.state === 'unavailable') {
        clear();
        return;
      }
      if (next.state !== 'running' && next.state !== 'waiting') {
        close();
        return;
      }
      if (!this.dmFinalCard()) return;
      sample = { ...next };
      this.waitSamples.set(key, sample);
      this.wake(key, true);
    } };
  }

  setConnected(up: boolean): void {
    if (up === this.connected) return;
    this.connected = up;
    if (up) return;
    this.connectionEpoch++;
    const observed = [...this.waitSamples.keys()];
    this.waitSamples.clear();
    for (const key of observed) this.wake(key, true);
  }

  private currentWait = (row: OrcaLedgerRecord) => {
    const sample = this.waitSamples.get(row.key);
    if (sample && row.status === 'send_accepted' && !row.stopRequestedBy && matchesWaitDisplay(row.accepted, sample)) return sample;
  };

  private runningFor(row: OrcaLedgerRecord) {
    const sample = this.currentWait(row);
    if (sample?.state === 'running') return sample;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const scan = async () => {
      if (this.scanning || this.stopped) return;
      this.scanning = true;
      try {
        for (const r of await this.ledger.listTypingWork(this.appId, this.allowed, this.dmFinalCard,
          r => !!this.runningFor(r), this.currentWait)) {
          this.wake(r.key);
        }
      } catch { log.warn('orca', 'typing-scan-failed'); }
      finally { this.scanning = false; }
    };
    void scan();
    this.timer = setInterval(() => { void scan(); }, 1000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    this.waitSamples.clear();
    this.revisit.clear();
    clearInterval(this.timer);
  }

  wake(key: string, afterActive = false): void {
    if (this.stopped) return;
    if (this.active.has(key)) {
      if (afterActive) this.revisit.add(key);
      return;
    }
    this.active.add(key);
    void this.process(key).catch(() => log.warn('orca', 'typing-storage-unavailable'))
      .finally(() => {
        this.active.delete(key);
        if (this.revisit.delete(key)) this.wake(key);
      });
  }

  process(key: string): Promise<void> {
    return this.ledger.withTypingOwner(key, async () => {
      let row = await this.ledger.get(key);
      if (this.stopped || !row || row.appId !== this.appId) return;
      if (row.dmDisplay) row = await this.processReaction(row, 'OneSecond');
      if (this.stopped) return;
      const waiting = row.dmDisplay?.oneSecond.cleanup === false;
      row = await this.processReaction(row, 'Typing');
      // A Typing receipt or discovery can authorize OneSecond cleanup here.
      // Finish it under this owner, including during one-shot reconciliation.
      if (!this.stopped && waiting && row.dmDisplay?.oneSecond.cleanup) await this.processReaction(row, 'OneSecond');
    });
  }

  private async processReaction(row: OrcaLedgerRecord, emoji: OrcaReactionType): Promise<OrcaLedgerRecord> {
    const { key, sourceMessageId, dmDisplay } = row;
    const revoked = (source: OrcaLedgerSource, latest = row) => !this.stopped &&
      (!!dmDisplay && !this.dmFinalCard() || !this.allowed(source, latest));
    const stageTyping = !!dmDisplay && emoji === 'Typing';
    const observation = stageTyping ? this.runningFor(row) : undefined;
    const allowed = (source: OrcaLedgerSource, latest = row) => {
      if (this.stopped || revoked(source, latest)) return false;
      if (stageTyping) return !!observation && this.waitSamples.get(key) === observation;
      // Once admitted, including after a handoff, stale pending is not authority.
      return !dmDisplay || stageWaitingAllowed(latest, this.currentWait(latest));
    };
    const pending = orcaReaction(row, emoji);
    if (pending?.phase === 'settled' || !pending && !observation) return row;
    if (!pending?.cleanup && revoked(row.source)) row = await this.ledger.stopTyping(key, revoked);
    if (stageTyping && pending && pending.phase !== 'pending' && !pending.cleanup && !observation) {
      row = await this.ledger.stopTyping(key, () => !this.runningFor(row), true);
    }
    const t = orcaReaction(row, emoji);
    if (t?.retryAt && t.retryAt > this.ledger.now() && !(t.phase === 'pending' && t.cleanup)) return row;
    const update = (expected: Parameters<OrcaMessageLedger['updateTyping']>[1], fields: Parameters<OrcaMessageLedger['updateTyping']>[2]) =>
      this.ledger.updateTyping(key, expected, fields, emoji);
    const api = this.channel.rawClient.im.v1.messageReaction;
    if (!t || t.phase === 'pending') {
      if (t?.cleanup) return update('pending', { phase: 'settled', evidence: 'never_created' });
      if (!allowed(row.source)) return row;
      row = await this.ledger.updateTyping(key, 'pending', { phase: 'add_unknown', evidence: 'create_started' }, emoji,
        observation && { observation, allowed });
      if (orcaReaction(row, emoji)?.phase !== 'add_unknown') return row;
      let request: ReturnType<typeof create> | undefined;
      const start = (source: OrcaLedgerSource, latest: OrcaLedgerRecord) => {
        if (latest.appId === this.appId && latest.sourceMessageId === sourceMessageId && allowed(source, latest)) {
          request = create(api, latest.sourceMessageId, latest.appId, emoji);
        }
      };
      if (observation) {
        await this.ledger.startStageTypingCreate(key, observation, start);
      } else if (dmDisplay && emoji === 'OneSecond') {
        await this.ledger.startStageOneSecondCreate(key, start, this.currentWait);
      } else if (!dmDisplay) start(row.source, row);
      if (!request) {
        // The owner knows REST was never invoked. Preserve any concurrent
        // cleanup request and require fresh observation for a future attempt.
        await this.ledger.stopTyping(key, revoked);
        return update('add_unknown', { phase: 'pending', evidence: 'create_not_sent' });
      }
      const outcome = await request;
      if (outcome.kind !== 'created') {
        return update('add_unknown', outcome.kind === 'rejected'
          ? { phase: 'pending', evidence: 'create_rejected', backoff: true }
          : { phase: 'add_unknown', evidence: 'discovery_unresolved', backoff: true });
      }
      row = await update('add_unknown', { phase: 'present', evidence: 'create_receipt', reactionId: outcome.id });
    } else if (t.phase === 'add_unknown' || t.phase === 'remove_unknown') {
      const found = await discover(api, sourceMessageId, this.appId, emoji, t.reactionId)
        .catch((): Discovery => ({ kind: 'unknown' }));
      if (found.kind === 'absent' && t.phase === 'remove_unknown') {
        return update(t.phase, { phase: 'settled', evidence: 'listed_absent' });
      }
      if (found.kind !== 'own' || t.reactionId && found.id !== t.reactionId) {
        return update(t.phase, { phase: t.phase, evidence: 'discovery_unresolved', backoff: true });
      }
      row = await update(t.phase, { phase: 'present', evidence: 'listed_own', reactionId: found.id });
    }
    const state = orcaReaction(row, emoji);
    return state?.phase === 'present' && state.cleanup ? this.remove(row, emoji, state.reactionId!) : row;
  }

  private async remove(r: OrcaLedgerRecord, emoji: OrcaReactionType, reactionId: string) {
    await this.ledger.updateTyping(r.key, 'present', { phase: 'remove_unknown', evidence: 'delete_started' }, emoji);
    let confirmed = false;
    try {
      const res = await this.channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: r.sourceMessageId, reaction_id: reactionId },
      });
      const data = res?.data;
      confirmed = res?.code === 0 && (data?.reaction_id === undefined || data.reaction_id === reactionId) &&
        (data?.operator === undefined || data.operator?.operator_type === 'app' && data.operator.operator_id === this.appId) &&
        (data?.reaction_type === undefined || data.reaction_type?.emoji_type === emoji);
    } catch { /* An exception carries no proof of deletion. */ }
    return this.ledger.updateTyping(r.key, 'remove_unknown', confirmed
      ? { phase: 'settled', evidence: 'delete_receipt' }
      : { phase: 'remove_unknown', evidence: 'discovery_unresolved', backoff: true }, emoji);
  }
}
