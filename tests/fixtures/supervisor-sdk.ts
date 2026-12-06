import { appendFileSync } from 'node:fs';
import type { NormalizedMessage } from '@larksuite/channel';

type Receive = (message: NormalizedMessage) => Promise<void>;
const inboxes = new Map<string, Receive>();

export async function deliver(appId: string, marker: string) {
  const receive = inboxes.get(appId);
  if (!receive) throw Error('fake app is offline: ' + appId);
  const messageId = 'om_' + marker;
  await receive({ messageId, chatId: 'oc_dm', chatType: 'p2p', senderId: 'ou_selected',
    content: marker, rawContentType: 'text', createTime: Date.now(),
    raw: { sender: { sender_id: { open_id: 'ou_selected' }, sender_type: 'user' },
      message: { message_id: messageId, chat_id: 'oc_dm', chat_type: 'p2p' } },
    resources: [], mentions: [], mentionedBot: false, mentionAll: false });
}

export function createLarkChannel({ appId }: { appId: string }) {
  function receipt(replyTo: string, text: string) {
    const messageId = 'receipt_' + replyTo;
    appendFileSync('outbox.jsonl', JSON.stringify({ appId, pid: process.pid, replyTo, text, messageId }) + '\n');
    return messageId;
  }
  return {
    botIdentity: { name: 'bot-' + appId, openId: 'ou_' + appId },
    on(handlers: { message: Receive }) { inboxes.set(appId, handlers.message); },
    async connect() {}, async disconnect() { inboxes.delete(appId); },
    getConnectionStatus: () => ({ state: 'connected' }),
    async listChats() { return []; }, async getChatMode() { return 'p2p'; },
    async getAppInfo() { return { ownerId: 'ou_owner' }; },
    async addReaction() {}, async fetchRawMessage() { return []; },
    async send(_chat: string, content: { markdown: string }, opts: { replyTo: string }) {
      return { messageId: receipt(opts.replyTo, content.markdown) };
    },
    rawClient: { im: { v1: { message: {
      async reply(req: { path: { message_id: string }; data: { content: string } }) {
        const text = JSON.parse(req.data.content).zh_cn.content[0][0].text;
        return { code: 0, data: { message_id: receipt(req.path.message_id, text) } };
      },
    } } } },
  };
}

// Registration and quoted messages are outside this synthetic DM exchange.
export function registerApp(): never { throw Error('unexpected registration'); }
export function normalize(): never { throw Error('unexpected quote'); }
