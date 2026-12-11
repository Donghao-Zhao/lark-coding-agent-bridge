import { LarkChannel, type EventMap, type LarkChannelOptions, type RawMessageEvent } from '@larksuite/channel';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { expect, vi } from 'vitest';

export const appId = 'cli_gate6b_app', botId = 'ou_gate6b_bot', owner = 'ou_gate6b_owner';
export const admin = 'ou_gate6b_admin', allowed = 'ou_gate6b_allowed', other = 'ou_gate6b_outsider';
export const listed = 'oc_gate6b_listed', unlisted = 'oc_gate6b_unlisted';

export function message(id: string, options: {
  group?: string; sender?: string; senderType?: string; topic?: boolean; text?: string;
  mention?: 'direct' | 'literal' | 'all' | 'other';
} = {}): RawMessageEvent {
  const { group, sender = allowed, senderType = 'user', mention, topic, text = 'tokA' } = options;
  const mentions = mention === 'direct' || mention === 'other'
    ? [{ key: '@_user_1', id: { open_id: mention === 'direct' ? botId : 'ou_other_bot' }, name: 'bot' }]
    : mention === 'all' ? [{ key: '@_all', id: {}, name: '所有人' }] : [];
  const prefix = mention === 'literal' ? '@bot ' : mentions[0] ? mentions[0].key + ' ' : '';
  return {
    sender: { sender_id: { open_id: sender }, sender_type: senderType },
    message: { message_id: id, chat_id: group ?? 'oc_dm_' + sender, chat_type: group ? 'group' : 'p2p',
      ...(topic ? { thread_id: 'omt_topic', root_id: 'om_topic_root', parent_id: 'om_topic_parent' } : {}),
      create_time: String(Date.now()), message_type: 'text', content: JSON.stringify({ text: prefix + text }), mentions },
  };
}

export interface Reply {
  path: { message_id: string };
  data: { uuid: string; msg_type: string; content: string; reply_in_thread?: boolean };
}
interface Operator { operator_id: string; operator_type: 'app' | 'user' }
interface Reaction {
  reaction_id: string; reaction_type: { emoji_type: string }; operator: Operator;
}
interface MessageLookup {
  message_id: string; chat_id: string; parent_id?: string; thread_id?: string;
}
export interface Audit {
  op: string; id?: string; rid?: string; api?: string; emoji?: string; operator?: Operator;
  persisted?: boolean; request?: Reply; page?: string; next?: string; resultIds?: string[];
  prompt?: string; requestId?: string; reason?: string; timeoutSeconds?: number;
}
export function readLines<T>(path: string): T[] {
  return existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
}
export function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

// The append-only log is the fake external service. A fresh bridge process
// sees its remote effects even if the original process never got a receipt.
export class FeishuService {
  readonly file: string;
  addMode: 'ok' | 'hold-effect' | 'hold-receipt' | 'lose-receipt' | 'late-after-loss' | 'reject' | 'bad-envelope' | 'missing-id' = 'ok';
  deleteMode: 'ok' | 'lose-receipt' | 'hold-receipt' | 'throw-before-apply' | 'bad-envelope' = 'ok';
  listMode: 'ok' | 'denied' | 'page-error' | 'malformed' | 'ambiguous' = 'ok';
  readonly addGate = barrier();
  readonly deleteGate = barrier();
  replyGate?: ReturnType<typeof barrier>;
  readonly replyGates = new Map<string, ReturnType<typeof barrier>>();
  readonly lostReplyReceipts = new Set<string>();

  constructor(dir: string, readonly persisted: (id: string) => Promise<boolean>) {
    this.file = join(dir, 'audit.jsonl');
  }
  log(event: Audit) { appendFileSync(this.file, JSON.stringify(event) + '\n'); }
  events(op?: string, id?: string) {
    return readLines<Audit>(this.file).filter(e => (!op || e.op === op) && (!id || e.id === id));
  }
  visible(id: string) {
    const live = new Map<string, Reaction>();
    for (const entry of this.events(undefined, id)) {
      if (entry.op === 'applied' || entry.op === 'seed') live.set(entry.rid!, {
        reaction_id: entry.rid!, operator: entry.operator!, reaction_type: { emoji_type: entry.emoji! },
      });
      if (entry.op === 'removed') live.delete(entry.rid!);
    }
    return [...live.values()];
  }
  seed(id: string, reaction = 'Typing') {
    for (const [operator_type, operator_id, emoji] of [
      ['app', 'cli_other_app', reaction], ['user', 'ou_other_user', reaction], ['app', appId, 'OK'],
    ] as const) this.log({ op: 'seed', id, rid: randomUUID(), operator: { operator_id, operator_type }, emoji });
    return this.visible(id);
  }
  async add(api: string, id: string, emoji: string) {
    this.log({ op: 'add', api, id, emoji });
    this.log({ op: 'admission', id, persisted: await this.persisted(id) });
    if (this.addMode === 'reject') throw Error('synthetic create rejected');
    if (this.addMode === 'bad-envelope') return 'unconfirmed-id';
    if (this.addMode === 'hold-effect') await this.addGate.promise;
    const rid = randomUUID();
    const apply = () => this.log({ op: 'applied', id, rid, emoji, operator: { operator_id: appId, operator_type: 'app' } });
    if (this.addMode === 'late-after-loss') {
      void this.addGate.promise.then(apply);
      throw Error('create receipt lost before the server applied it');
    }
    apply();
    if (this.addMode === 'hold-receipt') await this.addGate.promise;
    if (this.addMode === 'missing-id') return '';
    if (this.addMode === 'lose-receipt') throw Error('synthetic create receipt lost after commit');
    this.log({ op: 'add-receipt', id, rid });
    return rid;
  }
  async remove(api: string, id: string, rid: string) {
    const item = this.visible(id).find(row => row.reaction_id === rid);
    this.log({ op: 'delete', api, id, rid, operator: item?.operator, emoji: item?.reaction_type.emoji_type });
    if (!item || item.operator.operator_id !== appId || item.operator.operator_type !== 'app') {
      throw Error('synthetic missing or foreign reaction');
    }
    if (this.deleteMode === 'throw-before-apply') throw Error('synthetic delete failed before commit');
    if (this.deleteMode === 'bad-envelope') return;
    this.log({ op: 'removed', id, rid });
    if (this.deleteMode === 'lose-receipt') throw Error('synthetic delete receipt lost after commit');
    if (this.deleteMode === 'hold-receipt') await this.deleteGate.promise;
    this.log({ op: 'delete-receipt', id, rid });
  }
  async list(req: { path: { message_id: string }; params?: { page_token?: string; reaction_type?: string } }) {
    const id = req.path.message_id, page = req.params?.page_token ?? '';
    const rows = this.visible(id).filter(row => !req.params?.reaction_type || row.reaction_type.emoji_type === req.params.reaction_type);
    if (this.listMode === 'denied' || (page && this.listMode === 'page-error')) {
      this.log({ op: 'list-error', id, page, reason: this.listMode });
      return { code: 99991672, data: { items: rows, has_more: false, page_token: '' } };
    }
    const offset = page === '' ? 0 : rows.findIndex(row => 'after-' + row.reaction_id === page) + 1;
    if (page && !offset) throw Error('invalid synthetic page token');
    // Foreign app and user are on page one, our app's Typing is on page two.
    const items = rows.slice(offset, offset + 2);
    // The denied second page prevents deleting even an own candidate already seen.
    if (!page && this.listMode === 'page-error') {
      const own = rows.find(r => r.operator.operator_id === appId && r.reaction_type.emoji_type === 'Typing');
      if (own) items.unshift(own);
    }
    if (page && this.listMode === 'ambiguous') {
      const own = items.find(row => row.operator.operator_id === appId && row.reaction_type.emoji_type === 'Typing');
      if (own) items.push({ ...own, reaction_id: 'second-apparent-owner' });
    }
    if (page && this.listMode === 'malformed') {
      this.log({ op: 'list-malformed', id, page, resultIds: items.map(row => row.reaction_id) });
      return { code: 0, data: { items, has_more: true, page_token: '' } };
    }
    const hasMore = (!page && this.listMode === 'page-error') || offset + items.length < rows.length;
    const next = hasMore ? 'after-' + items.at(-1)!.reaction_id : '';
    this.log({ op: 'list', id, page, next, emoji: req.params?.reaction_type, resultIds: items.map(row => row.reaction_id) });
    return { code: 0, data: { items, has_more: hasMore, page_token: next } };
  }
  async reply(req: Reply) {
    const id = req.path.message_id;
    this.log({ op: 'reply', id, request: req });
    await this.replyGate?.promise;
    await this.replyGates.get(id)?.promise;
    if (this.lostReplyReceipts.has(id)) {
      this.log({ op: 'reply-effect-without-receipt', id });
      throw Error('synthetic reply committed but HTTP receipt was lost');
    }
    this.log({ op: 'reply-receipt', id });
    return { code: 0, data: { message_id: 'om_out_' + id } };
  }
}

export function offlineChannel(opts: LarkChannelOptions, service: FeishuService, pairing = false) {
  const messages = new Map<string, MessageLookup>();
  const deny = (url?: string): never => {
    service.log({ op: 'unexpected-http', reason: url });
    throw Error('unexpected synthetic transport URL');
  };
  const http = {
    async request({ url }: { url?: string }) {
      if (url?.endsWith('/open-apis/bot/v3/info')) return { bot: { open_id: botId, app_name: 'bot' } };
      return deny(url);
    },
    async post(url: string) {
      if (url.endsWith('/tenant_access_token/internal')) return { tenant_access_token: 'fixture', expire: 7200 };
      return deny(url);
    },
    get: deny, put: deny, delete: deny, head: deny, options: deny, patch: deny,
  };
  const sdk = new LarkChannel({ ...opts, transport: 'webhook', httpInstance: http as LarkChannelOptions['httpInstance'],
    ...(pairing ? { webhook: { encryptKey: 'synthetic-signature-fixture' } } : {}) });
  const { dispatcher } = sdk as unknown as {
    dispatcher: { invoke(envelope: unknown, opts: { needCheck: boolean }): Promise<unknown> };
  };
  const deliveries = new Map<string, Array<Promise<void>>>();
  function delivered(id: string, done: Promise<void>) {
    // The SDK dispatcher can return before the registered handler settles.
    void done.catch(() => {});
    deliveries.set(id, [...deliveries.get(id) ?? [], done]);
  }
  const messageReaction = {
    async create(req: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) {
      const rid = await service.add('raw', req.path.message_id, req.data.reaction_type.emoji_type);
      return { code: service.addMode === 'bad-envelope' ? 230001 : 0, data: rid ? { reaction_id: rid } : {} };
    },
    async delete(req: { path: { message_id: string; reaction_id: string } }) {
      await service.remove('raw', req.path.message_id, req.path.reaction_id);
      return { code: service.deleteMode === 'bad-envelope' ? 230002 : 0, data: {} };
    },
    list: (req: Parameters<FeishuService['list']>[0]) => service.list(req),
    async listWithIterator(req: Parameters<FeishuService['list']>[0]) {
      return { async *[Symbol.asyncIterator]() {
        let token = req.params?.page_token;
        do {
          const { code, data } = await service.list({ ...req, params: { ...req.params, page_token: token } });
          if (code || (data.has_more && !data.page_token)) throw Error('incomplete synthetic list');
          yield { items: data.items };
          token = data.page_token;
        } while (token);
      } };
    },
  };
  const fallback = (op: string) => vi.fn(() => { service.log({ op }); throw Error('unexpected ' + op); });
  let transformMessage: (msg: import('@larksuite/channel').NormalizedMessage) => import('@larksuite/channel').NormalizedMessage = msg => msg;
  const channel = {
    get botIdentity() { return sdk.botIdentity; }, getBotIdentity: () => sdk.getBotIdentity(),
    connect: () => sdk.connect(), disconnect: () => sdk.disconnect(),
    on(handlers: Partial<EventMap>) {
      return sdk.on({ ...handlers, message(msg) {
        service.log({ op: 'intake', id: msg.messageId });
        const done = Promise.resolve(handlers.message!(transformMessage(msg)));
        delivered(msg.messageId, done);
        return done;
      }, reject(evt) {
        service.log({ op: 'reject', id: evt.messageId, reason: evt.reason });
        if (evt.messageId) delivered(evt.messageId, Promise.resolve());
        handlers.reject?.(evt);
      } });
    },
    getAppInfo: async () => ({ ownerId: owner }), listChats: async () => [],
    getChatMode: async (id: string) => [listed, unlisted].includes(id) ? 'group' : 'p2p',
    fetchRawMessage: async () => [], getConnectionStatus: () => ({ state: 'connected' }),
    async addReaction(id: string, emoji: string) {
      const rid = await service.add('channel', id, emoji);
      if (!rid) throw Error('synthetic create returned no reaction_id');
      return rid;
    },
    removeReaction: (id: string, rid: string) => service.remove('channel', id, rid),
    removeReactionByEmoji: LarkChannel.prototype.removeReactionByEmoji,
    send: fallback('fallback-send'), stream: fallback('fallback-stream'),
    rawClient: { im: { v1: { messageReaction,
      chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
      message: {
        get: async ({ path }: { path: { message_id: string } }) => {
          const item = messages.get(path.message_id);
          return item ? { code: 0, data: { items: [item] } } : { code: 230001 };
        },
        reply: (req: Reply) => service.reply(req), create: fallback('fallback-create'),
      },
    } } },
  };
  async function invokeRaw(raw: RawMessageEvent, eventAppId = appId, needCheck = false) {
    const header = { event_type: 'im.message.receive_v1', event_id: 'ev_' + randomUUID(), app_id: eventAppId };
    await dispatcher.invoke({ schema: '2.0', header, event: raw, ...(needCheck ? { headers: {} } : {}) }, { needCheck });
  }
  async function inject(raw: RawMessageEvent, eventAppId = appId) {
    const id = raw.message.message_id, index = deliveries.get(id)?.length ?? 0;
    const { message_id, chat_id, parent_id, thread_id } = raw.message;
    messages.set(id, { message_id, chat_id, parent_id, thread_id });
    await invokeRaw(raw, eventAppId);
    await vi.waitFor(() => expect(deliveries.get(id)?.[index], 'SDK delivery of ' + id).toBeDefined());
    await deliveries.get(id)![index];
  }
  function cardEnvelope(messageId: string, chatId: string, operatorOpenId: string, value: unknown, eventAppId = appId,
    eventId = 'ev_' + randomUUID()) {
    const header = { event_type: 'card.action.trigger', event_id: eventId, app_id: eventAppId };
    return { schema: '2.0', header, event: { context: { open_message_id: messageId, open_chat_id: chatId },
      operator: { open_id: operatorOpenId }, action: { tag: 'button', value } } };
  }
  const injectCard = (...args: Parameters<typeof cardEnvelope>) => dispatcher.invoke(cardEnvelope(...args), { needCheck: false });
  function injectCardViaWs(onAck: (response: { code: number; data?: string }) => void, ...args: Parameters<typeof cardEnvelope>) {
    // Exercise the installed WebSocket SDK's ACK construction with no socket.
    const requireSdk = createRequire(createRequire(import.meta.url).resolve('@larksuite/channel'));
    const { WSClient } = requireSdk('@larksuiteoapi/node-sdk');
    const client = Object.assign(Object.create(WSClient.prototype), {
      eventDispatcher: dispatcher,
      dataCache: { mergeData: () => cardEnvelope(...args) },
      logger: { debug() {}, error() {} },
      sendMessage: ({ payload }: { payload: Uint8Array }) => onAck(JSON.parse(new TextDecoder().decode(payload))),
    });
    return client.handleEventData({ headers: [{ key: 'type', value: 'event' }] }) as Promise<void>;
  }
  // Retain the real SDK event dispatch methods with synthetic REST and socket I/O.
  const pairingChannel = new Proxy(sdk, {
    get(target, key) {
      if (Object.hasOwn(channel, key)) return Reflect.get(channel, key);
      return Reflect.get(target, key, target);
    },
  });
  return {
    channel, pairingChannel, inject, invokeRaw, injectCard, injectCardViaWs,
    setMessageTransform: (transform: typeof transformMessage) => { transformMessage = transform; },
  };
}
