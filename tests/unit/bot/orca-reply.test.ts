import { createLarkChannel, type LarkChannel, type NormalizedMessage } from '@larksuite/channel';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { replyToOrcaSource } from '../../../src/bot/orca-reply';
import { createOrcaSdkCache } from '../../../src/bot/orca-sdk-cache';

// Real locked SDK, synthetic account and no connection. Replace both REST
// endpoints before use so a regression to reply -> create remains observable.
const channel = createLarkChannel({ appId: 'cli_synthetic', appSecret: 'synthetic' });
const api = channel.rawClient.im.v1.message;
const source = { replyToMessageId: 'om_source', threadId: 'omt_thread' };
const uuid = '00000000-0000-4000-8000-000000000001';
afterEach(() => vi.restoreAllMocks());

// SDK 0.6.0's normalized receive pipeline and fire-and-forget handler, without a WebSocket.
async function deliver(sdk: LarkChannel, messageId: string) {
  const msg: NormalizedMessage = { messageId, chatId: 'oc_synthetic', chatType: 'p2p',
    content: 'same message', senderId: 'ou_reader', mentionedBot: false, mentionAll: false,
    mentions: [], resources: [], rawContentType: 'text', createTime: Date.now() };
  await (sdk as unknown as { safety: { pushMessage(m: NormalizedMessage): Promise<void> } }).safety.pushMessage(msg);
  await setImmediate();
  return msg;
}

it('observes the SDK swallowing a handler rejection and marking the message seen', async () => {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  const sdk = createLarkChannel({ appId: 'cli_failed', appSecret: 'synthetic', logger,
    policy: { dmMode: 'open' }, safety: { chatQueue: { enabled: false } } });
  const handler = vi.fn(async () => { throw new Error('synthetic storage outage'); });
  sdk.on({ message: handler });
  try {
    await deliver(sdk, 'om_sdk_failure');
    expect(logger.error).toHaveBeenCalled();
    await deliver(sdk, 'om_sdk_failure');
    expect(handler).toHaveBeenCalledTimes(1);
  } finally { await sdk.disconnect(); }
});

it('admits a message already seen by another app in the same SDK process', async () => {
  const newChannel = (appId: string, orca: boolean) => createLarkChannel({
    appId, appSecret: 'synthetic', policy: { dmMode: 'open' },
    safety: { chatQueue: { enabled: false }, ...(orca ? { dedup: { ttl: 0, maxEntries: 0 } } : {}) },
    ...(orca ? { cache: createOrcaSdkCache() } : {}),
  });
  const legacy = newChannel('cli_first', false);
  const orca = newChannel('cli_second', true);
  const handler = vi.fn();
  orca.on({ message: handler });
  try {
    await deliver(legacy, 'om_cross_app');
    const msg = await deliver(orca, 'om_cross_app');
    expect(handler.mock.calls).toEqual([[msg]]);
  } finally {
    await Promise.all([legacy.disconnect(), orca.disconnect()]);
  }
});

it('fails a revoked source without posting to the group main stream', async () => {
  const reply = vi.spyOn(api, 'reply').mockRejectedValue({ response: { data: { code: 230020 } } });
  const create = vi.spyOn(api, 'create').mockResolvedValue({ code: 0, data: { message_id: 'om_wrong' } });
  await expect(replyToOrcaSource(channel, source, 'answer', uuid)).rejects.toBeDefined();
  expect(reply).toHaveBeenCalledTimes(1);
  expect(create).not.toHaveBeenCalled();
});

it('requires a successful envelope and message ID and sends long Markdown unchanged in one reply', async () => {
  const reply = vi.spyOn(api, 'reply')
    .mockResolvedValueOnce({ code: 1, data: { message_id: 'om_unconfirmed' } })
    .mockResolvedValueOnce({ code: 0, data: {} })
    .mockResolvedValueOnce({ code: 0, data: { message_id: 'om_confirmed' } });
  const create = vi.spyOn(api, 'create').mockResolvedValue({ code: 0, data: { message_id: 'om_wrong' } });
  const answer = '# Title\n\n' + 'same Markdown, including whitespace  \n'.repeat(150);
  await expect(replyToOrcaSource(channel, source, answer, uuid)).rejects.toThrow('unconfirmed');
  await expect(replyToOrcaSource(channel, source, answer, uuid)).rejects.toThrow('unconfirmed');
  await expect(replyToOrcaSource(channel, source, answer, uuid)).resolves.toBe('om_confirmed');
  expect(reply).toHaveBeenCalledTimes(3);
  const { path, data } = reply.mock.calls[2]![0]!;
  expect(path.message_id).toBe(source.replyToMessageId);
  expect(data).toMatchObject({ msg_type: 'post', reply_in_thread: true, uuid });
  expect(JSON.parse(data.content).zh_cn.content).toEqual([[{ tag: 'md', text: answer }]]);
  expect(create).not.toHaveBeenCalled();
});
