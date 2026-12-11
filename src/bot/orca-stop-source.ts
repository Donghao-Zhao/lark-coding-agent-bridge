import type { LarkChannel, NormalizedMessage, RawMessageEvent } from '@larksuite/channel';
import type { ChatMode } from './chat-mode-cache';
import type { OrcaLedgerSource } from './orca-ledger';

const messageId = /^om_[A-Za-z0-9_-]+$/u;

export function orcaTopicRoot(msg: NormalizedMessage): string | undefined {
  const raw = (msg.raw as RawMessageEvent | undefined)?.message;
  const root = raw?.root_id;
  if (msg.threadId && root && root === msg.rootId && messageId.test(root)) return root;
}

export function isExactOrcaStop(msg: NormalizedMessage, original: OrcaLedgerSource['original']): boolean {
  if (msg.content.trim() !== '/stop' || !original) return false;
  const raw = (msg.raw as RawMessageEvent | undefined)?.message;
  if (!raw) return false;
  let text: unknown;
  try { text = JSON.parse(raw.content)?.text; } catch { return false; }
  if (typeof text !== 'string') return false;
  const botKeys = new Set(raw.mentions?.filter(m => original.mentionedOpenId && m.id?.open_id === original.mentionedOpenId)
    .map(m => m.key));
  return text.replace(/@_user_\d+\b/gu, key => botKeys.has(key) ? '' : key).trim() === '/stop';
}

/** SDK 0.6.1 exposes parent_id as replyToMessageId. In a topic, a parent
 * equal to root_id is also attached to ordinary topic posts. */
export async function orcaStopReplyTarget(
  channel: LarkChannel, msg: NormalizedMessage, mode: ChatMode,
): Promise<string | undefined> {
  const raw = (msg.raw as RawMessageEvent | undefined)?.message;
  const parent = raw?.parent_id, root = raw?.root_id;
  if (!parent || !messageId.test(parent) || parent !== msg.replyToMessageId ||
      parent === msg.messageId || root !== msg.rootId || raw.thread_id && raw.thread_id !== msg.threadId) return;
  if (mode === 'topic' || msg.threadId) {
    return orcaTopicRoot(msg) && parent !== root ? parent : undefined;
  }
  if (msg.chatType === 'p2p') return parent;
  // getChatMode() normalizes unknown values to 'group'. Check the explicit
  // mode and both message records before trusting absent thread IDs.
  try {
    const { chat, message } = channel.rawClient.im.v1;
    const [room, commandResponse, targetResponse] = await Promise.all([
      chat.get({ path: { chat_id: msg.chatId } }),
      message.get({ path: { message_id: msg.messageId } }),
      message.get({ path: { message_id: parent } }),
    ]);
    const command = commandResponse.data?.items?.find(item => item.message_id === msg.messageId);
    const target = targetResponse.data?.items?.find(item => item.message_id === parent);
    if (room.code === 0 && room.data?.chat_mode === 'group' && commandResponse.code === 0 && targetResponse.code === 0 &&
        command?.chat_id === msg.chatId && target?.chat_id === msg.chatId && !command.deleted && !target.deleted &&
        !command.thread_id && !target.thread_id && command.parent_id === parent) return parent;
  } catch { /* The source is ambiguous. */ }
}
