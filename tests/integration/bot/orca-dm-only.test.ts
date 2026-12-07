import { normalize, type NormalizedMessage, type RawMessageEvent } from '@larksuite/channel';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lstat, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OrcaAdapter } from '../../../src/agent/orca/adapter';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import * as ledgerModule from '../../../src/bot/orca-ledger';
import { createOrcaMessageLedger, orcaLedgerKey, type OrcaLedgerRecord } from '../../../src/bot/orca-ledger';
import { createBootstrapProfileConfig } from '../../../src/cli/profile-bootstrap';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { saveAccessConfig, savePreferencesConfig } from '../../../src/config/config-ops';
import { createRootConfig, loadRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { resolveProfileRuntime } from '../../../src/runtime/profile-runtime';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';
import { createTmpProfile } from '../../helpers/tmp-profile';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async original => ({
  ...await original<typeof import('@larksuite/channel')>(), createLarkChannel,
}));
const checkout = process.cwd();
const session = 'orca_session_id:offline_private_fixture';
const appId = 'cli_offline_test';
const botIdentity = { openId: 'ou_bot', name: 'Test Bot' };
const selected = 'ou_designated', owner = 'ou_owner', admin = 'ou_admin';
const group = 'oc_allowed_group', topic = 'oc_allowed_topic';
const profile = 'private-test';
const poll = { timeout: 5000, interval: 20 };
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
let bridge: BridgeChannel | undefined;

beforeEach(async () => {
  tmp = await createTmpProfile('orca-private-dm-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  vi.stubEnv('LARK_CHANNEL_HOME', join(tmp.root, 'bridge'));
  await writeCp4OrcaAgent(tmp.root);
  process.chdir(tmp.root);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  vi.stubEnv('CP4_FAKE_ORCA_DIR', tmp.profile);
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', '');
  vi.stubEnv('DM_TEST_SECRET', 'synthetic-test-value');
  vi.stubGlobal('fetch', () => { throw new Error('Offline DM test'); });
  await Promise.all([
    writeFile(join(tmp.profile, 'scenario.json'), JSON.stringify({ session, scenario: 'normal' })),
    writeFile(join(tmp.profile, 'history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }])),
    writeFile(join(tmp.profile, 'receipts.json'), '{}'),
  ]);
});
afterEach(async () => {
  try { await bridge?.disconnect(); }
  finally {
    bridge = undefined;
    process.chdir(checkout);
    await tmp.cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

async function saveProfile(dmOnly?: boolean, mentionGroups?: string[]) {
  const paths = resolveAppPaths({ profile });
  const cfg = await createBootstrapProfileConfig({
    agentKind: 'orca', orca: { session, timeoutMs: 9000, ...(dmOnly === undefined ? {} : { dmOnly }),
      ...(mentionGroups === undefined ? {} : { mentionGroups }) },
    accounts: { app: { id: appId, tenant: 'feishu', secret: { source: 'env', id: 'DM_TEST_SECRET' } } },
    workspace: tmp.workspace,
  });
  cfg.access = { allowedUsers: [selected], allowedChats: [group, topic], admins: [admin], requireMentionInGroup: true };
  await saveRootConfig(createRootConfig(profile, cfg), paths.configFile);
}
const configFile = () => resolveAppPaths({ profile }).configFile;
const key = (messageId: string) => orcaLedgerKey(appId, messageId);
function bodyRecord({ typing, ...body }: OrcaLedgerRecord) { return body; }
function ledger() {
  const root = resolveAppPaths({ profile }).rootDir;
  return createOrcaMessageLedger({ rootDir: join(root, 'orca-inbox', createHash('sha256').update(appId).digest('hex')) });
}
function cliCalls(): Array<{ verb: string; timedOut?: boolean; requestId?: string }> {
  const file = join(tmp.profile, 'calls.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}
function message(messageId: string, senderId: string, chatId = 'oc_private_' + senderId, content = 'tokA'): RawMessageEvent {
  const inGroup = chatId === group || chatId === topic;
  return {
    sender: { sender_id: { open_id: senderId }, sender_type: 'user' },
    message: { message_id: messageId, chat_id: chatId, chat_type: inGroup ? 'group' : 'p2p',
      ...(chatId === topic ? { thread_id: 'omt_test' } : {}), message_type: 'text', create_time: String(Date.now()),
      content: JSON.stringify({ text: (inGroup ? '@_user_1 ' : '') + content }),
      mentions: inGroup ? [{ key: '@_user_1', id: { open_id: botIdentity.openId }, name: botIdentity.name }] : [] },
  };
}
async function open(deferOrcaDispatch = false) {
  const runtime = await resolveProfileRuntime({ config: configFile(), allowBootstrap: false });
  const { cfg, profileConfig, appPaths } = runtime;
  const agent = createRuntimeAgent(profileConfig, appPaths);
  expect(agent).toBeInstanceOf(OrcaAdapter);
  const run = vi.spyOn(agent, 'run'); // call through; record the admission/resume boundary
  const controls: Controls = { ...runtime, ownerRefreshState: 'unknown', processId: 'offline',
    async refreshOwner() {}, async restart() {}, async exit() {} };
  const handlers = {} as { message(msg: NormalizedMessage): Promise<void> };
  const reply = vi.fn(async (req: { path: { message_id: string }; data: { content: string } }) =>
    ({ code: 0, data: { message_id: 'om_out_' + req.path.message_id } }));
  const otherSend = vi.fn();
  const reactions = {
    create: vi.fn(async (req: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) =>
      ({ code: 0, data: { reaction_id: 'rid_' + req.path.message_id } })),
    delete: vi.fn(async (req: { path: { message_id: string; reaction_id: string } }) =>
      ({ code: 0, data: { reaction_id: req.path.reaction_id } })),
    list: vi.fn(async () => ({ code: 0, data: { items: [], has_more: false } })),
  };
  createLarkChannel.mockReturnValue({
    on(next: typeof handlers) { Object.assign(handlers, next); }, async connect() {}, async disconnect() {},
    botIdentity, async getAppInfo() { return { ownerId: owner }; }, async listChats() { return []; },
    async getChatMode(chatId: string) { return chatId === group ? 'group' : chatId === topic ? 'topic' : 'p2p'; },
    async fetchRawMessage() { return []; }, getConnectionStatus: () => ({ state: 'connected' }),
    send: otherSend, stream: otherSend, rawClient: { im: { v1: { message: { reply, create: otherSend }, messageReaction: reactions } } },
  });
  bridge = await startChannel({ cfg, controls, appPaths, agent, deferOrcaDispatch,
    sessions: new SessionStore(appPaths.sessionsFile), workspaces: new WorkspaceStore(appPaths.workspacesFile) });
  expect(controls).toMatchObject({ ownerRefreshState: 'ok', botOwnerId: owner });
  const includeRaw: boolean = createLarkChannel.mock.lastCall![0].includeRawEvent;
  async function inject(event: RawMessageEvent) {
    const msg = await normalize(event, { botIdentity, includeRaw });
    if (event.message.chat_type === 'group') expect(msg.mentionedBot).toBe(true);
    await handlers.message(msg);
    return msg;
  }
  return { inject, deliver: handlers.message, reply, otherSend, run, controls, reactions };
}

it('admits one designated DM and silently drops ordinary, admin and owner exceptions at intake', async () => {
  await saveProfile(true);
  const h = await open();
  const denied = [owner, admin, 'ou_unknown'].map(sender => message('om_dm_' + sender, sender));
  for (const sender of [selected, owner, admin]) {
    for (const room of [group, topic]) denied.push(message('om_' + room + sender, sender, room));
  }
  for (const event of denied) await h.inject(event);
  const dm = await h.inject(message('om_allowed', selected));
  const store = ledger();
  await vi.waitFor(async () => expect((await store.get(key(dm.messageId)))?.status).toBe('outbound_sent'), poll);
  expect(h.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual([dm.messageId]);
  expect(JSON.parse(h.reply.mock.calls[0]![0].data.content).zh_cn.content[0][0].text).toBe('ACK-A');
  expect(h.otherSend).not.toHaveBeenCalled();
  expect(h.run).toHaveBeenCalledTimes(1);
  expect(cliCalls().map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read']);
  for (const event of denied) expect(await store.get(key(event.message.message_id))).toBeUndefined();
  expect((await loadRootConfig(configFile()))?.profiles[profile]?.orca).toMatchObject({ session, dmOnly: true });
});

it('requires evidence of an open_id from the same event even when the SDK normalizes a fallback to the allowlisted string', async () => {
  await saveProfile(true);
  const h = await open();
  const store = ledger();
  for (const fallback of ['user_id', 'union_id'] as const) {
    const event = message('om_' + fallback, selected);
    event.sender.sender_id = { [fallback]: selected };
    expect((await h.inject(event)).senderId).toBe(selected);
    expect(await store.get(key(event.message.message_id))).toBeUndefined();
  }
  const mismatch = await normalize(message('om_mismatch', owner), { botIdentity, includeRaw: true });
  await h.deliver({ ...mismatch, senderId: selected });
  expect(await store.get(key(mismatch.messageId))).toBeUndefined();
  const genuine = await h.inject(message('om_open_id', selected));
  await vi.waitFor(async () => expect((await store.get(key(genuine.messageId)))?.status).toBe('outbound_sent'), poll);
  expect(h.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual([genuine.messageId]);
  expect(h.otherSend).not.toHaveBeenCalled();
  expect(h.run).toHaveBeenCalledTimes(1);
});

it('keeps the sender allowlist bound to its application while the old channel is still connected', async () => {
  await saveProfile(true);
  const h = await open();
  const previous = h.controls.profileConfig;
  h.controls.profileConfig = { ...previous, accounts: { app: { ...previous.accounts.app, id: 'cli_other_test_app' } } };
  const dm = await h.inject(message('om_previous_app', selected));
  expect(await ledger().get(key(dm.messageId))).toBeUndefined();
  expect(h.run).not.toHaveBeenCalled();
  expect(h.reply).not.toHaveBeenCalled();
  expect(h.otherSend).not.toHaveBeenCalled();
});

it.each([true, false, undefined])('recovers typed and legacy DMs without changing the evidence on redelivery (dmOnly=%s)', async dmOnly => {
  await saveProfile();
  const first = await open(true);
  const store = ledger();
  const legacy = message('om_old', selected);
  const { chat_id: chatId, message_id: messageId } = legacy.message;
  const { record: original } = await store.recordInbound({
    source: { appId, chatId, messageId, replyToMessageId: messageId, chatType: 'p2p', senderId: selected },
    orcaSessionId: session.slice('orca_session_id:'.length), inboundText: 'tokA', scopeId: chatId,
  });
  const typed = await first.inject(message('om_typed', selected));
  await bridge!.disconnect();
  bridge = undefined;
  await saveProfile(dmOnly);
  const after = await open(true);
  await after.inject(legacy);
  expect(await store.get(original.key)).toEqual(original);
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(async () => expect((await store.get(key(typed.messageId)))?.status).toBe('outbound_sent'), poll);
  const expected = dmOnly ? [typed.messageId] : [messageId, typed.messageId];
  expect(after.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual(expected);
  expect(after.run).toHaveBeenCalledTimes(expected.length);
  expect(after.otherSend).not.toHaveBeenCalled();
  const source = (await store.get(key(typed.messageId)))!.source;
  expect(source).toHaveProperty('senderIdType', 'open_id');
  expect(source).not.toHaveProperty('raw');
  if (dmOnly) expect(await store.get(original.key)).toEqual(original);
});

it.each([undefined, false])('preserves CP4 owner DM and listed group access with dmOnly=%s', async dmOnly => {
  await saveProfile(dmOnly);
  const h = await open();
  await h.inject(message('om_owner_dm', owner));
  await h.inject(message('om_owner_group', owner, group));
  await vi.waitFor(() => expect(h.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual(['om_owner_dm', 'om_owner_group']), poll);
  expect(h.run).toHaveBeenCalledTimes(2);
  expect(h.otherSend).not.toHaveBeenCalled();
  const saved = (await loadRootConfig(configFile()))!.profiles[profile]!.orca!;
  if (dmOnly === false) expect(saved).toHaveProperty('dmOnly', false);
  else expect(saved).not.toHaveProperty('dmOnly');
});

it('rejects a team-mode preferences save before persisting an unusable profile or changing live controls', async () => {
  await saveProfile(true);
  const { controls } = await open();
  const original = readFileSync(configFile(), 'utf8');
  await expect(savePreferencesConfig(controls, {}, true, 'bot-only', 'team')).rejects.toThrow(/dmOnly/);
  expect(readFileSync(configFile(), 'utf8')).toBe(original);
  expect(controls.profileConfig.mode).toBe('personal');
});

it('reopens CP4 group and owner rows with the narrower scope at every recoverable execution or reply stage', async () => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile();
  const before = await open();
  await before.inject(message('om_running', selected, group));
  await vi.waitFor(() => expect(cliCalls()).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  const store = ledger();
  for (const msg of [message('om_verified', selected, topic), message('om_outbound', owner, group),
    message('om_received', selected, group), message('om_owner_dm', owner)]) await before.inject(msg);
  await bridge!.disconnect();
  bridge = undefined;
  for (const id of ['om_verified', 'om_outbound']) {
    const row = (await store.get(key(id)))!;
    const prepared = syntheticOrcaPreparation(row.dispatchToken, session, row.inboundText);
    const requestId = randomUUID();
    await store.prepareSend(row.key, prepared);
    await store.recordSendAccepted(row.key, { ...prepared, requestId, orcaSessionId: row.orcaSessionId!, delivery: 'admitted_submitted' });
    await store.recordVerifiedAnswer(row.key, { text: 'CP4 saved answer', requestId, orcaSessionId: row.orcaSessionId! });
    if (id === 'om_outbound') await store.prepareOutbound(row.key);
  }
  const records = await store.listRecoverable();
  expect(Object.fromEntries(records.map(r => [r.sourceMessageId, r.status]))).toEqual({
    om_running: 'send_accepted', om_verified: 'answer_verified', om_outbound: 'outbound_prepared',
    om_received: 'received', om_owner_dm: 'received',
  });
  expect(before.reply).not.toHaveBeenCalled();
  const priorCalls = cliCalls();
  await saveProfile(true);
  await writeFile(join(tmp.profile, 'resume'), '');
  const after = await open(true);
  // The last received row is an allowed DM command. Its static notice proves
  // the drain passed the older rows without needing to clear their Home fence.
  await after.inject(message('om_drain_end', selected, undefined, '/status'));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(after.reply.mock.calls.some(([r]) => r.path.message_id === 'om_drain_end')).toBe(true), poll);
  expect(after.run).not.toHaveBeenCalled();
  expect(cliCalls()).toEqual(priorCalls);
  expect(after.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual(['om_drain_end']);
  expect(after.otherSend).not.toHaveBeenCalled();
  expect((await store.listRecoverable()).map(bodyRecord)).toEqual(records.map(bodyRecord));
  await vi.waitFor(async () => expect((await store.listRecoverable()).every(r => r.typing?.phase === 'settled')).toBe(true), poll);
});

it('rechecks the live DM-only setting in the outbound claim after an authorized group turn completes', async () => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile(false);
  const h = await open();
  const msg = await h.inject(message('om_change', owner, topic));
  await vi.waitFor(() => expect(cliCalls()).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  await saveProfile(true);
  h.controls.profileConfig = (await loadRootConfig(configFile()))!.profiles[profile]!;
  await writeFile(join(tmp.profile, 'resume'), '');
  const store = ledger();
  await vi.waitFor(async () => expect(['outbound_sent', 'failed_terminal']).toContain((await store.get(key(msg.messageId)))?.status), poll);
  expect(await store.get(key(msg.messageId))).toMatchObject({
    status: 'failed_terminal', terminalFailure: { phase: 'outbound' }, verifiedAnswer: { text: 'ACK-A' },
  });
  expect(h.reply).not.toHaveBeenCalled();
  expect(h.otherSend).not.toHaveBeenCalled();
});

const userB = 'ou_other_human';
function original(id: string, sender: string, chat?: string, text?: string) {
  return { ...message(id, sender, chat, text), app_id: appId };
}

it('cleans the revoked queued group reaction while a different accepted Home wait stays held', async () => {
  await saveProfile(undefined, [group]);
  // The real adapter starts a fake wait process which records entry, then stays
  // inside that single request until bridge shutdown cancels it.
  await writeFile(join(tmp.profile, 'scenario.json'), JSON.stringify({ session, scenario: 'normal', waitDelayMs: 60_000 }));
  const h = await open();
  const a = 'om_held_a', b = 'om_queued_b';
  const foreignId = 'rid_other_app', bId = 'rid_own_b';
  const visible = new Set([foreignId]);
  h.reactions.create.mockImplementation(async req => {
    const id = req.path.message_id === b ? bId : 'rid_own_a';
    visible.add(id);
    return { code: 0, data: { reaction_id: id } };
  });
  h.reactions.delete.mockImplementation(async req => {
    visible.delete(req.path.reaction_id);
    return { code: 0, data: { reaction_id: req.path.reaction_id } };
  });
  await h.inject(original(a, selected));
  await vi.waitFor(() => expect(cliCalls().at(-1)?.verb).toBe('wait'), poll);
  const store = ledger();
  const held = await store.get(key(a));
  expect(held).toMatchObject({ status: 'send_accepted', typing: { phase: 'present' } });
  const calls = cliCalls();
  await h.inject(original(b, userB, group, 'tokB'));
  await vi.waitFor(async () => expect((await store.get(key(b)))?.typing).toMatchObject({ phase: 'present', reactionId: bId }), poll);
  expect(visible.has(bId)).toBe(true);
  h.controls.profileConfig.orca!.mentionGroups = [];
  await h.inject(original('om_denied_after_revoke', userB, group));
  expect(await store.get(key('om_denied_after_revoke'))).toBeUndefined();
  await vi.waitFor(async () => expect(await store.get(key(b))).toMatchObject({
    status: 'received', typing: { phase: 'settled', cleanup: true, reactionId: bId, evidence: 'delete_receipt' },
  }), { ...poll, timeout: 4500 });
  expect(h.reactions.delete.mock.calls).toEqual([[{ path: { message_id: b, reaction_id: bId } }]]);
  expect(visible).toEqual(new Set([foreignId, 'rid_own_a']));
  expect(await store.get(key(a))).toEqual(held);
  expect(cliCalls()).toEqual(calls);
  expect(h.run.mock.calls.map(([r]) => r.prompt)).toEqual(['tokA']);
  expect(h.reply).not.toHaveBeenCalled();
  expect(h.otherSend).not.toHaveBeenCalled();
}, 15_000);

it('adds Typing only for the first authorized ordinary insert while queued; a hung create cannot delay intake or the reply', async () => {
  await saveProfile(undefined, [group]);
  const h = await open(true);
  let late!: (receipt: { code: number; data: { reaction_id: string } }) => void;
  h.reactions.create.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }));
  const event = original('om_queued', userB, group);
  await Promise.all([h.inject(event), h.inject(event)]);
  await h.inject(original('om_denied_dm', userB));
  await h.inject(original('om_denied_room', userB, topic));
  const plain = original('om_plain', userB, group);
  plain.message.mentions = [];
  await h.deliver(await normalize(plain, { botIdentity, includeRaw: true }));
  await h.inject(original('om_command', selected, undefined, '/help'));
  const historical = original('om_historical', selected);
  const source = { appId, chatId: historical.message.chat_id, messageId: 'om_historical',
    replyToMessageId: 'om_historical', chatType: 'p2p' as const, senderId: selected };
  const { record } = await ledger().recordInbound({ source, scopeId: source.chatId, inboundText: 'tokA',
    orcaSessionId: session.slice('orca_session_id:'.length) });
  await ledger().recordRunOutcome(record.key, record.revision, { kind: 'terminal', phase: 'send', reasonCode: 'terminal' });
  await h.inject(historical);
  await vi.waitFor(() => expect(h.reactions.create).toHaveBeenCalledOnce());
  expect(h.reactions.create.mock.calls[0]![0]).toEqual({ path: { message_id: 'om_queued' }, data: { reaction_type: { emoji_type: 'Typing' } } });
  expect(h.run).not.toHaveBeenCalled();
  expect((await ledger().get(key('om_queued')))?.status).toBe('received');
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(async () => expect((await ledger().get(key('om_queued')))?.status).toBe('outbound_sent'), poll);
  expect(h.reactions.delete).not.toHaveBeenCalled();
  late({ code: 0, data: { reaction_id: 'rid_late' } });
  await vi.waitFor(() => expect(h.reactions.delete).toHaveBeenCalledWith({ path: { message_id: 'om_queued', reaction_id: 'rid_late' } }), poll);
  await h.inject(event);
  expect(h.reactions.create).toHaveBeenCalledTimes(1);
  expect(h.reply.mock.calls.filter(([r]) => r.path.message_id === 'om_queued')).toHaveLength(1);
});

it('delivers once when reaction creation fails with an unknown network outcome', async () => {
  await saveProfile(undefined, []);
  const h = await open(true);
  h.reactions.create.mockRejectedValueOnce(Error('transport failed'));
  await h.inject(original('om_add_failure', selected));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(async () => expect((await ledger().get(key('om_add_failure')))?.status).toBe('outbound_sent'), poll);
  expect(h.reactions.create).toHaveBeenCalledOnce();
  expect(h.reactions.delete).not.toHaveBeenCalled();
  expect(h.reply).toHaveBeenCalledOnce();
});

it('recovers an outbound_sent row with a lost delete receipt on restart without sending Orca or the final reply again', async () => {
  await saveProfile(undefined, []);
  const first = await open(true);
  first.reactions.delete.mockRejectedValueOnce(Error('response lost'));
  const msg = await first.inject(original('om_terminal_delete', selected));
  await vi.waitFor(async () => expect((await ledger().get(key(msg.messageId)))?.typing?.phase).toBe('present'));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(async () => {
    const r = await ledger().get(key(msg.messageId));
    expect(r).toMatchObject({ status: 'outbound_sent', typing: { phase: 'remove_unknown', evidence: 'discovery_unresolved' } });
  }, poll);
  await bridge!.disconnect();
  const cut = cliCalls().length;
  const second = await open();
  await second.inject(original(msg.messageId, selected));
  await vi.waitFor(async () => expect((await ledger().get(key(msg.messageId)))?.typing)
    .toMatchObject({ phase: 'settled', evidence: 'listed_absent' }), poll);
  expect(first.reactions.delete).toHaveBeenCalledOnce();
  expect(first.reply).toHaveBeenCalledOnce();
  expect(second.reactions.list).toHaveBeenCalledOnce();
  expect(second.reactions.create).not.toHaveBeenCalled();
  expect(second.reactions.delete).not.toHaveBeenCalled();
  expect(second.run).not.toHaveBeenCalled();
  expect(second.reply).not.toHaveBeenCalled();
  expect(cliCalls().slice(cut)).toEqual([]);
});

it('keeps the absent-field owner exception and switches to strict DMs with zero groups when the list is empty', async () => {
  await saveProfile();
  const legacy = await open(true);
  await legacy.inject(original('om_legacy_owner', owner));
  expect(await ledger().get(key('om_legacy_owner'))).toBeDefined();
  await bridge!.disconnect();
  await saveProfile(false, []);
  const strict = await open(true);
  for (const sender of [selected, userB, owner, admin]) {
    const dm = original('om_dm_' + sender, sender);
    const room = original('om_group_' + sender, sender, group);
    await strict.inject(dm);
    await strict.inject(room);
    expect.soft(Boolean(await ledger().get(key(dm.message.message_id))), dm.message.message_id).toBe(sender === selected);
    expect.soft(await ledger().get(key(room.message.message_id)), room.message.message_id).toBeUndefined();
  }
});

it('admits a listed group or topic direct mention independently of DM membership and legacy mention flags', async () => {
  await saveProfile(undefined, [group, topic]);
  const h = await open(true);
  await saveAccessConfig(h.controls, access => ({ ...access, allowedChats: [], requireMentionInGroup: true,
    chatRequireMention: { [group]: false, [topic]: true } }));
  const dm = original('om_B_before', userB);
  await h.inject(dm);
  expect(await ledger().get(key(dm.message.message_id))).toBeUndefined();
  const listed = await h.inject(original('om_group', userB, group));
  const inTopic = await normalize(original('om_topic', userB, topic), { botIdentity, includeRaw: true });
  await h.deliver({ ...inTopic, mentionedBot: false }); // raw evidence still proves the direct mention
  await h.inject(original('om_B_still_denied', userB));
  expect(await ledger().get(key('om_B_still_denied'))).toBeUndefined();
  await saveAccessConfig(h.controls, access => ({ ...access, allowedUsers: [...access.allowedUsers, userB] }));
  const allowedDm = await h.inject(original('om_B_after', userB));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(h.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual(
    [listed.messageId, inTopic.messageId, allowedDm.messageId]), poll);
  expect(h.reply.mock.calls[1]![0].data).toHaveProperty('reply_in_thread', true);
  expect(h.run.mock.calls.map(([opts]) => opts.orcaCheckpoint?.mode)).toEqual(['new', 'new', 'new']);
  expect(h.otherSend).not.toHaveBeenCalled();
});

it('rejects cross-app, fabricated identity or mention, broadcast, non-human and unlisted group events', async () => {
  await saveProfile(undefined, [group]);
  const h = await open(true);
  await saveAccessConfig(h.controls, access => ({ ...access, requireMentionInGroup: false, chatRequireMention: { [group]: false } }));
  const denied = [
    original('om_unlisted_owner', owner, topic), original('om_unlisted_admin', admin, topic),
    { ...original('om_other_app', selected, group), app_id: 'cli_another' },
    { ...original('om_cross_app_dm', selected), app_id: 'cli_another' }, message('om_no_app', selected),
  ];
  for (const senderType of ['app', 'bot', undefined]) {
    for (const room of [group, undefined]) {
      const event = original('om_type_' + senderType + '_' + room, selected, room);
      event.sender.sender_type = senderType;
      denied.push(event);
    }
  }
  for (const fallback of ['user_id', 'union_id'] as const) {
    const event = original('om_fallback_' + fallback, selected, group);
    event.sender.sender_id = { [fallback]: selected };
    denied.push(event);
  }
  const base = original('om_missing', selected, group).message;
  for (const [id, text, mentions] of [
    ['plain', 'ordinary question', []],
    ['other_bot', '@_user_1 hello', [{ key: '@_user_1', id: { open_id: 'ou_other_bot' } }]],
    ['user_id', '@_user_1 hello', [{ key: '@_user_1', id: { user_id: botIdentity.openId } }]],
    ['all', '@_all hello', [{ key: '@_all', id: { open_id: botIdentity.openId } }]],
    ['all_and_bot', '@_all @_user_1 hello', base.mentions!],
    ['stale_mention', 'no mention in my question', base.mentions!],
    ['other_placeholder', '@_user_10 hello', base.mentions!],
  ] as const) {
    const event = original('om_' + id, selected, group);
    event.message.content = JSON.stringify({ text });
    event.message.mentions = [...mentions];
    denied.push(event);
  }
  for (const event of denied) {
    const normalized = await normalize(event, { botIdentity, includeRaw: true });
    await h.deliver({ ...normalized, mentionedBot: true, senderIsBot: false,
      mentions: [{ key: '@_user_1', openId: botIdentity.openId, isBot: true }] });
    expect.soft(await ledger().get(key(normalized.messageId)), normalized.messageId).toBeUndefined();
  }
  const genuine = await normalize(original('om_inconsistent', selected, group), { botIdentity, includeRaw: true });
  for (const change of [{ chatType: 'p2p' as const }, { chatId: topic }, { senderId: userB },
    { messageId: 'om_substitute' }, { raw: undefined }]) {
    await h.deliver({ ...genuine, ...change });
    expect.soft(await ledger().get(key(change.messageId ?? genuine.messageId))).toBeUndefined();
  }
  expect(await ledger().listRecoverable()).toEqual([]);
  expect(h.run).not.toHaveBeenCalled();
  expect(h.reply).not.toHaveBeenCalled();
});

it('recovers the first strict source, never upgrades older evidence on redelivery, and replies once', async () => {
  await saveProfile(true);
  const first = await open(true);
  const old = original('om_old_dm', selected);
  await first.inject(old);
  const store = ledger();
  const legacyRow = (await store.get(key(old.message.message_id)))!;
  expect(legacyRow.source.senderIdType).toBe('open_id');
  await bridge!.disconnect();
  await saveProfile(undefined, [group]);
  const second = await open(true);
  await second.inject(old);
  expect(bodyRecord((await store.get(legacyRow.key))!)).toEqual(bodyRecord(legacyRow));
  const fresh = original('om_fresh', userB, group);
  await second.inject(fresh);
  await bridge!.disconnect();
  const third = await open(true);
  await third.inject(fresh);
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(third.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual(['om_fresh']), poll);
  await third.inject(fresh);
  await bridge!.disconnect();
  expect(cliCalls().map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read']);
  expect(bodyRecord((await store.get(legacyRow.key))!)).toEqual(bodyRecord(legacyRow));
  expect(await store.get(key('om_fresh'))).toMatchObject({ status: 'outbound_sent', source: {
    original: { appId, chatId: group, chatType: 'group', senderType: 'user', senderOpenId: userB, mentionedOpenId: botIdentity.openId },
  } });
});

it('resumes the exact accepted group request on restart using only wait/read', async () => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile(undefined, [group]);
  const before = await open();
  const msg = await before.inject(original('om_accepted', userB, group));
  await vi.waitFor(() => expect(cliCalls()).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  await bridge!.disconnect();
  const originalReceipt = (await ledger().get(key(msg.messageId)))!.accepted!;
  expect(before.reactions.create).toHaveBeenCalledOnce();
  expect(before.reactions.delete).not.toHaveBeenCalled();
  await writeFile(join(tmp.profile, 'resume'), '');
  const cut = cliCalls().length;
  const after = await open(true);
  await after.inject(original('om_accepted', userB, group));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(async () => expect((await ledger().get(key(msg.messageId)))?.status).toBe('outbound_sent'), poll);
  expect(cliCalls().slice(cut).map(c => c.verb)).toEqual(['wait', 'read']);
  expect(after.run.mock.calls[0]![0].orcaCheckpoint).toMatchObject({ mode: 'resume', accepted: originalReceipt });
  expect(after.reply).toHaveBeenCalledTimes(1);
  expect(after.reactions.create).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(after.reactions.delete).toHaveBeenCalledWith({ path: {
    message_id: msg.messageId, reaction_id: 'rid_' + msg.messageId,
  } }), poll);
  expect(before.reply).not.toHaveBeenCalled();
});

it.each(['group', 'dm'])('prevents the final claim when a %s authorization is revoked during an accepted turn', async kind => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile(undefined, [group]);
  const h = await open();
  const msg = await h.inject(original('om_withdrawn', selected, kind === 'group' ? group : undefined));
  await vi.waitFor(() => expect(cliCalls()).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  const accepted = (await ledger().get(key(msg.messageId)))!.accepted!;
  if (kind === 'dm') await saveAccessConfig(h.controls, access => ({ ...access, allowedUsers: [] }));
  else {
    await saveProfile(undefined, []);
    h.controls.profileConfig = (await loadRootConfig(configFile()))!.profiles[profile]!;
  }
  await writeFile(join(tmp.profile, 'resume'), '');
  await vi.waitFor(async () => expect((await ledger().get(key(msg.messageId)))?.status).toBe('failed_terminal'), poll);
  const row = (await ledger().get(key(msg.messageId)))!;
  expect(row).toMatchObject({ accepted, verifiedAnswer: { requestId: accepted.requestId },
    terminalFailure: { phase: 'outbound', reasonCode: 'authorization_denied' } });
  expect(row.outboundClaim).toBeUndefined();
  expect(row.sentReply).toBeUndefined();
  expect(cliCalls().filter(c => c.verb === 'send')).toHaveLength(1);
  await vi.waitFor(() => expect(h.reactions.delete).toHaveBeenCalledWith({ path: {
    message_id: msg.messageId, reaction_id: 'rid_' + msg.messageId,
  } }), poll);
  expect(h.reply).not.toHaveBeenCalled();
  expect(h.otherSend).not.toHaveBeenCalled();
});

it.each([false, true])('rechecks the group after restart and keeps accepted work with its original evidence (strict intake=%s)', async strictIntake => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile(undefined, strictIntake ? [group] : undefined);
  const before = await open();
  const msg = await before.inject(original('om_previous', selected, group));
  await vi.waitFor(() => expect(cliCalls()).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  await bridge!.disconnect();
  const store = ledger();
  const prior = (await store.get(key(msg.messageId)))!;
  expect(prior.status).toBe('send_accepted');
  await saveProfile(undefined, []); // Revoke the room before the new connection recovers.
  await writeFile(join(tmp.profile, 'resume'), '');
  const cut = cliCalls().length;
  const after = await open(true);
  const command = await after.inject(original('om_end', selected, undefined, '/status'));
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(after.reply.mock.calls.map(([r]) => r.path.message_id)).toEqual([command.messageId]), poll);
  const recovered = (await store.get(prior.key))!;
  if (strictIntake) {
    expect(cliCalls().slice(cut).map(c => c.verb)).toEqual(['wait', 'read']);
    expect(recovered).toMatchObject({ accepted: prior.accepted, status: 'failed_terminal',
      terminalFailure: { phase: 'outbound', reasonCode: 'authorization_denied' } });
  } else {
    expect(cliCalls().slice(cut)).toEqual([]);
    expect(bodyRecord(recovered)).toEqual(bodyRecord(prior));
    await vi.waitFor(async () => expect((await store.get(prior.key))?.typing?.phase).toBe('settled'), poll);
  }
  expect(recovered.sentReply).toBeUndefined();
  expect(recovered.outboundClaim).toBeUndefined();
});

it.each(['strict', 'CP4'] as const)('switches to dmOnly with an already accepted %s group request ahead of an allowed DM', async origin => {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'timeout_until_resume');
  await saveProfile(undefined, origin === 'strict' ? [group] : undefined);
  const first = await open();
  const a = await first.inject(original('om_group_a', origin === 'strict' ? userB : selected, group, 'tokA'));
  await vi.waitFor(() => expect(cliCalls().some(call => call.verb === 'wait' && call.timedOut)).toBe(true), poll);
  await bridge!.disconnect();

  const store = ledger();
  const old = (await store.get(key(a.messageId)))!;
  expect(old.status).toBe('send_accepted');
  expect(Boolean(old.source.original)).toBe(origin === 'strict');
  const oldId = old.accepted!.requestId;
  expect(cliCalls().filter(call => call.verb === 'send').map(call => call.requestId)).toEqual([oldId]);
  const lock = join(tmp.root, '.lark-channel', 'registry', 'locks', 'orca-ask', old.orcaSessionId + '.lock');
  expect((await lstat(lock)).isSymbolicLink()).toBe(true);

  await saveProfile(true);
  await writeFile(join(tmp.profile, 'resume'), '');
  const cut = cliCalls().length;
  const after = await open(true);
  await after.inject(original(a.messageId, old.source.senderId!, group, 'tokA')); // redelivery cannot upgrade the old row
  const b = await after.inject(original('om_dm_b', selected, undefined, 'tokB'));
  await bridge!.activateOrcaDispatch!();
  // CP4's second local attempt proves it encountered the same fence on retry.
  // A strict-origin resume and B's new turn also account for two local attempts.
  await vi.waitFor(() => expect(after.run.mock.calls.length).toBeGreaterThanOrEqual(2), poll);
  if (origin === 'CP4') {
    await bridge!.disconnect();
    expect(after.run.mock.calls.every(([opts]) => opts.prompt === 'tokB' && opts.orcaCheckpoint?.mode === 'new')).toBe(true);
    expect(bodyRecord((await store.get(old.key))!)).toEqual(bodyRecord(old));
    expect((await store.get(old.key))?.typing?.phase).toBe('settled');
    expect((await store.get(key(b.messageId)))?.status).toBe('received');
    expect((await lstat(lock)).isSymbolicLink()).toBe(true);
    expect(cliCalls().slice(cut)).toEqual([]);
    expect(after.reply).not.toHaveBeenCalled();
    return;
  }

  const completedA = (await store.get(old.key))!;
  expect(completedA).toMatchObject({ status: 'failed_terminal', revision: old.revision + 3,
    source: old.source, accepted: old.accepted, verifiedAnswer: { requestId: oldId, text: 'ACK-A' },
    terminalFailure: { phase: 'outbound', reasonCode: 'authorization_denied' } });
  // Exactly verify, prepare outbound, deny. A persisted outbound claim would require another revision.
  expect(completedA.outboundClaim).toBeUndefined();
  expect(completedA.sentReply).toBeUndefined();
  await vi.waitFor(async () => expect((await store.get(key(b.messageId)))?.status).toBe('outbound_sent'), poll);
  const completedB = (await store.get(key(b.messageId)))!;
  const newId = completedB.accepted!.requestId;
  expect(newId).not.toBe(oldId);
  expect(completedB).toMatchObject({ orcaSessionId: old.orcaSessionId, verifiedAnswer: { requestId: newId, text: 'ACK-B' },
    sentReply: { feishuMessageId: 'om_out_' + b.messageId } });
  const trace = cliCalls().slice(cut).map(call => [call.verb, call.requestId]);
  expect(trace).toEqual([['wait', oldId], ['read', undefined], ['read', undefined], ['send', newId], ['wait', newId], ['read', undefined]]);
  expect(after.run.mock.calls.map(([o]) => o.orcaCheckpoint?.mode)).toEqual(['resume', 'new']);
  expect(after.reply.mock.calls.map(([r]) => [r.path.message_id, JSON.parse(r.data.content).zh_cn.content[0][0].text]))
    .toEqual([[b.messageId, 'ACK-B']]);
  expect(first.reply).not.toHaveBeenCalled();
  expect(after.otherSend).not.toHaveBeenCalled();
  await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  console.info('dmOnly recovery', { oldId, newId, a: completedA.status, b: completedB.sentReply!.feishuMessageId });
});

it('switches to dmOnly after a strict group beforeSend is persisted and before Orca submission', async () => {
  await saveProfile(undefined, [group]);
  const store = ledger();
  const create = ledgerModule.createOrcaMessageLedger;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const factory = vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
    const dispatcherLedger = create(options);
    const prepare = dispatcherLedger.prepareSend;
    vi.spyOn(dispatcherLedger, 'prepareSend').mockImplementationOnce(async (...args) => {
      const prepared = await prepare(...args);
      await hold;
      return prepared;
    });
    return dispatcherLedger;
  });
  try {
    const h = await open();
    const a = await h.inject(original('om_before_send', userB, group, 'tokA'));
    await vi.waitFor(async () => expect((await store.get(key(a.messageId)))?.status).toBe('send_prepared'), poll);
    await saveProfile(true);
    h.controls.profileConfig = (await loadRootConfig(configFile()))!.profiles[profile]!;
    release();
    await vi.waitFor(async () => expect((await store.get(key(a.messageId)))?.status).not.toBe('send_prepared'), poll);
    expect(cliCalls().map(call => call.verb)).toEqual(['read']);
    const row = (await store.get(key(a.messageId)))!;
    expect(row).toMatchObject({ status: 'received', lastOutcome: { phase: 'send', kind: 'proven_not_sent' } });
    expect(row.accepted).toBeUndefined();
    expect(row.outboundClaim).toBeUndefined();
    expect(row.sentReply).toBeUndefined();
    expect(h.reply).not.toHaveBeenCalled();
  } finally {
    release();
    factory.mockRestore();
  }
});

it('switches to dmOnly after a permitted strict-origin claim and rechecks before the HTTP reply', async () => {
  await saveProfile(undefined, [group]);
  const store = ledger();
  const create = ledgerModule.createOrcaMessageLedger;
  let controls: Controls;
  const factory = vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
    const dispatcherLedger = create(options);
    const claim = dispatcherLedger.withOutboundClaim;
    dispatcherLedger.withOutboundClaim = (key, owner, attempt, allowed) => claim(key, owner, async lease => {
      expect(lease.record.status).toBe('outbound_claimed');
      await saveProfile(true);
      controls.profileConfig = (await loadRootConfig(configFile()))!.profiles[profile]!;
      return attempt(lease);
    }, allowed);
    return dispatcherLedger;
  });
  try {
    const h = await open();
    controls = h.controls;
    const a = await h.inject(original('om_claimed', userB, group));
    await vi.waitFor(async () => expect((await store.get(key(a.messageId)))?.status).toBe('failed_terminal'), poll);
    const row = (await store.get(key(a.messageId)))!;
    expect(row.terminalFailure).toMatchObject({ phase: 'outbound', reasonCode: 'authorization_denied' });
    expect(row.outboundClaim).toBeUndefined();
    expect(row.sentReply).toBeUndefined();
    expect(h.reply).not.toHaveBeenCalled();
  } finally { factory.mockRestore(); }
});
