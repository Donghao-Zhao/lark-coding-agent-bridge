import type { LarkChannel } from '@larksuite/channel';

/** Reply once to the source. SDK 0.6.0's high-level send can split a message,
 * retry on a lost response, or create a top-level post if the target vanished. */
export async function replyToOrcaSource(
  channel: LarkChannel,
  source: { replyToMessageId: string; threadId?: string; chatType?: string },
  text: string,
  uuid: string,
): Promise<string> {
  if (!source.replyToMessageId || !text.trim()) throw new Error('orca-reply-invalid');
  const response = await channel.rawClient.im.v1.message.reply({
    path: { message_id: source.replyToMessageId },
    data: {
      msg_type: 'post',
      content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text }]] } }),
      ...(source.threadId || source.chatType === 'topic' ? { reply_in_thread: true } : {}),
      uuid,
    },
  });
  const messageId = response.data?.message_id;
  if (response.code !== 0 || typeof messageId !== 'string' || !messageId.trim()) {
    throw new Error('orca-reply-unconfirmed');
  }
  return messageId;
}
