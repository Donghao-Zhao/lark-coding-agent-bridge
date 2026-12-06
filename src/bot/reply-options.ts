import type { NormalizedMessage } from '@larksuite/channel';

export function imReplyOptions(
  msg: Pick<NormalizedMessage, 'messageId' | 'chatType' | 'threadId'>,
  threadGroupReplies: boolean | undefined,
  topicThreadId?: string,
): { replyTo: string; replyInThread?: true } {
  const threaded = topicThreadId || (threadGroupReplies === true && (msg.chatType === 'group' || msg.threadId));
  return threaded ? { replyTo: msg.messageId, replyInThread: true } : { replyTo: msg.messageId };
}
