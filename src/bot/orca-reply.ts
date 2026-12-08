import type { LarkChannel } from '@larksuite/channel';

export type OrcaFinalCard = { uuid: string; content: string };

/** Version 1 of the final-card payload. Leave headroom within the interactive
 * reply size limit, including the outer request's JSON escaping. */
export function renderOrcaFinalCard(text: string): string | undefined {
  if (!text.trim() || text.length > 4_000) return;
  const content = JSON.stringify({
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: 'Orca 回复' } },
    body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content: text } }] },
  });
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') <= 16 * 1024) return content;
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
  const response = await channel.rawClient.im.v1.message.reply({
    path: { message_id: source.replyToMessageId },
    data: {
      msg_type: card ? 'interactive' : 'post',
      content: card?.content ?? JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text }]] } }),
      ...(source.threadId || source.chatType === 'topic' ? { reply_in_thread: true } : {}),
      uuid: card?.uuid ?? uuid,
    },
  });
  const messageId = response.data?.message_id;
  if (response.code !== 0 || typeof messageId !== 'string' || !messageId.trim()) {
    throw new Error('orca-reply-unconfirmed');
  }
  return messageId;
}
