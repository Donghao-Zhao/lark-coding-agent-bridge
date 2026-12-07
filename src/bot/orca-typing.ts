import type { LarkChannel } from '@larksuite/channel';
import { log } from '../core/logger';
import type { OrcaLedgerRecord, OrcaLedgerSource, OrcaMessageLedger } from './orca-ledger';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
type ReactionApi = LarkChannel['rawClient']['im']['v1']['messageReaction'];
type Discovery = { kind: 'own'; id: string } | { kind: 'absent' | 'unknown' };

// The list schema identifies app operators by app_id. user_id_type controls
// only user operators. A match on an early page cannot establish uniqueness.
async function discover(api: ReactionApi, messageId: string, appId: string, knownId?: string): Promise<Discovery> {
  const tokens = new Set<string>();
  const ids = new Set<string>();
  let token: string | undefined;
  let own: string | undefined;
  do {
    const result = await api.list({ path: { message_id: messageId },
      params: { reaction_type: 'Typing', page_size: 50, ...(token ? { page_token: token } : {}) } });
    const page = result?.data;
    if (result?.code !== 0 || !Array.isArray(page?.items) || typeof page.has_more !== 'boolean') return { kind: 'unknown' };
    for (const item of page.items) {
      const id = item?.reaction_id, operator = item?.operator, emoji = item?.reaction_type?.emoji_type;
      if (!validId(id) || !validId(emoji) || !operator || !validId(operator.operator_id) ||
          !['app', 'user'].includes(operator.operator_type) || ids.has(id)) return { kind: 'unknown' };
      ids.add(id);
      if (emoji !== 'Typing' || operator.operator_type !== 'app' || operator.operator_id !== appId) {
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
async function create(api: ReactionApi, messageId: string, appId: string) {
  try {
    const result = await api.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: 'Typing' } } });
    const data = result?.data;
    if (result?.code === 0 && validId(data?.reaction_id) &&
        (data.operator === undefined || data.operator?.operator_type === 'app' && data.operator.operator_id === appId) &&
        (data.reaction_type === undefined || data.reaction_type?.emoji_type === 'Typing')) {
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
  private readonly active = new Set<string>();

  constructor(private readonly ledger: OrcaMessageLedger, private readonly channel: LarkChannel,
    private readonly appId: string, private readonly allowed: (source: OrcaLedgerSource) => boolean) {}

  start(): void {
    if (this.timer || this.stopped) return;
    const scan = async () => {
      if (this.scanning || this.stopped) return;
      this.scanning = true;
      try {
        for (const r of await this.ledger.listTypingWork(this.appId, this.allowed)) this.wake(r.key);
      } catch { log.warn('orca', 'typing-scan-failed'); }
      finally { this.scanning = false; }
    };
    void scan();
    this.timer = setInterval(() => { void scan(); }, 1000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  wake(key: string): void {
    if (this.stopped || this.active.has(key)) return;
    this.active.add(key);
    void this.process(key).catch(() => log.warn('orca', 'typing-storage-unavailable'))
      .finally(() => this.active.delete(key));
  }

  private readonly revoked = (source: OrcaLedgerSource) => !this.stopped && !this.allowed(source);

  process(key: string): Promise<void> {
    return this.ledger.withTypingOwner(key, async () => {
      let row = await this.ledger.get(key);
      if (this.stopped || !row?.typing || row.appId !== this.appId || row.typing.phase === 'settled') return;
      if (!row.typing.cleanup && this.revoked(row.source)) row = await this.ledger.stopTyping(key, this.revoked);
      const t = row.typing!;
      if (t.retryAt && t.retryAt > this.ledger.now() && !(t.phase === 'pending' && t.cleanup)) return;
      const id = row.sourceMessageId;
      if (t.phase === 'pending') {
        if (t.cleanup) {
          await this.ledger.updateTyping(key, 'pending', { phase: 'settled', evidence: 'never_created' });
          return;
        }
        row = await this.ledger.updateTyping(key, 'pending', { phase: 'add_unknown', evidence: 'create_started' });
        if (row.typing!.phase !== 'add_unknown') return;
        // The departing transport can lose its bot identity during disconnect.
        // No POST was issued here, so restore the intent for the next connection.
        if (this.stopped || this.revoked(row.source)) {
          await this.ledger.stopTyping(key, this.revoked);
          await this.ledger.updateTyping(key, 'add_unknown', { phase: 'pending', evidence: 'create_not_sent' });
          return;
        }
        const outcome = await create(this.channel.rawClient.im.v1.messageReaction, id, this.appId);
        if (outcome.kind !== 'created') {
          await this.ledger.updateTyping(key, 'add_unknown', outcome.kind === 'rejected'
            ? { phase: 'pending', evidence: 'create_rejected', backoff: true }
            : { phase: 'add_unknown', evidence: 'discovery_unresolved', backoff: true });
          return;
        }
        row = await this.ledger.updateTyping(key, 'add_unknown', { phase: 'present', evidence: 'create_receipt', reactionId: outcome.id });
      } else if (t.phase === 'add_unknown' || t.phase === 'remove_unknown') {
        const found = await discover(this.channel.rawClient.im.v1.messageReaction, id, this.appId, t.reactionId)
          .catch((): Discovery => ({ kind: 'unknown' }));
        if (found.kind === 'absent' && t.phase === 'remove_unknown') {
          await this.ledger.updateTyping(key, t.phase, { phase: 'settled', evidence: 'listed_absent' });
          return;
        }
        if (found.kind !== 'own' || t.reactionId && found.id !== t.reactionId) {
          await this.ledger.updateTyping(key, t.phase, { phase: t.phase, evidence: 'discovery_unresolved', backoff: true });
          return;
        }
        row = await this.ledger.updateTyping(key, t.phase, { phase: 'present', evidence: 'listed_own', reactionId: found.id });
      }
      if (row.typing?.phase === 'present' && row.typing.cleanup) await this.remove(row);
    });
  }

  private async remove(r: OrcaLedgerRecord) {
    const reactionId = r.typing!.reactionId!;
    await this.ledger.updateTyping(r.key, 'present', { phase: 'remove_unknown', evidence: 'delete_started' });
    let confirmed = false;
    try {
      const res = await this.channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: r.sourceMessageId, reaction_id: reactionId },
      });
      const data = res?.data;
      confirmed = res?.code === 0 && (data?.reaction_id === undefined || data.reaction_id === reactionId) &&
        (data?.operator === undefined || data.operator?.operator_type === 'app' && data.operator.operator_id === this.appId) &&
        (data?.reaction_type === undefined || data.reaction_type?.emoji_type === 'Typing');
    } catch { /* An exception carries no proof of deletion. */ }
    await this.ledger.updateTyping(r.key, 'remove_unknown', confirmed
      ? { phase: 'settled', evidence: 'delete_receipt' }
      : { phase: 'remove_unknown', evidence: 'discovery_unresolved', backoff: true });
  }
}
