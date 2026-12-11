import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOrcaMessageLedger, orcaLedgerKey, type OrcaLedgerSource, type OrcaMessageLedger } from '../../../src/bot/orca-ledger';
import { OrcaTyping } from '../../../src/bot/orca-typing';
import * as profileStore from '../../../src/config/profile-store';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';

const appId = 'cli_synthetic', messageId = 'om_synthetic';
const key = orcaLedgerKey(appId, messageId);
const source = { appId, messageId, replyToMessageId: messageId, chatId: 'oc_room', chatType: 'p2p' as const };
const input = { source, scopeId: source.chatId, inboundText: 'question', orcaSessionId: 'synthetic' };
const mine = { reaction_id: 'r_self', operator: { operator_type: 'app', operator_id: appId }, reaction_type: { emoji_type: 'Typing' } };
const their = { ...mine, reaction_id: 'r_other', operator: { operator_type: 'app', operator_id: 'cli_other' } };
const user = { ...mine, reaction_id: 'r_user', operator: { operator_type: 'user', operator_id: appId } };
const deletion = { path: { message_id: messageId, reaction_id: mine.reaction_id } };
const page = (items: unknown[], more = false, token?: string) => ({ code: 0, data: { items, has_more: more, page_token: token } });
let rootDir: string, now: number, ledger: OrcaMessageLedger;
function transport() {
  return {
    create: vi.fn(async () => ({ code: 0, data: { reaction_id: mine.reaction_id } })),
    delete: vi.fn(async (_arg: typeof deletion) => ({ code: 0, data: { reaction_id: mine.reaction_id } })),
    list: vi.fn(async (_arg: { path: { message_id: string }; params: { page_token?: string } }): Promise<unknown> => page([])),
  };
}
let api: ReturnType<typeof transport>;
const reopen = () => createOrcaMessageLedger({ rootDir, clock: () => now });
const worker = (store = reopen(), permitted = true) => new OrcaTyping(store, {
  rawClient: { im: { v1: { messageReaction: api } } },
} as unknown as LarkChannel, appId, () => permitted);
// Advance only the fixture ledger's retry clock. The on-disk state survives each reopen.
async function scan() {
  now += 120_000;
  const store = reopen();
  const service = worker(store);
  for (const r of await store.listTypingWork(appId)) await service.process(r.key);
}
async function stopBody(kind: 'terminal' | 'uncertain' = 'terminal') {
  const record = (await ledger.get(key))!;
  if (kind === 'terminal') await ledger.recordRunOutcome(key, record.revision, { kind, phase: 'send', reasonCode: kind });
  else await ledger.markUncertain(key, 'send', 'reconcile', record.revision);
}
beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'orca-typing-'));
  now = Date.now();
  ledger = reopen();
  api = transport();
});
afterEach(async () => { await rm(rootDir, { recursive: true, force: true }); });

it('claims one durable add across concurrent writers, redelivery, restart, and concurrent cleanup', async () => {
  const inserts = await Promise.all([ledger, reopen()].map(s => s.recordInbound({ ...input, typing: true })));
  expect(inserts.map(r => r.duplicate).sort()).toEqual([false, true]);
  let receipt!: (r: { code: number; data: { reaction_id: string } }) => void;
  api.create.mockImplementationOnce(() => new Promise(resolve => { receipt = resolve; }));
  const adding = worker().process(key);
  await vi.waitFor(() => expect(api.create).toHaveBeenCalledOnce());
  await worker().process(key);
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(api.list).not.toHaveBeenCalled();
  await stopBody();
  await worker().process(key);
  expect(api.delete).not.toHaveBeenCalled();
  receipt({ code: 0, data: { reaction_id: mine.reaction_id } });
  await adding;
  await Promise.all([scan(), scan()]);
  expect(api.delete.mock.calls).toEqual([[deletion]]);
  expect(await reopen().listTypingWork(appId)).toEqual([]);
});

it.each(['terminal', 'uncertain'] as const)('keeps cleanup discoverable after body disposition %s', async kind => {
  await ledger.recordInbound({ ...input, typing: true });
  await scan();
  await stopBody(kind);
  expect((await reopen().listTypingWork(appId)).map(r => r.key)).toEqual([key]);
  await scan();
  expect(api.delete.mock.calls).toEqual([[deletion]]);
  expect(await reopen().listTypingWork(appId)).toEqual([]);
  expect((await ledger.get(key))?.status).toBe(kind === 'terminal' ? 'failed_terminal' : kind);
});

it('rechecks revocation at the ledger transition if the row is reauthorized while cleanup waits for a write', async () => {
  await ledger.recordInbound({ ...input, typing: true });
  await worker(ledger).process(key);
  const before = await ledger.get(key);
  let allowed = false;
  const service = new OrcaTyping(ledger, { rawClient: { im: { v1: { messageReaction: api } } } } as unknown as LarkChannel,
    appId, () => allowed);
  const original = ledger.stopTyping.bind(ledger);
  vi.spyOn(ledger, 'stopTyping').mockImplementation(async (...args) => {
    allowed = true; // A newer policy took effect while waiting to enter the snapshot transaction.
    return original(...args);
  });
  await service.process(key);
  expect(await ledger.get(key)).toEqual(before);
  expect(api.delete).not.toHaveBeenCalled();
});

it('preserves a pending create across shutdown after its durable claim but before calling Feishu', async () => {
  await ledger.recordInbound({ ...input, typing: true });
  const service = worker(ledger);
  const update = ledger.updateTyping.bind(ledger);
  vi.spyOn(ledger, 'updateTyping').mockImplementation(async (...args) => {
    const row = await update(...args);
    if (args[2].evidence === 'create_started') service.stop();
    return row;
  });
  await service.process(key);
  expect(await ledger.get(key)).toMatchObject({ typing: { phase: 'pending', cleanup: false, evidence: 'create_not_sent' } });
  expect(api.create).not.toHaveBeenCalled();
  await worker().process(key);
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.delete).not.toHaveBeenCalled();
});

it('on restart rechecks present reactions each tick without locking or writing for still-authorized messages', async () => {
  const revoked = { ...source, messageId: 'om_revoked', replyToMessageId: 'om_revoked' };
  const revokedKey = orcaLedgerKey(appId, revoked.messageId);
  const revokedId = 'r_revoked';
  const first = worker(ledger);
  await ledger.recordInbound({ ...input, typing: true });
  await first.process(key);
  api.create.mockResolvedValueOnce({ code: 0, data: { reaction_id: revokedId } });
  await ledger.recordInbound({ ...input, source: revoked, typing: true });
  await first.process(revokedKey);
  first.stop();
  expect(api.delete).not.toHaveBeenCalled();
  const validBefore = await ledger.get(key);
  const fresh = reopen();
  const allowed = vi.fn((s: OrcaLedgerSource) => s.messageId === messageId);
  const service = new OrcaTyping(fresh, {
    rawClient: { im: { v1: { messageReaction: api } } },
  } as unknown as LarkChannel, appId, allowed);
  api.delete.mockImplementation(async req => ({ code: 0, data: { reaction_id: req.path.reaction_id } }));
  const owner = vi.spyOn(fresh, 'withTypingOwner');
  const mutation = vi.spyOn(fresh, 'updateTyping');
  const stop = vi.spyOn(fresh, 'stopTyping');
  const body = vi.spyOn(fresh, 'listRecoverable');
  // Any owner file or snapshot write, including an otherwise no-op transaction,
  // has to go through this inter-process ledger lock.
  const lock = vi.spyOn(profileStore, 'withConfigFileLock');
  try {
    service.start();
    await vi.waitFor(async () => expect(await fresh.get(revokedKey)).toMatchObject({
      status: 'received', typing: { cleanup: true, phase: 'settled', reactionId: revokedId },
    }));
    // The previous worker has released its key lock before the idle sample.
    await owner.mock.results[0]!.value;
    expect(owner.mock.calls.map(([k]) => k)).toEqual([revokedKey]);
    expect(mutation.mock.calls.every(([k]) => k === revokedKey)).toBe(true);
    expect(stop.mock.calls.map(([k]) => k)).toEqual([revokedKey]);
    lock.mockClear();
    allowed.mockClear();
    await vi.waitFor(() => expect(allowed.mock.calls.filter(([s]) => s.messageId === messageId).length)
      .toBeGreaterThanOrEqual(2), { timeout: 3500 });
    expect(lock).not.toHaveBeenCalled();
    expect(owner).toHaveBeenCalledTimes(1);
    expect(api.delete.mock.calls).toEqual([[{ path: { message_id: revoked.messageId, reaction_id: revokedId } }]]);
    expect(await fresh.get(key)).toEqual(validBefore);
    expect(body).not.toHaveBeenCalled();
  } finally {
    service.stop();
    lock.mockRestore();
  }
});

it('does not add for historical rows, another app, or an intent already revoked or terminal before its claim', async () => {
  await ledger.recordInbound(input);
  await ledger.recordInbound({ ...input, typing: true });
  expect((await reopen().get(key))?.typing).toBeUndefined();
  const foreign = { ...source, appId: 'cli_other' };
  const { record } = await ledger.recordInbound({ ...input, source: foreign, typing: true });
  await worker().process(record.key);
  expect(await ledger.listTypingWork(appId)).toEqual([]);
  for (const revoked of [false, true]) {
    const id = 'om_new_' + revoked;
    const { record: r } = await ledger.recordInbound({ ...input, typing: true,
      source: { ...source, messageId: id, replyToMessageId: id } });
    if (!revoked) await ledger.markUncertain(r.key, 'send', 'reconcile', r.revision);
    await worker(ledger, !revoked).process(r.key);
  }
  expect(api.create).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

it.each(['temporary_busy', 'proven_not_sent'] as const)('preserves the active reaction and body CAS through an automatic %s retry', async kind => {
  const { record } = await ledger.recordInbound({ ...input, typing: true });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, 'orca_session_id:synthetic', record.inboundText);
  const snapshot = await ledger.prepareSend(key, prepared);
  await worker().process(key);
  expect(await ledger.recordRunOutcome(key, snapshot.revision, { kind, phase: 'send', reasonCode: kind, retryAfterMs: 1500 }))
    .toMatchObject({ applied: true, record: { status: 'received' } });
  await scan();
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.delete).not.toHaveBeenCalled();
});

it('uses the entire exact-message list to recover a create whose receipt commit was lost, then removes once', async () => {
  await ledger.recordInbound({ ...input, typing: true });
  const commit = ledger.updateTyping.bind(ledger);
  vi.spyOn(ledger, 'updateTyping').mockImplementation(async (...args) => {
    if (args[2].phase === 'present') throw Error('simulated local commit failure');
    return commit(...args);
  });
  await worker(ledger).process(key).catch(() => {});
  await stopBody();
  api.list.mockResolvedValueOnce(page([their, user], true, 'p2')).mockResolvedValueOnce(page([mine]));
  await scan();
  expect(api.list.mock.calls.map(([q]) => [q.path.message_id, q.params.page_token])).toEqual([[messageId, undefined], [messageId, 'p2']]);
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.delete.mock.calls).toEqual([[deletion]]);
  await scan();
  expect(api.delete).toHaveBeenCalledOnce();
});

it.each(['foreign', 'missing identity', 'ambiguous own IDs', 'incomplete', 'cycle', 'scope denied', 'missing items', 'network error'])(
  'retains unknown create and never deletes or posts again after %s discovery', async kind => {
    await ledger.recordInbound({ ...input, typing: true });
    api.create.mockRejectedValueOnce(Error('lost create receipt'));
    await worker().process(key);
    await stopBody();
    switch (kind) {
      case 'foreign': api.list.mockResolvedValue(page([their, user, { ...mine, reaction_type: { emoji_type: 'OK' } }])); break;
      case 'missing identity': api.list.mockResolvedValue(page([mine, { reaction_id: 'unknown' }])); break;
      case 'ambiguous own IDs': api.list.mockResolvedValue(page([mine, { ...mine, reaction_id: 'another' }])); break;
      case 'incomplete': api.list.mockResolvedValue(page([mine], true)); break;
      case 'cycle': api.list.mockResolvedValue(page([mine], true, 'loop')); break;
      case 'scope denied': api.list.mockResolvedValue({ code: 99991672, data: { items: [], has_more: false } }); break;
      case 'missing items': api.list.mockResolvedValue({ code: 0, data: { has_more: false } }); break;
      default: api.list.mockRejectedValue(Error('network failure'));
    }
    for (let i = 0; i < 2; i++) await scan();
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.delete).not.toHaveBeenCalled();
    expect((await reopen().get(key))?.typing).toMatchObject({ phase: 'add_unknown', cleanup: true });
    expect(await reopen().listTypingWork(appId)).toEqual([]); // backed off
    now += 120_000;
    expect((await reopen().listTypingWork(appId)).map(r => r.key)).toEqual([key]);
  });

it('retries a rate-limited create only after its backoff, and never retries an unknown create', async () => {
  await ledger.recordInbound({ ...input, typing: true });
  api.create.mockRejectedValueOnce({ response: { status: 429 } });
  await worker().process(key);
  await worker().process(key);
  expect(api.create).toHaveBeenCalledOnce();
  await scan();
  expect(api.create).toHaveBeenCalledTimes(2);
  await scan();
  expect(api.create).toHaveBeenCalledTimes(2);
});

it.each(['receipt lost', 'commit lost', 'server returns error'] as const)('recovers a delete with %s; permission failure stays unresolved, complete absence settles', async how => {
  await ledger.recordInbound({ ...input, typing: true });
  await worker().process(key);
  await stopBody();
  if (how === 'receipt lost') api.delete.mockRejectedValueOnce(Error('lost reply'));
  if (how === 'server returns error') api.delete.mockResolvedValueOnce({ code: 12, data: { reaction_id: mine.reaction_id } });
  if (how === 'commit lost') {
    const commit = ledger.updateTyping.bind(ledger);
    vi.spyOn(ledger, 'updateTyping').mockImplementation(async (...args) => {
      if (args[2].phase === 'settled') throw Error('simulated failed terminal commit');
      return commit(...args);
    });
  }
  await worker(ledger).process(key).catch(() => {});
  expect((await reopen().get(key))?.typing?.phase).toBe('remove_unknown');
  api.list.mockRejectedValueOnce(Error('denied'));
  await scan();
  expect((await reopen().get(key))?.typing?.phase).toBe('remove_unknown');
  api.list.mockResolvedValue(page([their, user]));
  await scan();
  expect(api.delete.mock.calls).toEqual([[deletion]]);
  expect((await reopen().get(key))?.typing?.phase).toBe('settled');
});

it('retries an unknown delete only when complete discovery finds the original own ID', async () => {
  await ledger.recordInbound({ ...input, typing: true });
  await worker().process(key);
  await stopBody();
  api.delete.mockRejectedValueOnce(Error('HTTP failure'));
  await worker().process(key);
  api.list.mockResolvedValue(page([mine, their]));
  await scan();
  expect(api.delete.mock.calls).toEqual([[deletion], [deletion]]);
});

it.each(['create', 'delete'])('survives OS process death after the remote %s applies and before its receipt', async verb => {
  const require = createRequire(import.meta.url);
  const runner = createRequire(require.resolve('vitest/package.json')).resolve('vite-node/vite-node.mjs');
  const fixture = fileURLToPath(new URL('../../fixtures/orca-typing-crash.ts', import.meta.url));
  const child = (mode: string) => promisify(execFile)(process.execPath, [runner, fixture, '--', rootDir, mode], {
    env: { ...process.env, HOME: rootDir, USERPROFILE: rootDir, LARK_CHANNEL_HOME: join(rootDir, 'bridge') },
  });
  const { record } = await ledger.recordInbound({ ...input, typing: true });
  if (verb === 'delete') await child('create');
  else await expect(child('kill-create')).rejects.toMatchObject({ signal: 'SIGKILL' });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, 'orca_session_id:synthetic', record.inboundText);
  await ledger.prepareSend(key, prepared);
  const accepted = { ...prepared, orcaSessionId: 'synthetic', requestId: randomUUID(), delivery: 'admitted_queued' as const };
  await ledger.recordSendAccepted(key, accepted);
  await ledger.recordVerifiedAnswer(key, { requestId: accepted.requestId, orcaSessionId: 'synthetic', text: 'answer' });
  await ledger.prepareOutbound(key);
  const reply = vi.fn(async () => ({ kind: 'sent' as const, feishuMessageId: 'om_one_reply' }));
  await ledger.withOutboundClaim(key, 'test-body', reply);
  if (verb === 'delete') await expect(child('kill-delete')).rejects.toMatchObject({ signal: 'SIGKILL' });
  const before = (await reopen().get(key))!;
  const unresolved = verb === 'create' ? 'add_unknown' : 'remove_unknown';
  expect(before).toMatchObject({ status: 'outbound_sent', typing: { phase: unresolved, cleanup: true } });
  await child('denied');
  expect((await reopen().get(key))?.typing).toMatchObject({ phase: unresolved, evidence: 'discovery_unresolved' });
  await child('recover');
  expect(await readFile(join(rootDir, 'remote.json'), 'utf8')).toBe('false');
  const calls = (await readFile(join(rootDir, 'audit'), 'utf8')).trimEnd().split('\n');
  expect(calls).toEqual(verb === 'create' ? ['create', 'list', 'list', 'delete'] : ['create', 'delete', 'list', 'list']);
  const after = (await reopen().get(key))!;
  expect(after).toMatchObject({ revision: before.revision, accepted, sentReply: before.sentReply, typing: { phase: 'settled',
    evidence: verb === 'create' ? 'delete_receipt' : 'listed_absent' } });
  expect(await reopen().listRecoverable()).toEqual([]);
  expect(reply).toHaveBeenCalledOnce();
  console.info('SIGKILL after', verb, { unresolved, calls, body: after.status, reaction: after.typing?.evidence });
}, 15_000);
