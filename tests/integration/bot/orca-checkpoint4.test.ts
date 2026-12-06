import type { NormalizedMessage } from '@larksuite/channel';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { startChannel } from '../../../src/bot/channel.js';
import { resolveAppPaths } from '../../../src/config/app-paths.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const sdk = vi.hoisted(() => ({ channel: undefined as ReturnType<typeof fakeChannel> | undefined }));
vi.mock('@larksuite/channel', async importOriginal => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => {
    if (!sdk.channel) throw Error('CP4 fake SDK not initialized');
    return sdk.channel;
  },
}));

// In the first C10 process, stop returning to the caller at one durable boundary.
// The parent reads the real file independently, then kills that process.
vi.mock('../../../src/bot/orca-ledger.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/bot/orca-ledger.js')>();
  const cut = process.env.CP4_ACCEPTANCE_CRASH;
  if (!cut) return actual;
  return {
    ...actual,
    createOrcaMessageLedger(options: Parameters<typeof actual.createOrcaMessageLedger>[0]) {
      const ledger = actual.createOrcaMessageLedger(options);
      async function pause(token?: string): Promise<never> {
        const marker = join(process.env.CP4_FAKE_ORCA_DIR!, 'paused.json');
        await writeFile(marker + '.tmp', JSON.stringify({ pid: process.pid, filePath: ledger.filePath, token }));
        await rename(marker + '.tmp', marker);
        return new Promise<never>(() => {});
      }
      if (cut === 'C10a') {
        const verify = ledger.recordVerifiedAnswer;
        ledger.recordVerifiedAnswer = async (...args) => {
          const record = await verify(...args);
          await pause();
          return record;
        };
      } else if (cut === 'C10b') {
        const claim = ledger.withOutboundClaim;
        ledger.withOutboundClaim = (key, ownerId, attempt) => claim(key, ownerId, async lease => {
          await pause(lease.token);
          return attempt(lease);
        });
      }
      return ledger;
    },
  };
});

const checkout = process.cwd();
const dm = 'oc_cp4_dm';
const group = 'oc_cp4_group';
const user = 'ou_cp4_allowed';
const owner = 'ou_cp4_owner';
const bot = 'ou_cp4_bot';
const cleanups: Array<() => Promise<void>> = [];
const poll = { timeout: 7000, interval: 20 };
vi.setConfig({ testTimeout: 15000 });
afterEach(async () => {
  const failures = [];
  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
  } finally {
    sdk.channel = undefined;
    vi.unstubAllEnvs();
  }
  if (failures.length) throw new AggregateError(failures, 'CP4 cleanup failed');
});

interface ReplyInput {
  path: { message_id: string };
  data: { msg_type: string; content: string; reply_in_thread?: boolean; uuid: string };
}
interface Call {
  verb: 'read' | 'send' | 'wait';
  requestId?: string;
  prompt?: string;
  entries?: number;
  timedOut?: boolean;
}
interface Home {
  root: string;
  dir: string;
  workspace: string;
  session: string;
}
function calls(h: Home): Call[] {
  const path = join(h.dir, 'calls.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
}
function fakeChannel(auditFile?: string) {
  const handlers: { message?: (msg: NormalizedMessage) => Promise<void> | void } = {};
  function observe(method: string) {
    if (auditFile) appendFileSync(auditFile, JSON.stringify({ pid: process.pid, method }) + '\n');
  }
  const reply = vi.fn(async (_args: ReplyInput): Promise<{ code: number; data: { message_id?: string } }> => {
    observe('reply');
    return { code: 0, data: { message_id: 'om_cp4_out_' + randomUUID() } };
  });
  const create = vi.fn(() => observe('create'));
  return {
    handlers,
    on(next: typeof handlers) { Object.assign(handlers, next); },
    async connect() {},
    async disconnect() {},
    botIdentity: { openId: bot, name: 'CP4' },
    getConnectionStatus: () => ({ state: 'connected', reconnectAttempts: 0 }),
    getAppInfo: async () => ({ ownerId: owner }),
    listChats: async () => [],
    fetchRawMessage: async () => [],
    getChatMode: async (chatId: string) => chatId === dm ? 'p2p' : 'group',
    send: vi.fn(() => observe('send')),
    stream: vi.fn(() => observe('stream')),
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      im: { v1: {
        message: { reply, create, list: async () => ({ data: { items: [], has_more: false } }) },
        messageReaction: { create: async () => ({ data: { reaction_id: 'cp4_reaction' } }), delete: async () => ({}) },
      } },
    },
  };
}
type Channel = ReturnType<typeof fakeChannel>;
const rest = (ch: Channel) => ch.rawClient.im.v1.message;
function noFallback(ch: Channel) {
  expect(ch.send).not.toHaveBeenCalled();
  expect(ch.stream).not.toHaveBeenCalled();
  expect(rest(ch).create).not.toHaveBeenCalled();
}

async function createHome(scenario = 'normal', waitDelayMs = 0): Promise<Home> {
  const tmp = await createTmpProfile('cp4-acceptance-');
  cleanups.push(tmp.cleanup);
  const home = { root: tmp.root, workspace: await realpath(tmp.workspace), dir: join(tmp.root, 'fake-orca'),
    session: 'orca_session_id:' + randomUUID() };
  await mkdir(home.dir);
  await Promise.all([
    writeCp4OrcaAgent(home.root),
    writeFile(join(home.dir, 'scenario.json'), JSON.stringify({ session: home.session, scenario, waitDelayMs })),
    writeFile(join(home.dir, 'receipts.json'), '{}'),
    writeFile(join(home.dir, 'history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'CP4 baseline' }])),
  ]);
  process.chdir(home.root);
  cleanups.push(async () => { process.chdir(checkout); });
  return home;
}
async function start(home: Home, auditFile?: string) {
  vi.stubEnv('HOME', home.root);
  vi.stubEnv('USERPROFILE', home.root);
  vi.stubEnv('LARK_CHANNEL_HOME', join(home.root, 'bridge'));
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  vi.stubEnv('CP4_FAKE_ORCA_DIR', home.dir);
  const appPaths = resolveAppPaths({ profile: 'cp4' });
  await mkdir(appPaths.profileDir, { recursive: true });
  const cfg = createDefaultProfileConfig({
    agentKind: 'orca', mode: 'personal', orca: { session: home.session, timeoutMs: 6000 },
    accounts: { app: { id: 'cli_cp4_synthetic', secret: 'cp4-fixture', tenant: 'feishu' } },
    access: { allowedUsers: [user], allowedChats: [group], requireMentionInGroup: true },
  });
  cfg.workspaces.default = home.workspace;
  const agent = createRuntimeAgent(cfg, appPaths);
  expect(agent.id).toBe('orca');
  const channel = fakeChannel(auditFile);
  sdk.channel = channel;
  const sessions = new SessionStore(appPaths.sessionsFile);
  const workspaces = new WorkspaceStore(appPaths.workspacesFile);
  const bridge = await startChannel({ cfg, agent, appPaths, sessions, workspaces, controls: {
    cfg, profile: 'cp4', profileConfig: cfg, botOwnerId: owner, ownerRefreshState: 'unknown',
    async refreshOwner() {}, async restart() {}, async exit() {},
    configPath: appPaths.configFile, processId: 'cp4-' + randomUUID(),
  } });
  let stopped = false;
  async function stop() {
    if (stopped) return;
    await bridge.disconnect();
    await Promise.all([sessions.flush(), workspaces.flush()]);
    stopped = true;
  }
  cleanups.push(stop);
  const inject = channel.handlers.message;
  if (!inject) throw Error('bridge did not register a message handler');
  return { channel, inject, stop };
}
function message(messageId: string, content = 'tokA', fields: Partial<NormalizedMessage> = {}): NormalizedMessage {
  const mentionedBot = fields.mentionedBot ?? fields.chatType === 'group';
  return {
    messageId, content, chatId: dm, chatType: 'p2p', senderId: user, senderType: 'user',
    senderIsBot: false, createTime: Date.now(), rawContentType: 'text', resources: [],
    mentionedBot, mentions: mentionedBot ? [{ key: '@_user_1', openId: bot, name: 'CP4', isBot: true }] : [],
    mentionAll: false, ...fields,
  };
}
const groupFields = { chatId: group, chatType: 'group' } as const;
function waitForReplies(ch: Channel, count: number) {
  return vi.waitFor(() => expect(rest(ch).reply).toHaveBeenCalledTimes(count), poll);
}
// Sample cumulative observations throughout the bridge's 600ms batching window.
async function stays(check: () => void, ms = 850) {
  const until = Date.now() + ms;
  do { check(); await delay(25); } while (Date.now() < until);
  check();
}
async function checkReply(ch: Channel, src: NormalizedMessage, answer: string) {
  const reply = rest(ch).reply;
  const index = reply.mock.calls.findIndex(([req]) => req.path.message_id === src.messageId);
  expect(index, 'reply to ' + src.messageId).toBeGreaterThanOrEqual(0);
  const { path, data } = reply.mock.calls[index]![0];
  expect(data.uuid).toEqual(expect.stringMatching(/\S/));
  expect(data.msg_type).toBe('post');
  expect(Boolean(data.reply_in_thread)).toBe(Boolean(src.threadId));
  expect(JSON.parse(data.content)).toEqual(post(answer));
  const outbound = (await reply.mock.results[index]!.value).data.message_id;
  expect(outbound).toMatch(/^om_cp4_out_/);
  return { answer, replyToMessageId: path.message_id, outboundMessageId: outbound };
}
function post(text: string) {
  return { zh_cn: { title: '', content: [[{ tag: 'md', text }]] } };
}
function checkSnapshots(log: Call[], send: Call, lastWait: Call, end = log.length) {
  expect(log.indexOf(lastWait)).toBeGreaterThan(log.indexOf(send));
  expect(log.slice(0, log.indexOf(send)).some(c => c.verb === 'read'), 'pre-send snapshot').toBe(true);
  expect(log.slice(log.indexOf(lastWait) + 1, end).some(c => c.verb === 'read'), 'post-wait snapshot').toBe(true);
}
let startedTrace = false;
async function checkPair(caseName: 'C2' | 'C3', home: Home, ch: Channel, a: NormalizedMessage, b: NormalizedMessage) {
  await waitForReplies(ch, 2);
  const log = calls(home);
  const sends = log.filter(c => c.verb === 'send');
  expect(sends).toHaveLength(2);
  const [ra, rb] = sends;
  expect(ra!.prompt).toContain('tokA');
  expect(ra!.prompt).not.toContain('tokB');
  expect(rb!.prompt).toContain('tokB');
  expect(rb!.prompt).not.toContain('tokA');
  const ids = sends.map(c => c.requestId);
  expect(ids).toEqual([expect.any(String), expect.any(String)]);
  expect(ids[0]).not.toBe(ids[1]);
  const waits = log.filter(c => c.verb === 'wait');
  expect(waits.map(c => c.requestId)).toEqual(ids);
  const secondSend = log.indexOf(rb!);
  checkSnapshots(log, ra!, waits[0]!, caseName === 'C3' ? secondSend : log.length);
  checkSnapshots(log, rb!, waits[1]!);
  if (caseName === 'C3') {
    const between = log.slice(log.indexOf(waits[0]!) + 1, secondSend);
    expect(between.some(c => c.verb === 'read' && c.entries === 3),
      'A completed history was read before B sent').toBe(true);
  }
  expect(new Set(rest(ch).reply.mock.calls.map(([req]) => req.data.uuid)).size).toBe(2);
  const trace = [];
  for (const [i, src] of [a, b].entries()) {
    const reply = await checkReply(ch, src, ['ACK-A', 'ACK-B'][i]!);
    trace.push({ case: caseName, inboundMessageId: src.messageId, orcaRequestId: ids[i],
      ...reply, threadId: src.threadId ?? null });
  }
  noFallback(ch);
  const traceDir = process.env.CP4_TRACE_DIR?.trim();
  if (traceDir) {
    expect(isAbsolute(traceDir), 'CP4_TRACE_DIR must identify an external absolute path').toBe(true);
    const rel = relative(checkout, traceDir);
    expect(isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep), 'trace outside checkout').toBe(true);
    await mkdir(traceDir, { recursive: true });
    const emit = startedTrace ? appendFile : writeFile;
    await emit(join(traceDir, 'cp4-ab-trace.jsonl'), trace.map(row => JSON.stringify(row) + '\n').join(''));
    startedTrace = true;
  }
  return log;
}

it('C1 personal access and mention gates discard all five unauthorized inputs', async () => {
  const home = await createHome();
  const { channel, inject } = await start(home);
  for (const [label, fields] of [
    ['stranger', { ...groupFields, senderId: 'ou_stranger' }],
    ['wrong_group', { ...groupFields, chatId: 'oc_elsewhere' }],
    ['owner_wrong_group', { ...groupFields, chatId: 'oc_elsewhere', senderId: owner }],
    ['stranger_dm', { senderId: 'ou_stranger' }],
    ['unmentioned', { ...groupFields, mentionedBot: false }],
  ] as const) await inject(message('om_cp4_' + label, 'tokA', fields));
  await stays(() => {
    expect(calls(home)).toEqual([]);
    expect(rest(channel).reply).not.toHaveBeenCalled();
    noFallback(channel);
  });
});

it('C1b personal allowed sender mentioning the bot in the allowed group gets one reply', async () => {
  const home = await createHome();
  const { channel, inject } = await start(home);
  const src = message('om_cp4_allowed', 'tokA', groupFields);
  await inject(src);
  await waitForReplies(channel, 1);
  expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1);
  await checkReply(channel, src, 'ACK-A');
  noFallback(channel);
});

it('C2 two messages 100ms apart in one DM retain independent requests and replies', async () => {
  const home = await createHome();
  const { channel, inject } = await start(home);
  const a = message('om_A');
  const b = message('om_B', 'tokB');
  const first = inject(a);
  await delay(100);
  await Promise.all([first, inject(b)]);
  await checkPair('C2', home, channel, a, b);
});

it('C3 distinct topics sharing one Home serialize A verification before B sends', async () => {
  const home = await createHome('normal', 150);
  const { channel, inject } = await start(home);
  const a = message('om_topic_A', 'tokA', { ...groupFields, threadId: 'omt_t1' });
  const b = message('om_topic_B', 'tokB', { ...groupFields, threadId: 'omt_t2' });
  const first = inject(a);
  await delay(50);
  await Promise.all([first, inject(b)]);
  await checkPair('C3', home, channel, a, b);
});

it('C4 three deliveries of the same message across the debounce window produce one answer', async () => {
  const home = await createHome();
  const { channel, inject } = await start(home);
  const src = message('om_dup');
  const first = inject(src);
  await delay(50);
  await Promise.all([first, inject({ ...src })]);
  await delay(700);
  await inject({ ...src });
  await waitForReplies(channel, 1);
  await checkReply(channel, src, 'ACK-A');
  await stays(() => {
    expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1);
    expect(rest(channel).reply).toHaveBeenCalledTimes(1);
    noFallback(channel);
  });
});

it('C5 two timed-out waits continue the accepted request through a verified answer', async () => {
  const home = await createHome('timeout_twice');
  const { channel, inject } = await start(home);
  const src = message('om_wait');
  await inject(src);
  await waitForReplies(channel, 1);
  const log = calls(home);
  const sends = log.filter(c => c.verb === 'send');
  expect(sends).toHaveLength(1);
  const id = sends[0]!.requestId;
  expect(id).toEqual(expect.any(String));
  const waits = log.filter(c => c.verb === 'wait');
  expect(waits.map(c => [c.requestId, c.timedOut])).toEqual([[id, true], [id, true], [id, false]]);
  checkSnapshots(log, sends[0]!, waits[2]!);
  await checkReply(channel, src, 'ACK-A');
  noFallback(channel);
});

it('C6 restart after acceptance resumes the original request and replies to the original topic', async () => {
  const home = await createHome('timeout_until_resume');
  const src = message('om_resume', 'tokB', { ...groupFields, threadId: 'omt_resume' });
  const before = await start(home);
  await before.inject(src);
  await vi.waitFor(() => expect(calls(home)).toContainEqual(expect.objectContaining({ verb: 'wait', timedOut: true })), poll);
  await before.stop();
  expect(rest(before.channel).reply).not.toHaveBeenCalled();
  const phaseOne = calls(home);
  const id = phaseOne.find(c => c.verb === 'send')?.requestId;
  expect(id).toEqual(expect.any(String));
  await writeFile(join(home.dir, 'resume'), '');
  const after = await start(home);
  await waitForReplies(after.channel, 1);
  const log = calls(home);
  expect(log.filter(c => c.verb === 'send')).toHaveLength(1);
  const resumed = log.slice(phaseOne.length);
  const completedWait = resumed.findIndex(c => c.verb === 'wait' && c.requestId === id && c.timedOut === false);
  expect(completedWait).toBeGreaterThanOrEqual(0);
  expect(resumed.slice(completedWait + 1).some(c => c.verb === 'read')).toBe(true);
  expect(log.filter(c => c.verb === 'wait').every(c => c.requestId === id)).toBe(true);
  expect(rest(before.channel).reply).not.toHaveBeenCalled();
  await checkReply(after.channel, src, 'ACK-B');
  noFallback(before.channel);
  noFallback(after.channel);
  console.info('C6 recovery', { accepted: id, resumedWait: resumed[completedWait]!.requestId,
    phaseTwo: resumed.map(c => c.verb), sends: log.filter(c => c.verb === 'send').length });
});

it('C7 unknown Orca admission survives duplicate delivery and restart without resending', async () => {
  const home = await createHome('send_unknown');
  const src = message('om_unknown');
  const before = await start(home);
  await before.inject(src);
  await vi.waitFor(() => expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1), poll);
  await before.inject({ ...src });
  await before.stop();
  const after = await start(home);
  await after.inject({ ...src });
  await stays(() => {
    expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1);
    for (const ch of [before.channel, after.channel]) {
      expect(rest(ch).reply).not.toHaveBeenCalled();
      noFallback(ch);
    }
  });
});

it('C8 lost Feishu receipt after an observed reply does not replay the answer', async () => {
  const home = await createHome();
  const src = message('om_lost_receipt');
  const before = await start(home);
  const reply = rest(before.channel).reply;
  let loseReceipt!: () => void;
  const pending = new Promise<void>(resolve => { loseReceipt = resolve; });
  reply.mockImplementationOnce(async () => { await pending; return { code: 0, data: {} }; });
  const intake = before.inject(src);
  try {
    await waitForReplies(before.channel, 1);
    const req = reply.mock.calls[0]![0];
    expect(req.path.message_id).toBe(src.messageId);
    expect(req.data.uuid).toEqual(expect.stringMatching(/\S/));
    expect(JSON.parse(req.data.content)).toEqual(post('ACK-A'));
  } finally {
    loseReceipt();
  }
  await intake;
  await before.inject({ ...src });
  await before.stop();
  const after = await start(home);
  await after.inject({ ...src });
  await stays(() => {
    expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(rest(after.channel).reply).not.toHaveBeenCalled();
    noFallback(before.channel);
    noFallback(after.channel);
  });
  console.info('C8 missing receipt', { firstReplies: reply.mock.calls.length,
    recoveryReplies: rest(after.channel).reply.mock.calls.length, sends: calls(home).filter(c => c.verb === 'send').length });
});

it('C9 sends only the answer body to the source DM and original group topic', async () => {
  const home = await createHome();
  const { channel, inject } = await start(home);
  const sources = [
    message('om_dm_clean', 'tokA private synthetic input'),
    message('om_topic_clean', 'tokB private synthetic input', { ...groupFields, threadId: 'omt_clean' }),
  ];
  for (const [i, src] of sources.entries()) {
    await inject(src);
    await waitForReplies(channel, i + 1);
    await checkReply(channel, src, ['ACK-A', 'ACK-B'][i]!);
    expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(i + 1);
  }
  noFallback(channel);
});

type Cut = 'C10a' | 'C10b';
interface Paused {
  pid: number;
  filePath: string;
  token?: string;
}
interface DiskRecord {
  sourceMessageId: string;
  status: string;
  accepted?: { requestId: string };
  verifiedAnswer?: { requestId: string; text: string };
  outboundClaim?: { token: string };
  sentReply?: { feishuMessageId: string };
}
function diskRecord(filePath: string, src: NormalizedMessage): DiskRecord {
  const snapshot: { records: DiskRecord[] } = JSON.parse(readFileSync(filePath, 'utf8'));
  const matches = snapshot.records.filter(r => r.sourceMessageId === src.messageId);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}
async function crashAfterPersistence(cut: Cut, home: Home, src: NormalizedMessage, audit: string) {
  const vitest = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
  const testFile = relative(checkout, fileURLToPath(import.meta.url));
  // A real process owns the ledger/Home locks. Its only Vitest worker is a
  // thread, so the reported PID must equal the process we actually terminate.
  const child = spawn(process.execPath, [vitest, 'run', '--root', checkout, testFile, '-t', '^' + cut + ' ',
    '--pool=threads', '--poolOptions.threads.singleThread', '--no-cache'], {
    cwd: home.root,
    env: { ...process.env, HOME: home.root, USERPROFILE: home.root, CP4_ACCEPTANCE_CRASH: cut, CP4_ACCEPTANCE_HOME: JSON.stringify(home),
      CP4_FAKE_ORCA_DIR: home.dir, ORCA_CLI_COMMAND: process.execPath, LARK_CHANNEL_HOME: join(home.root, 'bridge') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk.toString(); });
  const closed = once(child, 'close');
  const marker = join(home.dir, 'paused.json');
  let paused: Paused;
  try {
    const deadline = Date.now() + 12000;
    while (!existsSync(marker)) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
        throw Error(cut + ' child did not reach its durable cut\n' + output);
      }
      await delay(20);
    }
    paused = JSON.parse(readFileSync(marker, 'utf8'));
    expect(paused.pid).toBe(child.pid);
    const location = relative(join(home.root, 'bridge'), paused.filePath);
    expect(isAbsolute(location) || location.startsWith('..')).toBe(false);
    const record = diskRecord(paused.filePath, src);
    const sends = calls(home).filter(c => c.verb === 'send');
    expect(sends).toHaveLength(1);
    expect(record.accepted?.requestId).toBe(sends[0]!.requestId);
    expect(record.verifiedAnswer).toMatchObject({ requestId: sends[0]!.requestId, text: 'ACK-A' });
    expect(record.status).toBe(cut === 'C10a' ? 'answer_verified' : 'outbound_claimed');
    if (cut === 'C10b') {
      expect(paused.token).toEqual(expect.stringMatching(/\S/));
      expect(record.outboundClaim?.token).toBe(paused.token);
    } else {
      expect(record.outboundClaim).toBeUndefined();
    }
    expect(readFileSync(audit, 'utf8'), 'first process outbound calls').toBe('');
    console.info(cut + ' on disk before process exit', { pid: paused.pid, status: record.status,
      requestId: record.accepted?.requestId, claimToken: record.outboundClaim?.token ?? null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
  expect(child.signalCode).toBe('SIGKILL');
  expect(readFileSync(audit, 'utf8'), 'outbound calls at confirmed process exit').toBe('');
  console.info(cut + ' first process', { pid: child.pid, exitSignal: child.signalCode, outboundCalls: 0 });
  return paused.filePath;
}

for (const [cut, title] of [
  ['C10a', 'verified answer survives owner death before claim and is delivered once on startup'],
  ['C10b', 'dead owner with a real outbound claim and zero HTTP calls gets no automatic replay'],
] as const) {
  it(cut + ' ' + title, async () => {
    const src = message('om_A');
    if (process.env.CP4_ACCEPTANCE_CRASH === cut) {
      const home: Home = JSON.parse(process.env.CP4_ACCEPTANCE_HOME!);
      const before = await start(home, join(home.dir, 'outbound.jsonl'));
      await before.inject(src);
      await new Promise<never>(() => {}); // parent owns and terminates this instance
    }
    const home = await createHome();
    const audit = join(home.dir, 'outbound.jsonl');
    await writeFile(audit, '');
    const filePath = await crashAfterPersistence(cut, home, src, audit);
    const after = await start(home, audit);
    if (cut === 'C10a') {
      await waitForReplies(after.channel, 1);
      const reply = await checkReply(after.channel, src, 'ACK-A');
      await vi.waitFor(() => expect(diskRecord(filePath, src)).toMatchObject({
        status: 'outbound_sent', sentReply: { feishuMessageId: reply.outboundMessageId },
      }), poll);
    }
    await stays(() => {
      const lines = readFileSync(audit, 'utf8').trimEnd();
      const attempts = lines ? lines.split('\n').map(line => JSON.parse(line)) : [];
      expect(attempts).toEqual(cut === 'C10a' ? [{ pid: process.pid, method: 'reply' }] : []);
      expect(calls(home).filter(c => c.verb === 'send')).toHaveLength(1);
      noFallback(after.channel);
    });
    console.info(cut + ' recovery', { replyCalls: rest(after.channel).reply.mock.calls.length,
      sends: calls(home).filter(c => c.verb === 'send').length, status: diskRecord(filePath, src).status });
  }, 20000);
}
