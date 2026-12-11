import type { NormalizedMessage } from '@larksuite/channel';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../../src/agent/types';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import * as ledgerModule from '../../../src/bot/orca-ledger';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { Supervisor } from '../../../src/runtime/supervisor';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';
import { createTmpProfile } from '../../helpers/tmp-profile';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async (original) => ({
  ...(await original<typeof import('@larksuite/channel')>()), createLarkChannel,
}));

let bridge: BridgeChannel | undefined;
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
afterEach(async () => {
  await bridge?.disconnect();
  await tmp?.cleanup();
  bridge = undefined;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function harness(deferOrcaDispatch = false) {
  tmp = await createTmpProfile('orca-intake-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  const paths = resolveAppPaths({ rootDir: tmp.root, profile: 'synthetic' });
  const cfg = createDefaultProfileConfig({
    agentKind: 'orca', orca: { session: 'orca_session_id:synthetictarget' },
    accounts: { app: { id: 'cli_test', secret: 'synthetic', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_reader'] },
  });
  cfg.workspaces.default = tmp.workspace;
  const agent = new FakeAgentAdapter({ id: 'orca', events: [] });
  const handlers = {} as { message(msg: NormalizedMessage): Promise<void> };
  const reply = vi.fn(async (_: { path: { message_id: string }; data: { reply_in_thread?: boolean; content: string } }) =>
    ({ code: 0, data: { message_id: 'om_receipt' } }));
  const send = vi.fn(async () => ({ messageId: 'om_other' }));
  const sdk = {
    rawClient: { im: { v1: { message: { reply } } } }, botIdentity: { openId: 'ou_bot' },
    on(next: typeof handlers) { Object.assign(handlers, next); },
    async connect() {}, async disconnect() {}, async listChats() { return []; },
    getChatMode: vi.fn(async () => 'p2p'), fetchRawMessage: vi.fn(async (_id: string): Promise<{ thread_id?: string }[]> => []),
    async getAppInfo() { return { ownerId: 'ou_reader' }; },
    send, async stream() {},
  };
  createLarkChannel.mockReturnValue(sdk);
  const sessions = new SessionStore(paths.sessionsFile);
  bridge = await startChannel({ cfg, agent, sessions, workspaces: new WorkspaceStore(paths.workspacesFile),
    appPaths: paths, deferOrcaDispatch, controls: { profileConfig: cfg, cfg, configPath: paths.configFile, profile: paths.profile,
      ownerRefreshState: 'unknown', processId: 'synthetic', async refreshOwner() {}, async restart() {}, async exit() {} },
  });
  const emit = (id: string, content: string, patch: Partial<NormalizedMessage> = {}) => handlers.message({
    messageId: id, chatId: 'oc_example', chatType: 'p2p', content, rawContentType: 'text',
    senderId: 'ou_reader', mentionedBot: false, mentionAll: false, mentions: [], resources: [], createTime: Date.now(), ...patch,
  });
  return { emit, reply, send, agent, sdk, cfg, paths };
}

function answerQuestions(agent: FakeAgentAdapter) {
  const original = agent.run.bind(agent);
  vi.spyOn(agent, 'run').mockImplementation(opts => {
    const run = original(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'new') throw new Error('test expected a new request');
    return Object.assign(run, { events: (async function* (): AsyncGenerator<AgentEvent> {
      const prepared = syntheticOrcaPreparation(cp.dispatchToken, 'orca_session_id:synthetictarget', opts.prompt);
      await cp.beforeSend(prepared);
      await cp.claimSend?.(prepared.nonce);
      const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: 'synthetictarget', delivery: 'admitted_submitted' as const };
      await cp.onAccepted(accepted);
      await cp.onVerified({ text: 'synthetic answer', requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId });
      yield { type: 'final_text', content: 'synthetic answer' };
      yield { type: 'done', terminationReason: 'normal' };
    })() });
  });
}

it.each([['topic', 'omt_found', true], ['topic', undefined, true], ['group', 'omt_actual', true], ['group', undefined, false]] as const)(
  'preserves %s routing when the raw thread lookup returns %s', async (mode, threadId, inThread) => {
    const h = await harness();
    h.sdk.getChatMode.mockResolvedValue(mode);
    h.sdk.fetchRawMessage.mockResolvedValue(threadId ? [{ thread_id: threadId }] : []);
    answerQuestions(h.agent);
    await h.emit('om_original', 'topic question', { chatType: 'group', mentionedBot: true });
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
    const input = h.reply.mock.calls[0]![0];
    expect(input.path.message_id).toBe('om_original');
    expect(input.data.reply_in_thread === true).toBe(inThread);
    expect(JSON.parse(input.data.content).zh_cn.content[0][0].text).toBe('synthetic answer');
    expect(h.sdk.fetchRawMessage.mock.calls).toEqual([['om_original']]);
    expect(h.send).not.toHaveBeenCalled();
  });

it('does not probe a group message until the sender passes the access and mention gates', async () => {
  const h = await harness();
  h.sdk.getChatMode.mockResolvedValue('topic');
  await h.emit('om_denied', 'not admitted', { chatType: 'group', senderId: 'ou_other', mentionedBot: true });
  expect(h.sdk.fetchRawMessage).not.toHaveBeenCalled();
  expect(h.agent.runs).toHaveLength(0);
});

it('requires both a personally permitted sender and a listed group for a scoped personal Orca profile', async () => {
  const h = await harness();
  h.cfg.access.allowedChats = ['oc_allowed'];
  h.cfg.access.allowedUsers = ['ou_selected'];
  h.sdk.getChatMode.mockResolvedValue('group');
  answerQuestions(h.agent);
  const group = { chatType: 'group' as const, mentionedBot: true };
  await h.emit('om_stranger', 'stranger in allowed group', { ...group, chatId: 'oc_allowed', senderId: 'ou_stranger' });
  await h.emit('om_owner_elsewhere', 'owner outside', { ...group, chatId: 'oc_other', senderId: 'ou_reader' });
  await h.emit('om_selected_elsewhere', 'permitted user outside', { ...group, chatId: 'oc_other', senderId: 'ou_selected' });
  await h.emit('om_positive', 'allowed', { ...group, chatId: 'oc_allowed', senderId: 'ou_selected' });
  await vi.waitFor(() => expect(h.reply.mock.calls.some(([m]) => m.path.message_id === 'om_positive')).toBe(true));
  expect(h.agent.runOptions.map(o => o.prompt)).toEqual(['allowed']);
  expect(h.reply.mock.calls.map(([m]) => m.path.message_id)).toEqual(['om_positive']);
});

it('rechecks the same personal sender restriction before recovery and keeps team access open', async () => {
  const h = await harness(true);
  h.cfg.access.allowedChats = ['oc_scope'];
  h.cfg.access.allowedUsers = ['ou_former'];
  h.sdk.getChatMode.mockResolvedValue('group');
  answerQuestions(h.agent);
  const group = { chatType: 'group' as const, mentionedBot: true, chatId: 'oc_scope' };
  await h.emit('om_revoked', 'revoked', { ...group, senderId: 'ou_former' });
  h.cfg.access.allowedUsers = [];
  await h.emit('om_allowed_owner', 'still allowed', { ...group, senderId: 'ou_reader' });
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(h.reply.mock.calls.some(([m]) => m.path.message_id === 'om_allowed_owner')).toBe(true));
  expect(h.agent.runOptions.map(o => o.prompt)).toEqual(['still allowed']);
  h.cfg.mode = 'team';
  await h.emit('om_team', 'team message', { ...group, chatId: 'oc_other', senderId: 'ou_team' });
  await vi.waitFor(() => expect(h.reply.mock.calls.map(([m]) => m.path.message_id)).toEqual(['om_allowed_owner', 'om_team']));
});

it('keeps the first delivered reply target when a redelivery reveals different topic metadata', async () => {
  const h = await harness();
  h.sdk.getChatMode.mockResolvedValue('group');
  answerQuestions(h.agent);
  await h.emit('om_immutable', 'question', { chatType: 'group', mentionedBot: true });
  await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
  h.sdk.fetchRawMessage.mockResolvedValue([{thread_id: 'omt_later'}]);
  await h.emit('om_immutable', 'question', { chatType: 'group', mentionedBot: true });
  await bridge!.disconnect();
  bridge = undefined;
  expect(h.agent.runs).toHaveLength(1);
  expect(h.reply.mock.calls[0]![0].data.reply_in_thread).toBeUndefined();
  expect(h.reply).toHaveBeenCalledTimes(1);
});

it('keeps an admitted input across a transient recordInbound failure without another SDK delivery', async () => {
  const make = ledgerModule.createOrcaMessageLedger;
  let calls = 0;
  vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementation(opts => {
    const ledger = make(opts);
    const persist = ledger.recordInbound;
    vi.spyOn(ledger, 'recordInbound').mockImplementation(input => {
      if (++calls === 1) throw new Error('orca_ledger_storage');
      return persist(input);
    });
    return ledger;
  });
  const h = await harness();
  answerQuestions(h.agent);
  await h.emit('om_storage', 'one observed input');
  await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
  expect(calls).toBe(2);
  expect(h.agent.runs).toHaveLength(1);
});

it('rejects a persistently unwritten input and then admits later messages', async () => {
  const make = ledgerModule.createOrcaMessageLedger;
  let failures = 0;
  vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementation(opts => {
    const ledger = make(opts);
    const persist = ledger.recordInbound;
    vi.spyOn(ledger, 'recordInbound').mockImplementation(input => {
      if (input.source.messageId === 'om_unwritten') { failures++; throw new Error('orca_ledger_storage'); }
      return persist(input);
    });
    return ledger;
  });
  const h = await harness();
  answerQuestions(h.agent);
  await expect(h.emit('om_unwritten', 'private input')).rejects.toThrow('orca-intake-failed');
  expect(failures).toBeGreaterThan(1);
  expect(failures).toBeLessThan(6);
  await h.emit('om_next', 'independent');
  await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
  expect(h.reply.mock.calls[0]![0].path.message_id).toBe('om_next');
});

it('resumes replacement dispatch after a transient scan failure in a supervisor reconnect', async () => {
  const h = await harness();
  await bridge!.disconnect();
  bridge = undefined;
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath); // only --version is probed by the supervisor
  vi.stubEnv('CP4_SYNTHETIC_APP_SECRET', 'synthetic');
  h.cfg.accounts.app.secret = '${CP4_SYNTHETIC_APP_SECRET}';
  await saveRootConfig(createRootConfig(h.paths.profile, h.cfg), h.paths.configFile);
  const makeLedger = ledgerModule.createOrcaMessageLedger;
  let failScan = false;
  const order: string[] = [];
  let finishWrite!: () => void;
  const writeBarrier = new Promise<void>(resolve => { finishWrite = resolve; });
  vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementation(opts => {
    const ledger = makeLedger(opts);
    const persist = ledger.recordInbound;
    vi.spyOn(ledger, 'recordInbound').mockImplementation(async input => {
      if (input.source.messageId !== 'om_old_overlap') return persist(input);
      order.push('old-write-start');
      await writeBarrier;
      const result = await persist(input);
      order.push('old-write-durable');
      return result;
    });
    if (failScan) vi.spyOn(ledger, 'listRecoverable').mockImplementationOnce(async () => {
      order.push('replacement-scan');
      throw new Error('synthetic transient scan failure');
    });
    return ledger;
  });
  answerQuestions(h.agent);
  let oldReceive: ((msg: NormalizedMessage) => Promise<void>) | undefined;
  let oldInput: Promise<void> | undefined;
  const attach = h.sdk.on;
  h.sdk.on = handlers => { oldReceive ??= handlers.message; attach(handlers); };
  let deliverDuringClose = true;
  h.sdk.disconnect = async () => {
    if (!deliverDuringClose) return;
    deliverDuringClose = false;
    // The SDK dispatches handlers without awaiting them. This callback arrives
    // before disconnect resolves and its durable write can finish afterwards.
    oldInput = oldReceive!({ messageId: 'om_old_overlap', chatId: 'oc_example', chatType: 'p2p',
      senderId: 'ou_reader', content: 'still on old connection', rawContentType: 'text', resources: [],
      mentions: [], mentionAll: false, mentionedBot: false, createTime: Date.now() });
  };
  const supervisor = new Supervisor({ rootDir: h.paths.rootDir, configPath: h.paths.configFile, runPreflight: false,
    startChannelFn: async deps => {
      const channel = await startChannel({ ...deps, agent: h.agent });
      if (deps.deferOrcaDispatch) await h.emit('om_overlap', 'during handoff');
      return channel;
    },
  });
  try {
    await supervisor.startProfile(h.paths.profile);
    failScan = true;
    const restarting = supervisor.restartProfile(h.paths.profile);
    await vi.waitFor(() => expect(order).toEqual(['old-write-start']));
    finishWrite();
    await restarting;
    expect(order).toEqual(['old-write-start', 'old-write-durable', 'replacement-scan']);
    await oldInput;
    await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(2), { timeout: 3500 });
    expect(h.reply.mock.calls.map(([m]) => m.path.message_id).sort()).toEqual(['om_old_overlap', 'om_overlap']);
  } finally {
    finishWrite();
    await supervisor.shutdown();
  }
});

it('passes the first individual text verbatim to the Orca adapter inside the debounce window', async () => {
  const h = await harness();
  await h.emit('om_a', 'first synthetic message');
  await h.emit('om_b', 'second synthetic message');
  await vi.waitFor(() => expect(h.agent.runOptions[0]?.prompt).toBe('first synthetic message'), { timeout: 1600 });
});

it('keeps provider-specific /new out of the legacy session and card flow', async () => {
  const h = await harness();
  await h.emit('om_command', '/new');
  await h.emit('om_command', '/new');
  await vi.waitFor(() => expect(h.reply).toHaveBeenCalledTimes(1));
  expect(h.send).not.toHaveBeenCalled();
  expect(h.agent.runs).toHaveLength(0);
});

it('persists intake on a replacement connection before dispatching after its predecessor stops', async () => {
  const h = await harness(true);
  await h.emit('om_during_reconnect', 'queued on new connection');
  expect(h.agent.runs).toHaveLength(0);
  expect(bridge?.activateOrcaDispatch).toBeTypeOf('function');
  await bridge!.activateOrcaDispatch!();
  await vi.waitFor(() => expect(h.agent.runOptions[0]?.prompt).toBe('queued on new connection'));
});
