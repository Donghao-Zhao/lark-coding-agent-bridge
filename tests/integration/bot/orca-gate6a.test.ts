import { LarkChannel, normalize, type EventMap, type LarkChannelOptions, type RawMessageEvent, type RejectEvent } from '@larksuite/channel';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { createTmpProfile } from '../../helpers/tmp-profile';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async original => ({
  ...await original<typeof import('@larksuite/channel')>(), createLarkChannel,
}));

const appId = 'cli_gate6a_test';
const bot = { openId: 'ou_gate6a_bot', name: 'bot' };
const owner = 'ou_gate6a_owner', admin = 'ou_gate6a_admin';
const b = 'ou_gate6a_b', allowed = 'ou_gate6a_allowed', outsider = 'ou_gate6a_outsider';
const listed = 'oc_gate6a_listed', other = 'oc_gate6a_other';
const session = 'orca_session_id:gate6a_synthetic';
const checkout = process.cwd();
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
let bridge: BridgeChannel | undefined;

beforeEach(async () => {
  tmp = await createTmpProfile('orca-gate6a-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  vi.stubEnv('LARK_CHANNEL_HOME', join(tmp.root, 'bridge'));
  vi.stubEnv('CP4_FAKE_ORCA_DIR', tmp.profile);
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'normal');
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  // The child runs Node with the fixture's "agent" wrapper in this directory.
  await Promise.all([
    writeCp4OrcaAgent(tmp.root),
    writeFile(join(tmp.profile, 'scenario.json'), JSON.stringify({ session, scenario: 'normal' })),
    writeFile(join(tmp.profile, 'receipts.json'), '{}'),
    writeFile(join(tmp.profile, 'history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }])),
  ]);
  process.chdir(tmp.root);
});

async function stop() {
  await bridge?.disconnect();
  bridge = undefined;
}
afterEach(async () => {
  try { await stop(); } finally {
    process.chdir(checkout);
    vi.unstubAllEnvs();
    createLarkChannel.mockReset();
    await tmp.cleanup();
  }
});

type Mention = 'direct' | 'plain' | 'literal' | 'all';
function event(id: string, sender: string, group?: string, mention: Mention = 'plain', token = 'tokA', senderType = 'user'): RawMessageEvent {
  const mentions = mention === 'direct' ? [{ key: '@_user_1', id: { open_id: bot.openId }, name: bot.name }]
    : mention === 'all' ? [{ key: '@_all', id: {}, name: '所有人' }] : [];
  const prefix = { direct: '@_user_1 ', plain: '', literal: '@bot ', all: '@_all ' }[mention];
  return {
    sender: { sender_id: { open_id: sender }, sender_type: senderType },
    message: {
      message_id: id, chat_id: group ?? 'oc_dm_' + sender, chat_type: group ? 'group' : 'p2p',
      message_type: 'text', create_time: String(Date.now()), content: JSON.stringify({ text: prefix + token }), mentions,
    },
  };
}

interface Reply {
  path: { message_id: string };
  data: { uuid: string; msg_type: string; content: string };
}
function offlineChannel(options: LarkChannelOptions) {
  const unexpectedHttp: string[] = [];
  const refuse = (url = ''): never => { unexpectedHttp.push(url); throw Error('Unexpected fixture HTTP: ' + url); };
  // Webhook mode installs the same receive_v1 handler without opening a socket.
  // Only fixture identity discovery has an HTTP response. No network transport exists.
  const http = {
    async request({ url }: { url?: string }) {
      if (url?.endsWith('/open-apis/bot/v3/info')) return { bot: { open_id: bot.openId, app_name: bot.name } };
      return refuse(url);
    },
    async post(url: string) {
      if (url.endsWith('/tenant_access_token/internal')) return { tenant_access_token: 'fixture', expire: 7200 };
      return refuse(url);
    },
    get: refuse, put: refuse, delete: refuse, head: refuse, options: refuse, patch: refuse,
  };
  const sdk = new LarkChannel({ ...options, transport: 'webhook', httpInstance: http as LarkChannelOptions['httpInstance'] });
  // SDK 0.6.1 exposes no public raw-input method. This is the same dispatcher.invoke
  // entry point and needCheck setting used by its trusted WebSocket transport.
  const { dispatcher } = sdk as unknown as {
    dispatcher: { invoke(envelope: unknown, opts: { needCheck: false }): Promise<unknown> };
  };
  const intake = new Map<string, Promise<void>>();
  const rejected: RejectEvent[] = [];
  const reply = vi.fn(async (req: Reply) => ({ code: 0, data: { message_id: 'om_out_' + req.path.message_id } }));
  const send = vi.fn(), stream = vi.fn(), create = vi.fn();
  const channel = {
    get botIdentity() { return sdk.botIdentity; },
    connect: () => sdk.connect(), disconnect: () => sdk.disconnect(),
    on(handlers: Partial<EventMap>) {
      return sdk.on({ ...handlers,
        message(msg) {
          const done = Promise.resolve(handlers.message!(msg));
          intake.set(msg.messageId, done);
          return done;
        },
        reject(evt) { rejected.push(evt); handlers.reject?.(evt); },
      });
    },
    getAppInfo: async () => ({ ownerId: owner }), listChats: async () => [],
    getChatMode: async (chatId: string) => [listed, other].includes(chatId) ? 'group' : 'p2p',
    fetchRawMessage: async () => [], getConnectionStatus: () => ({ state: 'connected' }),
    send, stream, rawClient: { im: { v1: { message: { reply, create } } } },
  };
  const inputs: Array<{ id: string; senderType?: string; mentionedBot: boolean; mentionAll: boolean; delivery: string }> = [];
  async function inject(raw: RawMessageEvent) {
    const id = raw.message.message_id;
    const header = { event_type: 'im.message.receive_v1', event_id: 'ev_' + id, app_id: appId };
    await dispatcher.invoke({ schema: '2.0', header, event: raw }, { needCheck: false });
    await vi.waitFor(() => expect(intake.has(id) || rejected.some(r => r.messageId === id)).toBe(true));
    await intake.get(id);
    const reason = rejected.find(r => r.messageId === id)?.reason;
    // Also inspect the public normalizer's result for events rejected before the bridge.
    const msg = await normalize(raw, { botIdentity: sdk.getBotIdentity(), includeRaw: options.includeRawEvent });
    inputs.push({ id, senderType: msg.senderType, mentionedBot: msg.mentionedBot, mentionAll: msg.mentionAll,
      delivery: reason ?? 'bridge' });
    return { msg, reason };
  }
  return { channel, inject, inputs, reply, send, stream, create, unexpectedHttp };
}

async function open(allowedUsers = [allowed], strict = true) {
  const base = createDefaultProfileConfig({
    agentKind: 'orca', mode: 'personal', orca: { session, timeoutMs: 6000 },
    accounts: { app: { id: appId, tenant: 'feishu', secret: 'synthetic-gate6a' } },
    access: { allowedUsers, allowedChats: [], admins: [admin], requireMentionInGroup: true },
  });
  // Attach after normalization so the identical test can also exercise the old binary.
  const cfg = { ...base, orca: { ...base.orca!, ...(strict ? { mentionGroups: [listed] } : {}) } };
  cfg.workspaces.default = tmp.workspace;
  const paths = resolveAppPaths({ profile: 'gate6a' });
  await mkdir(paths.profileDir, { recursive: true });
  const controls: Controls = { cfg, profileConfig: cfg, profile: paths.profile, configPath: paths.configFile,
    processId: 'gate6a', botOwnerId: owner, ownerRefreshState: 'unknown',
    async refreshOwner() {}, async exit() {}, async restart() {} };
  let h!: ReturnType<typeof offlineChannel>;
  createLarkChannel.mockImplementationOnce((options: LarkChannelOptions) => {
    h = offlineChannel(options);
    return h.channel;
  });
  bridge = await startChannel({ cfg, controls, appPaths: paths, agent: createRuntimeAgent(cfg, paths),
    sessions: new SessionStore(paths.sessionsFile), workspaces: new WorkspaceStore(paths.workspacesFile) });
  expect(controls).toMatchObject({ botOwnerId: owner, ownerRefreshState: 'ok' });
  return h;
}

type Harness = Awaited<ReturnType<typeof open>>;
type Expected = [id: string, token: string, answer: string];
interface CliCall { verb: string; prompt?: string; session?: string; invalid?: boolean }
function cliCalls(): CliCall[] {
  const file = join(tmp.profile, 'calls.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}

async function check(h: Harness, expected: Expected[] = []) {
  // Intake completion precedes async Home dispatch. Wait for expected replies,
  // then observe through the 600 ms batch window and 1 s dispatcher retry window.
  const deadline = Date.now() + 3500;
  while (h.reply.mock.calls.length < expected.length && Date.now() < deadline) await delay(25);
  await delay(1250);
  const cli = cliCalls();
  const sends = cli.filter(c => c.verb === 'send');
  const replies = h.reply.mock.calls.map(([{ path, data }]) => ({
    id: path.message_id, uuid: data.uuid, type: data.msg_type, body: JSON.parse(data.content),
  }));
  const fallback = { send: h.send.mock.calls.length, stream: h.stream.mock.calls.length, create: h.create.mock.calls.length };
  console.info('GATE6A ' + JSON.stringify({ inputs: h.inputs, cli: cli.map(c => c.verb),
    sends: sends.length, replies, fallback, unexpectedHttp: h.unexpectedHttp }));
  expect(h.unexpectedHttp).toEqual([]);
  expect(fallback).toEqual({ send: 0, stream: 0, create: 0 });
  if (!expected.length) expect.soft(cli, 'all Orca CLI calls').toEqual([]);
  expect.soft(cli.some(c => c.invalid)).toBe(false);
  expect.soft(sends).toHaveLength(expected.length);
  for (const call of sends) expect.soft(call.session).toBe(session);
  expect.soft(replies).toHaveLength(expected.length);
  for (const [id, token, answer] of expected) {
    expect.soft(sends.filter(c => c.prompt?.includes(token)), 'Orca send for ' + token).toHaveLength(1);
    const post = { zh_cn: { title: '', content: [[{ tag: 'md', text: answer }]] } };
    expect.soft(replies.filter(r => r.id === id), 'reply to ' + id).toEqual([
      { id, uuid: expect.stringMatching(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i), type: 'post', body: post },
    ]);
  }
  expect.soft(new Set(replies.map(r => r.uuid)).size).toBe(replies.length);
}

describe('Gate 6A', { timeout: 15000 }, () => {
  it('01 strict: unlisted B directly mentions the bot in a listed group', async () => {
    const h = await open();
    const { msg } = await h.inject(event('om_01', b, listed, 'direct'));
    expect(msg.mentionedBot).toBe(true);
    expect(msg.mentions).toContainEqual(expect.objectContaining({ openId: bot.openId, isBot: true }));
    await check(h, [['om_01', 'tokA', 'ACK-A']]);
  });
  it('02 strict: denies the same B in a DM', async () => {
    const h = await open();
    await h.inject(event('om_02', b));
    await check(h);
  });
  it('03 strict: a fresh bridge admits a new DM after adding B to allowedUsers', async () => {
    const first = await open();
    await first.inject(event('om_03_before', b));
    await check(first);
    await stop();
    const next = await open([allowed, b]);
    await next.inject(event('om_03_after', b, undefined, 'plain', 'tokB'));
    await check(next, [['om_03_after', 'tokB', 'ACK-B']]);
  });
  it.each([['04', 'owner', owner], ['05', 'admin', admin], ['06', 'ordinary sender', outsider]] as const)(
    '%s strict: an unlisted group denies %s even with a direct mention', async (n, _role, sender) => {
      const h = await open();
      await h.inject(event('om_' + n, sender, other, 'direct'));
      await check(h);
    });
  it.each([['07', 'plain'], ['08', 'literal']] as const)(
    '%s strict: listed group ignores %s text without a bot mention', async (n, kind) => {
      const h = await open();
      const { msg } = await h.inject(event('om_' + n, b, listed, kind));
      expect(msg.mentionedBot).toBe(false);
      expect(msg.mentions.some(m => m.openId === bot.openId)).toBe(false);
      if (kind === 'literal') expect(msg.content).toContain('@bot');
      await check(h);
    });
  it('09 strict: listed group and allowed DM replies keep their respective source and body', async () => {
    const h = await open();
    await h.inject(event('om_09_group', b, listed, 'direct', 'tokA'));
    await h.inject(event('om_09_dm', allowed, undefined, 'plain', 'tokB'));
    await check(h, [['om_09_group', 'tokA', 'ACK-A'], ['om_09_dm', 'tokB', 'ACK-B']]);
  });
  it('10 strict: denies an unrelated outsider DM', async () => {
    const h = await open();
    await h.inject(event('om_10', outsider));
    await check(h);
  });
  it('11 strict: the real SDK policy rejects @all before bridge intake', async () => {
    const h = await open();
    const { msg, reason } = await h.inject(event('om_11', b, listed, 'all'));
    expect(msg).toMatchObject({ mentionAll: true, mentionedBot: false });
    expect(reason).toBe('mention_all_blocked');
    await check(h);
  });
  it.each([['12', 'bot'], ['13', 'app']] as const)(
    '%s strict: listed group rejects a direct mention from sender_type=%s', async (n, kind) => {
      const h = await open();
      const { msg } = await h.inject(event('om_' + n, 'ou_gate6a_other_' + kind, listed, 'direct', 'tokA', kind));
      expect(msg).toMatchObject({ mentionedBot: true, senderType: kind, senderIsBot: kind === 'bot' });
      await check(h);
    });
  it.each([['14', 'owner', owner], ['15', 'admin', admin]] as const)(
    '%s legacy: absent mentionGroups preserves %s group access', async (n, _role, sender) => {
      const h = await open([allowed], false);
      const id = 'om_' + n;
      await h.inject(event(id, sender, other, 'direct'));
      await check(h, [[id, 'tokA', 'ACK-A']]);
    });
});
