import type { LarkChannel } from '@larksuite/channel';

export type OrcaFinalCard = { uuid: string; content: string };

// Feishu im.v1.message.reply limits the complete card request body to 30 KB.
// Count the UTF-8 wire JSON, including content's second layer of escaping.
const maxCardReplyBytes = 30_000;
const placeholderUuid = '00000000-0000-4000-8000-000000000000';

function cardReplyData(card: OrcaFinalCard, inThread: boolean) {
  return { msg_type: 'interactive', content: card.content,
    ...(inThread ? { reply_in_thread: true } : {}), uuid: card.uuid };
}

export function renderOrcaFinalCard(text: string, inThread = false): string | undefined {
  if (!text.trim()) return;
  const content = JSON.stringify({
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: 'Orca 回复' } },
    body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content: text } }] },
  });
  if (Buffer.byteLength(JSON.stringify(cardReplyData({ uuid: placeholderUuid, content }, inThread)), 'utf8') <= maxCardReplyBytes) {
    return content;
  }
}

/** Reply once to the source. The SDK's high-level send can split a message,
 * retry on a lost response, or create a top-level post if the target vanished. */
export async function replyToOrcaSource(
  channel: LarkChannel,
  source: { replyToMessageId: string; threadId?: string; chatType?: string },
  text: string,
  uuid: string,
  card?: OrcaFinalCard,
): Promise<string> {
  if (!source.replyToMessageId || !text.trim()) throw new Error('orca-reply-invalid');
  const inThread = !!source.threadId || source.chatType === 'topic';
  const response = await channel.rawClient.im.v1.message.reply({
    path: { message_id: source.replyToMessageId },
    data: card ? cardReplyData(card, inThread) : {
      msg_type: 'post',
      content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text }]] } }),
      ...(inThread ? { reply_in_thread: true } : {}),
      uuid,
    },
  });
  const messageId = response.data?.message_id;
  if (response.code !== 0 || typeof messageId !== 'string' || !messageId.trim()) {
    throw new Error('orca-reply-unconfirmed');
  }
  return messageId;
}
