import type { EventMap, LarkChannelOptions } from '@larksuite/channel';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as homeLock from '../../../src/agent/orca/home-lock';
import { createOrcaThoughtReader } from '../../../src/agent/orca/thought-local';
import { executionTrialCommands, toolTrialCommand, toolTrialFixture, toolTrialReceiptFile } from '../../../src/agent/orca/tool-trial';
import { orcaCardToken, renderOrcaExecutionCard } from '../../../src/bot/orca-execution-card';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import * as ledgerModule from '../../../src/bot/orca-ledger';
import { orcaLedgerKey, orcaLedgerRootDir, type OrcaAccepted } from '../../../src/bot/orca-ledger';
import { OrcaLiveCards } from '../../../src/bot/orca-live-card';
import { renderLiveCard } from '../../../src/bot/orca-live-card-frames';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { log } from '../../../src/core/logger';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { SessionStore } from '../../../src/session/store';
import { canonicalizeJcs } from '../../../src/session/jcs';
import { WorkspaceStore } from '../../../src/workspace/store';
import { allowed, appId, barrier, FeishuService, listed, message, offlineChannel, other, owner,
  readLines, type Reply } from '../../fixtures/cp4-working-reaction-channel';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { thoughtHistory, toolHistory } from '../../helpers/orca-thought-history';
import { createTmpProfile } from '../../helpers/tmp-profile';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async load => ({ ...await load<typeof import('@larksuite/channel')>(), createLarkChannel }));

const cwd = process.cwd();
const session = 'orca_session_id:stage2_synthetic';
const wrapper = fileURLToPath(new URL('../../fixtures/cp4-working-reaction-cli.cjs', import.meta.url));
const poll = { timeout: 5000, interval: 20 };
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
let ledger: ledgerModule.OrcaMessageLedger;
let channel: BridgeChannel | undefined;
let service: FeishuService;
let fake: CardKit;
let gates: Array<ReturnType<typeof barrier>>;
let localOrca: { server: Server; path: string; sockets: Set<Socket> } | undefined;
let trialFixtureDir: string | undefined;

const marker = (name: string) => join(tmp.profile, name);
const hold = (name: string) => writeFile(marker('hold-' + name), '');
const release = (name: string) => rm(marker('hold-' + name), { force: true });
const row = (id: string) => ledger.get(orcaLedgerKey(appId, id));
const gate = () => { const next = barrier(); gates.push(next); return next; };
const sent = () => readLines<{ verb: string; prompt?: string }>(marker('calls.jsonl')).filter(e => e.verb === 'send');
const waits = (requestId: string) => service.events('cli-wait').filter(e => e.requestId === requestId);
const lease = () => join(tmp.root, '.lark-channel', 'registry', 'locks', 'orca-ask', 'stage2_synthetic.lock');
const textOf = (content: string) => (JSON.parse(content).body.elements as Array<{ tag: string; text?: { content: string } }>)
  .flatMap(element => element.tag === 'div' ? [element.text!.content] : []).join('\n');
const contents = async (id: string, text: string) => vi.waitFor(() => expect(fake.visible(id)).toBe(text), poll);
const body = (label = 'A') => `ACK-${label}\n\n工具 · shell 已完成（1 次）`;

class CardKit {
  readonly entities = new Map<string, { text: string; content: string; sequence: number }>();
  readonly mounted = new Map<string, Array<{ cardId: string; replyId: string }>>();
  readonly creates: string[] = [];
  readonly mounts: Reply[] = [];
  readonly updates: Array<{ cardId: string; text: string; content: string; sequence: number; uuid: string }> = [];
  readonly stale: number[] = [];
  readonly lostMount = new Set<string>();
  readonly mountReceipt = new Map<string, Promise<void>>();
  createCode = 0;
  answerUpdateCode = 0;
  beforeUpdate?: (text: string, sequence: number) => Promise<void> | undefined;
  afterUpdate?: (text: string, sequence: number) => Promise<void> | undefined;

  create = async (req: { data: { type: string; data: string } }) => {
    const { type, data } = req.data;
    expect(type).toBe('card_json');
    const text = textOf(data);
    expect((await ledger.listRecoverable()).some(r => r.dmLiveCard?.initial && (r.dmLiveCard.initial.content === data ||
      renderOrcaExecutionCard(r.dmLiveCard.initial.frame, r.verifiedAnswer?.text, undefined,
        orcaCardToken(r.dispatchToken, r.appId, r.sourceMessageId)) === data))).toBe(true);
    this.creates.push(text);
    const cardId = 'card_' + this.creates.length;
    this.entities.set(cardId, { text, content: data, sequence: 0 });
    return { code: this.createCode, data: { card_id: cardId } };
  };

  mount = async (req: Reply) => {
    this.mounts.push(req);
    const id = req.path.message_id;
    const cardId = JSON.parse(req.data.content).data.card_id as string;
    expect(req.data.msg_type).toBe('interactive');
    expect(req.data.content).toBe(JSON.stringify({ type: 'card', data: { card_id: cardId } }));
    const frozen = (await row(id))?.dmLiveCard;
    expect(frozen?.initial?.uuid).toBe(req.data.uuid);
    expect(frozen?.cardId).toBe(cardId);
    const replyId = 'om_visible_' + id;
    this.mounted.set(id, [...this.mounted.get(id) ?? [], { cardId, replyId }]);
    await this.mountReceipt.get(id);
    if (this.lostMount.has(id)) throw new Error('synthetic lost mount receipt after side effect');
    return { code: 0, data: { message_id: replyId } };
  };

  update = async (req: { path: { card_id: string }; data: {
    card: { type: string; data: string }; sequence: number; uuid: string;
  } }) => {
    const cardId = req.path.card_id;
    const entity = this.entities.get(cardId)!;
    const { card, sequence, uuid } = req.data;
    expect(card.type).toBe('card_json');
    const text = textOf(card.data);
    this.updates.push({ cardId, text, content: card.data, sequence, uuid });
    const sourceId = [...this.mounted].find(([, mounts]) => mounts.some(m => m.cardId === cardId))?.[0];
    const record = sourceId ? await row(sourceId) : undefined;
    const saved = record?.dmLiveCard?.update;
    if (record?.dmLiveCard?.viewSequence === sequence) {
      expect(JSON.parse(card.data).body.elements[0].element_id).toBe('run_phase');
      if (record.sentReply) expect(JSON.parse(card.data).body.elements[1].element_id).toBe('final_answer');
    } else {
      expect(saved).toMatchObject({ sequence, uuid });
      const progress = saved?.progress ?? saved?.thoughts;
      const expected = saved?.execution ? renderOrcaExecutionCard(saved.frame, record?.verifiedAnswer?.text, saved.trace,
        orcaCardToken(record!.dispatchToken, appId, record!.sourceMessageId), undefined, sequence, record!.dispatchToken) :
        progress ? renderLiveCard(saved!.frame, record?.verifiedAnswer?.text, progress) : saved?.content;
      expect(card.data).toBe(expected);
    }
    await this.beforeUpdate?.(text, sequence);
    if (sequence <= entity.sequence) { this.stale.push(sequence); return { code: 300317 }; }
    Object.assign(entity, { sequence, text, content: card.data });
    await this.afterUpdate?.(text, sequence);
    return { code: text === body() ? this.answerUpdateCode : 0 };
  };

  visible(id: string) {
    return this.entities.get(this.mounted.get(id)?.at(-1)?.cardId ?? '')?.text;
  }

  content(id: string) {
    return this.entities.get(this.mounted.get(id)?.at(-1)?.cardId ?? '')?.content;
  }
}

beforeEach(async () => {
  tmp = await createTmpProfile('orca-stage2-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  vi.stubEnv('LARK_CHANNEL_HOME', join(tmp.root, 'bridge'));
  vi.stubEnv('CP4_FAKE_ORCA_DIR', tmp.profile);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'tool_answer');
  const paths = resolveAppPaths({ profile: 'stage2' });
  ledger = ledgerModule.createOrcaMessageLedger({ rootDir: orcaLedgerRootDir(paths.rootDir, appId) });
  service = new FeishuService(tmp.profile, async id => !!await row(id));
  fake = new CardKit();
  gates = [];
  await writeCp4OrcaAgent(tmp.root);
  await rename(join(tmp.root, 'agent'), join(tmp.root, 'cp4-agent.cjs'));
  await Promise.all([
    copyFile(wrapper, join(tmp.root, 'agent')), mkdir(paths.profileDir, { recursive: true }),
    writeFile(marker('scenario.json'), JSON.stringify({ session, scenario: 'tool_answer' })),
    writeFile(marker('receipts.json'), '{}'),
    writeFile(marker('history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }])),
  ]);
  process.chdir(tmp.root);
});

afterEach(async () => {
  try {
    service.addGate.release();
    service.deleteGate.release();
    for (const barrier of gates) barrier.release();
    if (localOrca) {
      for (const socket of localOrca.sockets) socket.destroy();
      await new Promise<void>(resolve => localOrca!.server.close(() => resolve()));
      await rm(localOrca.path, { force: true, recursive: true });
      localOrca = undefined;
    }
    await Promise.all(['read', 'send', 'wait', 'wait-tokA', 'wait-tokB'].map(release));
    await channel?.disconnect();
    if (trialFixtureDir) {
      await rm(trialFixtureDir, { recursive: true, force: true });
      trialFixtureDir = undefined;
    }
    // Real SDK paths for unrelated sends fail closed in the replacement HTTP client.
    expect(service.events().filter(e => e.op.startsWith('fallback-') || e.op === 'unexpected-http')).toEqual([]);
  } finally {
    channel = undefined;
    process.chdir(cwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await tmp.cleanup();
  }
});

async function open(dmLiveCard = true, dmFinalCard = true, dmLiveThought?: boolean, timeoutMs = 15000,
  allowedUsers = [allowed], profile = 'stage2', dmSplitAnswer?: boolean) {
  const views = vi.spyOn(OrcaLiveCards.prototype, 'queueViewAfterCallback');
  const cfg = createDefaultProfileConfig({
    agentKind: 'orca', mode: 'personal', orca: { session, timeoutMs, mentionGroups: [listed],
      dmFinalCard, dmLiveCard, dmLiveThought, dmSplitAnswer },
    accounts: { app: { id: appId, tenant: 'feishu', secret: 'synthetic-stage2' } },
    access: { allowedUsers, allowedChats: [], admins: [], requireMentionInGroup: true },
  });
  cfg.workspaces.default = tmp.workspace;
  const paths = resolveAppPaths({ profile });
  const controls: Controls = { cfg, profileConfig: cfg, profile: paths.profile, configPath: paths.configFile,
    processId: 'stage2', botOwnerId: owner, ownerRefreshState: 'unknown',
    async refreshOwner() {}, async exit() {}, async restart() {} };
  let transport!: ReturnType<typeof offlineChannel>;
  let handlers: Partial<EventMap>;
  createLarkChannel.mockImplementationOnce((opts: LarkChannelOptions) => {
    transport = offlineChannel(opts, service);
    const { channel: stub } = transport;
    const on = stub.on;
    stub.on = options => { handlers = options; return on(options); };
    Object.assign(stub.rawClient, { cardkit: { v1: { card: { create: fake.create, update: fake.update } } } });
    stub.rawClient.im.v1.message.reply = req => req.data.msg_type === 'interactive' &&
      JSON.parse(req.data.content).type === 'card' ? fake.mount(req as Reply) : service.reply(req as Reply);
    return stub;
  });
  channel = await startChannel({ cfg, controls, appPaths: paths, agent: createRuntimeAgent(cfg, paths),
    sessions: new SessionStore(paths.sessionsFile), workspaces: new WorkspaceStore(paths.workspacesFile) });
  return { cfg, controls, inject: transport.inject, clickViaWs: transport.injectCardViaWs,
    click: async (...args: Parameters<typeof transport.injectCard>) => {
      const index = views.mock.calls.length;
      const response = await transport.injectCard(...args);
      await views.mock.results[index]?.value;
      return response;
    },
    act: (...args: Parameters<EventMap['cardAction']>) => handlers.cardAction!(...args),
    reconnect: () => { handlers.reconnecting?.(); handlers.reconnected?.(); } };
}

async function accepted(id: string) {
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('send_accepted'), poll);
  return (await row(id))!.accepted!;
}

async function overrideWait(a: OrcaAccepted, result: Record<string, unknown>, code = 2, runtime = a.runtimeId) {
  const n = waits(a.requestId).length;
  await writeFile(marker('override-wait.json'), JSON.stringify({ code, wanted: a.requestId, holdAfter: true,
    wire: { ok: true, _meta: { runtimeId: runtime },
      result: { requestId: a.requestId, orcaSessionId: a.orcaSessionId, ...result } } }));
  await release('wait');
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(n + 1), poll);
}

async function delivered(id: string) {
  await vi.waitFor(async () => expect((await row(id))?.sentReply?.feishuMessageId).toBe('om_visible_' + id), poll);
  const outcome = (await row(id))!;
  expect(outcome.status).toBe('outbound_sent');
  expect(outcome.outboundPreparedAt).toBeUndefined();
  expect(fake.mounted.get(id)).toHaveLength(1);
  expect(service.events('reply', id)).toHaveLength(0);
  return outcome;
}

function interceptLedger(edit: (store: ledgerModule.OrcaMessageLedger) => void) {
  const original = ledgerModule.createOrcaMessageLedger;
  vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
    const store = original(options);
    edit(store);
    return store;
  });
}

function ownReactions(id: string) {
  return service.visible(id).filter(r => r.operator.operator_type === 'app' && r.operator.operator_id === appId &&
    ['OneSecond', 'Typing'].includes(r.reaction_type.emoji_type)).map(r => r.reaction_type.emoji_type);
}

async function openThought(id: string, onHistory: (a: OrcaAccepted, socket: Socket, direction: 'tail' | 'before', before?: number) => Promise<unknown> | unknown,
  version = '1.4.298', timeoutMs?: number, trialText?: string, onItem?: (id: string) => unknown, observe = true,
  onCancel?: (params: { envelope: { sessionId: string; expectedRuntimeFence: number; clientOperationId: string; payloadFingerprint: string };
    turnId: string }, socket: Socket) => unknown) {
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'thought_answer');
  const path = await mkdtemp('/tmp/g98-');
  const endpoint = join(path, 'local.sock');
  const authToken = 'PRIVATE-TOKEN';
  const sourceId = 'synthetic-installation';
  const runtimeId = 'cp4-local-runtime';
  vi.stubEnv('ORCA_USER_DATA_PATH', path);
  vi.stubEnv('ORCA_RUNTIME_SOURCE_PROFILE_PATH', path);
  vi.stubEnv('ORCA_RUNTIME_SOURCE_ID', sourceId);
  const calls: string[] = [];
  const sockets = new Set<Socket>();
  const errors: unknown[] = [];
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', error => errors.push(error));
    socket.setEncoding('utf8');
    let pending = '';
    socket.on('data', async (chunk: string) => {
      pending += chunk;
      if (!pending.endsWith('\n')) return;
      try {
        const req = JSON.parse(pending);
        expect(req.authToken).toBe(authToken);
        calls.push(req.method);
        const r = await row(onCancel && sent().length > 1 ? 'om_desktop_next' : id);
        expect(r).toMatchObject({ sendGate: 'started', accepted: { runtimeId } });
        expect(sent().length).toBeGreaterThanOrEqual(1);
        const a = r!.accepted!;
        expect(a.chat?.commandFingerprint).toBeTruthy();
        if (req.method === 'agentSession.history') {
          expect(req.params).toMatchObject({ sessionId: a.chat!.sessionId, limit: 70 });
          if (req.params.direction === 'before') expect(req.params.cursor).toEqual({ epoch: a.chat!.epoch, sequence: expect.any(Number) });
          else expect(req.params).toEqual({ sessionId: a.chat!.sessionId, direction: 'tail', limit: 70 });
          expect(req.expectedRuntimeSource).toEqual({ runtimeId, sourceId });
        } else if (req.method === 'agentSession.item' && onItem) {
          expect(req.params.sessionId).toBe(a.chat!.sessionId);
          expect(req.expectedRuntimeSource).toEqual({ runtimeId, sourceId });
        } else if (req.method === 'agentSession.cancel' && onCancel) {
          expect(req.expectedRuntimeSource).toEqual({ runtimeId, sourceId });
          const result = await onCancel(req.params, socket);
          if (!socket.destroyed) socket.end(JSON.stringify({ id: req.id, ok: true, _meta: { runtimeId }, result }) + '\n');
          return;
        } else expect(req.method).toBe('status.get');
        const result = req.method === 'status.get' ? { runtimeId, appVersion: version, hostDescriptor: { installationId: sourceId } }
          : req.method === 'agentSession.item' ? await onItem!(req.params.itemId) :
            await onHistory(a, socket, req.params.direction, req.params.cursor?.sequence);
        if (!socket.destroyed) socket.end(JSON.stringify({ id: req.id, ok: true, _meta: { runtimeId }, result }) + '\n');
      } catch (error) { errors.push(error); socket.destroy(); }
    });
  });
  localOrca = { server, path, sockets };
  await new Promise<void>(resolve => server.listen(endpoint, resolve));
  await chmod(endpoint, 0o600);
  await writeFile(join(path, 'orca-runtime.json'), JSON.stringify({ runtimeId, authToken, transports: [{ kind: 'unix', endpoint }] }), { mode: 0o600 });
  await hold('wait');
  const h = await open(true, true, observe, timeoutMs, trialText ? [owner] : undefined);
  await h.inject(message(id, trialText ? { sender: owner, text: trialText } : undefined));
  const a = await accepted(id);
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  return { ...h, a, calls, errors };
}

async function armTrial(overrides: Record<string, unknown> = {}, sample: 'single' | 'execution' | 'long' = 'single') {
  const id = randomBytes(16).toString('hex');
  const text = (sample === 'single' ? 'GATE3-TOOL-' : sample === 'long' ? 'GATE3-TOOLS-LONG-' : 'GATE3-TOOLS-') + id;
  const fixture = `ORCA-READ-ONLY-FIXTURE-${randomBytes(16).toString('hex')}\n`;
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const ticket = toolTrialReceiptFile(ledger.filePath);
  trialFixtureDir = dirname(toolTrialFixture(id));
  await mkdir(trialFixtureDir, { mode: 0o700 });
  await writeFile(toolTrialFixture(id), fixture, { mode: 0o600, flag: 'wx' });
  await mkdir(dirname(ticket), { recursive: true, mode: 0o700 });
  const grant = { version: sample === 'single' ? 1 : 2, id, pid: process.pid, armedAt: Date.now(), expiresAt: Date.now() + 60_000,
    appId, ownerOpenId: owner, chatId: 'oc_dm_' + owner, session, profile: 'stage2',
    messageSha256: hash(text), fixtureSha256: hash(fixture), ...overrides };
  await writeFile(ticket, JSON.stringify(grant), { mode: 0o600, flag: 'wx' });
  return { id, text, ticket, grant };
}

type ExecutionElement = { tag: string; element_id?: string; text?: { content: string }; expanded?: boolean;
  elements?: ExecutionElement[]; behaviors?: Array<{ value: Record<string, unknown> }> };
function executionElements(id: string) {
  const root = JSON.parse(fake.content(id)!).body.elements as ExecutionElement[];
  const flatten = (elements: ExecutionElement[]): ExecutionElement[] => elements.flatMap(item => [item, ...flatten(item.elements ?? [])]);
  return flatten(root);
}
const actionValue = (id: string, title: string) => executionElements(id).find(e => e.tag === 'button' && e.text?.content === title)
  ?.behaviors?.[0]?.value;

function executionHistory(a: OrcaAccepted, markerId: string, ended: boolean, long: boolean, nativeName = 'feishu-cn/fetch_doc') {
  const base = thoughtHistory(a, 4, 'completed');
  const { kind: _kind, ...turn } = base.page.latestTurn.turn;
  const lifecycle = { ...turn, ...(ended && { state: 'completed', outcome: 'success', completedAt: 4_900, durationMs: 4_000 }) };
  const items: Array<Record<string, unknown>> = base.page.items.map(item => item.itemId === base.page.latestTurn.itemId
    ? { ...item, revision: ended ? 2 : 1, body: { ...lifecycle, kind: 'turn' } } : item);
  const commands = executionTrialCommands(markerId, long);
  const [server, tool] = nativeName.split('/');
  const output = 'PUBLIC-LONG-OUTPUT\n'.repeat(1_200);
  const nativeDocId = 'TestingExistingDoc123456';
  const credentialFixtures = long ? new Map([
    [2, 'SHELL-CLUSTER-SECRET'], [3, 'ARGV-CLUSTER-SECRET'], [4, 'ARGV-COOKIE-SECRET'],
    [5, 'SHELL-CERT-SECRET'], [6, 'SOURCE-ARGV-SECRET'],
  ]) : new Map<number, string>();
  const call = (index: number, sequence: number, sequenceIndex = 0, expand = false) => ({
    itemId: `private-row-${index}`, sequence, sequenceIndex, revision: ended ? 3 : 1,
    turnScope: { kind: 'turn', turnItemId: base.page.latestTurn.itemId },
    body: { kind: 'tool-call', callId: `private-call-${index}`, name: commands[index] ? 'shell' : nativeName,
      ...(!commands[index] && { mcpIdentity: { server, tool } }),
      state: ended ? 'completed' : 'running',
      input: !commands[index] ? { doc_id: nativeDocId, limit: 200, need_url: false, skip_task_detail: true } :
        { command: commands[index], description: 'synthetic flag '.repeat(index === 1 || credentialFixtures.has(index) ? 50 : 1),
        nested: { clientSecret: credentialFixtures.get(index) ?? 'INPUT-SECRET', boundary: '<at id="all">sample</at>',
          argv: ['sample-tool', '--token', 'ARGV-SECRET', '-H', 'ARGV-HEADER-SECRET', '--api-key=ARGV-EQUALS-SECRET',
            '--oauth2-bearer', 'ARGV-OAUTH-SECRET'],
          shellArgs: ['curl -ufixture:SHELL-USER-SECRET https://fixture.invalid',
            'curl --proxy-user fixture:SHELL-PROXY-SECRET https://fixture.invalid'] } },
      ...(ended && { durationMs: index === 0 ? 1_200 : 10,
        output: { head: long && index === 1 ? expand ? output : output.slice(0, 16_384) :
          credentialFixtures.get(index) ?? (!commands[index] ? JSON.stringify({
            content: 'Public synthetic fetch_doc body. This line echoed ' + nativeDocId + '.',
          }) : 'token=OUTPUT-SECRET\nsynthetic output'),
          truncated: long && index === 1 && !expand } }) },
  });
  if (ended) items.push(call(0, 18)); // Missed while live and earlier than the visible stable ID.
  items.push(call(1, 19));
  if (ended) for (let i = 2; i <= commands.length; i++) items.push(call(i, 18 + i));
  const last = Number(items.at(-1)!.sequence);
  const result = { ...base, page: { ...base.page, items, hasOlder: ended, latestTurn: { ...base.page.latestTurn, turn: lifecycle },
    window: { ...base.page.window, newest: { epoch: a.chat!.epoch, sequence: last } },
    liveCursor: { epoch: a.chat!.epoch, sequence: ended ? 80 : 30 } } };
  return { result, expandedItem: call(1, 19, 0, true), output };
}

function pagedExecutionHistory(a: OrcaAccepted, source: ReturnType<typeof executionHistory>, olderCount: number,
  targetBytes: number, shared = false) {
  const page = source.result.page;
  const { epoch } = page;
  const scope = (turnItemId: string) => ({ kind: 'turn', turnItemId });
  const padding = 'x'.repeat(Math.floor((targetBytes - olderCount * 280) / Math.floor(olderCount / 3)));
  const olderRows: Array<Record<string, unknown> & { itemId: string; sequence: number }> = [];
  const sends: Array<(typeof page.submissions)[number] & { answeredInTurn: { turnItemId: string; via: string } }> = [];
  for (let i = 0; i < olderCount; i += 3) {
    const clientMessageId = `older-${i}`;
    const opener = `orca:${clientMessageId}`;
    const turnId = `codex:older-turn-${i}`;
    olderRows.push({ itemId: opener, sequence: i + 1, revision: 1, turnScope: { kind: 'thread' },
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: 'SYNTHETIC-OLDER-HISTORY' }] } });
    sends.push({ ...page.submissions[0]!, clientMessageId, providerItemId: opener, submittedSequence: i + 1,
      answeredInTurn: shared && i === 0 ? { turnItemId: page.latestTurn.itemId, via: 'steer' } : { turnItemId: turnId, via: 'start' } });
    if (i + 1 < olderCount) olderRows.push({ itemId: turnId, sequence: i + 2, revision: 2,
      body: { kind: 'status', turnLifecycle: { turnId, userItemId: opener, state: 'completed', outcome: 'success' } } });
    if (i + 2 < olderCount) olderRows.push({ itemId: `codex:older-output-${i}`, sequence: i + 3, revision: 2, turnScope: scope(turnId),
      body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: padding }] } });
  }
  const offset = (sequence: number) => sequence + olderCount;
  const items = [...olderRows, ...page.items.map(row => ({ ...row, itemId: String(row.itemId), sequence: offset(Number(row.sequence)) }))];
  sends.push(...page.submissions.map(send => ({ ...send, submittedSequence: offset(send.submittedSequence),
    answeredInTurn: { turnItemId: page.latestTurn.itemId, via: 'start' } })));
  return {
    item: { ...source.expandedItem, sequence: offset(source.expandedItem.sequence) },
    page(before?: number) {
      const end = before === undefined ? items.length : items.findIndex(row => row.sequence === before);
      expect(end).toBeGreaterThan(0);
      const start = Math.max(0, end - 70);
      const slice = items.slice(start, end);
      const ids = new Set(slice.map(row => row.itemId));
      const oldest = { epoch, sequence: slice[0]!.sequence };
      return { ...source.result, page: { ...page, items: slice, direction: before === undefined ? 'tail' : 'before',
        hasOlder: start > 0, hasNewer: before !== undefined, liveCursor: { epoch, sequence: offset(page.liveCursor.sequence) },
        window: { oldest, newest: { epoch, sequence: slice.at(-1)!.sequence }, nextCursor: oldest },
        submissions: sends.filter(send => ids.has(`orca:${send.clientMessageId}`)) } };
    },
  };
}

it.runIf(process.platform === 'darwin').each([[343, 5], [378, 6]])(
  'shows the running command with %i older rows (%i pages), then reconciles the same reply', async (olderCount, pages) => {
    const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId: 'TestingExistingDoc123456' }, 'long');
    const id = 'om_large_history';
    let ending = false;
    let live!: ReturnType<typeof pagedExecutionHistory>;
    let final!: ReturnType<typeof pagedExecutionHistory>;
    const sampledPages: number[] = [];
    let currentPages = 0;
    let responseBytes = 0;
    let liveBytes = 0;
    await writeFile(marker('execution-native-name.json'), JSON.stringify('feishu/fetch-doc'));
    const h = await openThought(id, (a, _socket, direction, before) => {
      if (ending) {
        if (!final) {
          const source = executionHistory(a, trial.id, true, true, 'feishu/fetch-doc');
          const long = source.result.page.items.find(row => row.itemId === source.expandedItem.itemId)!;
          Object.assign(long.body as object, { durationMs: 11_892 });
          source.expandedItem.body.durationMs = 11_892;
          final = pagedExecutionHistory(a, source, olderCount, 600_000);
        }
        return final.page(before);
      }
      live ??= pagedExecutionHistory(a, executionHistory(a, trial.id, false, true, 'feishu/fetch-doc'), olderCount, 600_000);
      if (direction === 'tail') { currentPages = 0; responseBytes = 0; }
      const result = live.page(before);
      currentPages++;
      responseBytes += Buffer.byteLength(JSON.stringify(result));
      if (!result.page.hasOlder) { sampledPages.push(currentPages); liveBytes = responseBytes; }
      return result;
    }, undefined, undefined, trial.text, itemId => {
      expect(itemId).toBe(final.item.itemId);
      return { item: final.item };
    });
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await vi.waitFor(() => expect(fake.content(id)).toContain('命令 · shell · 运行中'), poll);
    expect(sampledPages[0]).toBe(pages);
    expect(liveBytes).toBeGreaterThanOrEqual(580_000);
    expect(liveBytes).toBeLessThan(620_000);
    expect(fake.visible(id)).not.toContain('SYNTHETIC-OLDER-HISTORY');
    const running = (await row(id))!.dmLiveCard!;
    expect(running.update?.trace?.rows.filter(r => 'tool' in r)).toEqual([expect.objectContaining({ tool: 'shell', state: 'running' })]);
    ending = true;
    await release('wait');
    const deliveredRow = await delivered(id);
    await vi.waitFor(() => expect(fake.visible(id)).toContain('9 条命令 · 1 次工具'), poll);
    const shown = (await row(id))!.dmLiveCard!;
    expect(shown).toMatchObject({ replyId: running.replyId, cardId: running.cardId });
    const completed = shown.completedTrace ?? shown.update?.trace;
    expect(completed).toMatchObject({ complete: true, rows: expect.arrayContaining([
      expect.objectContaining({ tool: 'shell', state: 'completed', durationMs: 11_892 }),
      expect.objectContaining({ tool: 'feishu/fetch-doc', state: 'completed' }),
    ]) });
    expect(deliveredRow.verifiedAnswer?.text).toBe('ACK-' + trial.text);
    expect(executionElements(id).find(e => e.element_id === 'final_answer')?.text?.content).toBe(deliveredRow.verifiedAnswer?.text);
    expect(sent()).toHaveLength(1);
    expect(h.errors).toEqual([]);
  }, 12_000);

it.runIf(process.platform === 'darwin').each(['too many pages', 'too many bytes', 'socket deadline', 'older steer'] as const)(
  'rejects an unproven live suffix with %s', async mode => {
    const id = 'om_large_history_boundary';
    const reads: number[] = [];
    const stalled = gate();
    const pageBytes: number[] = [];
    let source!: ReturnType<typeof pagedExecutionHistory>;
    const leavesOldest = mode === 'too many pages' ? 588 : 378;
    const targetBytes = mode === 'too many bytes' ? 1_140_000 : 600_000;
    const h = await openThought(id, async (a, _socket, _direction, before) => {
      source ??= pagedExecutionHistory(a, executionHistory(a, '1'.repeat(32), false, true), leavesOldest, targetBytes, mode === 'older steer');
      reads.push(before ?? 0);
      const result = source.page(before);
      if (mode === 'socket deadline' && reads.length === 5) await stalled.promise;
      pageBytes.push(Buffer.byteLength(JSON.stringify(result)));
      return result;
    }, undefined, undefined, undefined, undefined, false);
    const start = performance.now();
    const sample = await createOrcaThoughtReader()(h.a, new AbortController().signal, start + 8_000, undefined, true);
    const elapsed = performance.now() - start;
    expect(sample.kind).toBe(mode === 'socket deadline' || mode === 'older steer' ? 'fenced' : 'generic');
    expect(reads).toHaveLength(mode === 'too many pages' ? 8 : mode === 'older steer' ? 6 : 5);
    expect(new Set(reads).size).toBe(reads.length);
    if (mode === 'too many bytes') {
      expect(Math.max(...pageBytes)).toBeLessThan(1024 * 1024);
      expect(pageBytes.slice(0, -1).reduce((sum, bytes) => sum + bytes, 0)).toBeLessThan(1024 * 1024);
      expect(pageBytes.reduce((sum, bytes) => sum + bytes, 0)).toBeGreaterThan(1024 * 1024);
    }
    if (mode === 'socket deadline') expect(elapsed).toBeLessThan(5_000);
    stalled.release();
    expect(h.errors).toEqual([]);
  }, 12_000);

it.runIf(process.platform === 'darwin')('reprojects tools on another page with directories found in exact item details', async () => {
  const id = 'om_private_directory_details';
  const directory = '/SYNTHETIC/PRIVATE/CROSS-TOOL';
  let full!: Record<string, unknown>;
  const h = await openThought(id, (accepted, _socket, direction) => {
    const source = toolHistory(accepted, 1, 'running');
    Object.assign(source.page.latestTurn.turn, { state: 'completed', outcome: 'success', completedAt: 4900 });
    const shell = source.page.items.at(-1)!;
    Object.assign(shell.body, { state: 'completed', input: { command: 'printf PUBLIC-COMMAND' } });
    full = { ...shell, body: { ...shell.body, input: { command: 'printf PUBLIC-COMMAND', cwd: directory } } };
    Object.assign(shell, { shortened: true });
    const neighboringTool = { ...shell, itemId: 'neighbor-tool', sequence: 18, sequenceIndex: 0, shortened: false,
      body: { kind: 'tool-call', callId: 'neighbor-call', name: 'feishu/fetch_doc', state: 'completed',
        input: { path: directory, publicFile: '/fixture/public.txt' },
        output: { head: 'PUBLIC-TOOL-RESULT ' + directory } } };
    const tail = direction !== 'before';
    const items = tail ? [neighboringTool] : source.page.items;
    const first = { epoch: accepted.chat!.epoch, sequence: items[0]!.sequence };
    const last = { epoch: accepted.chat!.epoch, sequence: items.at(-1)!.sequence };
    return { ...source, page: { ...source.page, direction, items, hasOlder: tail, hasNewer: !tail,
      submissions: tail ? [] : source.page.submissions,
      window: { oldest: first, newest: last, nextCursor: first } } };
  }, undefined, undefined, undefined, id => {
    expect(id).toBe(full.itemId);
    return { item: full };
  }, false);
  const read = createOrcaThoughtReader();
  const sample = await read(h.a, new AbortController().signal, performance.now() + 5000, undefined, true, true);
  expect(h.calls).toEqual(['status.get', 'agentSession.history', 'agentSession.history', 'agentSession.item']);
  expect(h.errors).toEqual([]);
  expect(sample).toMatchObject({ kind: 'own', ended: true, items: expect.arrayContaining([
    expect.objectContaining({ tool: 'shell', command: 'printf PUBLIC-COMMAND', expanded: true }),
    expect.objectContaining({ tool: 'feishu/fetch_doc', output: 'PUBLIC-TOOL-RESULT [REDACTED]' }),
  ]) });
  expect(JSON.stringify(sample)).toContain('/fixture/public.txt');
  expect(JSON.stringify(sample)).not.toContain(directory);
});

it.runIf(process.platform === 'darwin')('delivers a verified multi-tool answer before a bounded trace reconciliation, then paginates the same card', async () => {
  const diagnostic = vi.spyOn(log, 'localInfo');
  const nativeDocId = 'TestingExistingDoc123456';
  const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId }, 'long');
  const nativeName = 'feishu/fetch-doc';
  const id = 'om_execution_trace', terminalRead = gate(), releaseTerminal = gate();
  let ending = false;
  let finalSource!: ReturnType<typeof executionHistory>;
  await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: 105 }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `earlier ${index}` }))));
  await writeFile(marker('execution-native-name.json'), JSON.stringify(nativeName));
  const h = await openThought(id, a => {
    if (!ending) return executionHistory(a, trial.id, false, true, nativeName).result;
    finalSource = executionHistory(a, trial.id, true, true, nativeName);
    return finalSource.result;
  }, undefined, undefined, trial.text, async itemId => {
    expect(itemId).toBe(finalSource.expandedItem.itemId);
    terminalRead.release();
    await releaseTerminal.promise;
    return { item: finalSource.expandedItem };
  });
  expect((await row(id))?.executionTrial).toMatchObject({ id: trial.id, nativeTool: 'feishu-cn/fetch_doc', claimed: true });
  await h.inject(message('om_execution_duplicate', { sender: owner, text: trial.text }));
  expect(await row('om_execution_duplicate')).toBeUndefined();
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await vi.waitFor(() => expect(fake.content(id)).toContain('命令 · shell · 运行中'), poll);
  const originalButton = actionValue(id, '查看完整可见详情')!;
  const oldStop = actionValue(id, '停答')!;
  const originalDetailId = `call_${originalButton.entry}`;
  const replyId = (await row(id))!.dmLiveCard!.replyId!;
  const chatId = 'oc_dm_' + owner;
  const before = fake.content(id);
  await h.click(replyId, chatId, other, originalButton);
  await h.click('om_foreign_view', chatId, owner, originalButton);
  expect(fake.content(id)).toBe(before);
  ending = true;
  await release('wait');
  await terminalRead.promise;
  const final = await delivered(id);
  const answer = 'ACK-' + trial.text;
  expect(final.accepted?.baseline.entries).toHaveLength(78);
  const readWindow = JSON.parse(await readFile(marker('history.json'), 'utf8')).slice(-100);
  expect(readWindow.findIndex((entry: { text?: string }) => entry.text === h.a.prompt)).toBe(88);
  expect(readWindow.slice(10, 88)).toEqual(h.a.baseline.entries);
  expect(readWindow[90]).toEqual({ kind: 'tool', name: 'shell', state: 'completed', shortened: true });
  expect(readWindow[98]).toEqual({ kind: 'tool', name: nativeName, state: 'completed' });
  expect(final.verifiedAnswer?.text).toBe(answer);
  expect(executionElements(id).find(e => e.element_id === 'final_answer')?.text?.content).toBe(answer);
  expect(fake.visible(id)).toContain('可见');
  await h.click(replyId, chatId, owner, oldStop);
  expect((await row(id))?.stopRequestedBy).toBeUndefined();
  releaseTerminal.release();
  await vi.waitFor(() => expect(fake.visible(id)).toContain('9 条命令 · 1 次工具'), poll);
  expect(h.calls.filter(method => method === 'agentSession.item')).toHaveLength(1);
  expect((await row(id))?.dmLiveCard?.completedTrace?.rows).toHaveLength(11);
  expect((await row(id))?.dmLiveCard?.completedTrace?.rows[2]).toMatchObject({ output: finalSource.output });
  expect(await readFile(ledger.filePath, 'utf8')).not.toMatch(/INPUT-SECRET|OUTPUT-SECRET|(?:ARGV|SHELL|SOURCE|MCP)-.*SECRET|private-(row|call)/u);
  await h.click(replyId, chatId, owner, originalButton);
  expect(executionElements(id).find(e => e.element_id === originalDetailId)?.expanded).toBe(true);
  expect(fake.content(id)).not.toMatch(/INPUT-SECRET|OUTPUT-SECRET|(?:ARGV|SHELL)-.*SECRET/u);
  const firstNext = actionValue(id, '下一页记录')!;
  await h.click(replyId, chatId, owner, firstNext);
  expect(fake.content(id)).toContain(`工具 · ${nativeName}`);
  expect(fake.content(id)).not.toContain('PUBLIC-LONG-OUTPUT');
  const document = (await row(id))!.dmLiveCard!.completedTrace!.rows.find(item => 'tool' in item && item.tool === nativeName)!;
  const documentPanel = executionElements(id).find(element => element.element_id === `call_${document.id}`)!;
  await h.click(replyId, chatId, owner, documentPanel.elements!.find(element => element.tag === 'button')!.behaviors![0]!.value);
  expect(fake.content(id)).toContain('Public synthetic fetch_doc body. This line echoed [REDACTED].');
  expect(fake.content(id)).not.toContain(nativeDocId);
  await h.click(replyId, chatId, owner, actionValue(id, '上一页记录')!);
  const shown = (await row(id))!.dmLiveCard!.viewSequence;
  await h.act({ messageId: replyId, chatId, operator: { openId: owner }, action: { tag: 'button', value: firstNext },
    raw: { app_id: appId } } as unknown as Parameters<EventMap['cardAction']>[0]);
  expect((await row(id))!.dmLiveCard!.viewSequence).toBe(shown);
  const secondNext = actionValue(id, '下一页记录')!;
  expect(secondNext.v).not.toBe(firstNext.v);
  await h.click(replyId, chatId, owner, secondNext);
  expect(fake.content(id)).toContain(`工具 · ${nativeName}`);
  await h.click(replyId, chatId, owner, actionValue(id, '上一页记录')!);
  const longDetail = executionElements(id).filter(e => e.tag === 'collapsible_panel')[2]!;
  await h.click(replyId, chatId, owner, longDetail.elements!.find(e => e.tag === 'button')!.behaviors![0]!.value);
  const detailAfter = actionValue(id, '下一段')!;
  expect(detailAfter).toBeDefined();
  await h.click(replyId, chatId, owner, detailAfter);
  expect(fake.content(id)).toContain('PUBLIC-LONG-OUTPUT');
  const redactedCalls = (await row(id))!.dmLiveCard!.completedTrace!.rows.filter(item => 'tool' in item && item.output === '[REDACTED]');
  expect(redactedCalls).toHaveLength(5);
  for (const call of redactedCalls) {
    const selector = `call_${call.id}`;
    const panel = executionElements(id).find(element => element.element_id === selector)!;
    await h.click(replyId, chatId, owner, panel.elements!.find(element => element.tag === 'button')!.behaviors![0]!.value);
    expect(executionElements(id).find(element => element.element_id === selector)?.expanded).toBe(true);
    expect(fake.content(id)).not.toMatch(/(?:ARGV|SHELL)-.*SECRET/u);
  }
  expect(fake.updates.every(update => !/(?:ARGV|SHELL|SOURCE|MCP)-.*SECRET/u.test(update.content))).toBe(true);
  expect(Buffer.byteLength(fake.content(id)!)).toBeLessThan(30_000);
  expect(executionElements(id).find(e => e.element_id === 'final_answer')?.text?.content).toBe(answer);
  expect(fake.mounted.get(id)).toHaveLength(1);
  expect(sent()).toHaveLength(1);
  expect(h.errors).toEqual([]);
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-ingress', { app: 'matched', tag: 'button', kind: 'view' });
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-outcome', { kind: 'view', outcome: 'confirmed' });
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(replyId);
}, 12_000);

it.runIf(process.platform === 'darwin').each(['native read', 'classified command', 'swapped commands', 'repeated command',
  'native first', 'wrong document', 'wrong turn', 'wrong native identity'] as const)(
  'requires the approved v2 execution on its bound source turn (%s)', async mode => {
    const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId: 'TestingExistingDoc123456' }, 'long');
    const id = 'om_bound_trial', authorized = executionTrialCommands(trial.id, true);
    const nativeName = 'feishu/fetch-doc';
    await writeFile(marker('execution-native-name.json'), JSON.stringify(nativeName));
    if (mode === 'native read' || mode === 'classified command') {
      await writeFile(marker('execution-command-slot.json'), JSON.stringify({ index: 0, name: 'read' }));
    }
    if (mode === 'native first') await writeFile(marker('execution-native-first'), '');
    let ended = false;
    let expanded: ReturnType<typeof executionHistory>['expandedItem'];
    const h = await openThought(id, a => {
      const fixture = executionHistory(a, trial.id, ended, true, nativeName);
      expanded = fixture.expandedItem;
      if (!ended) return fixture.result;
      const first = fixture.result.page.items.find(item => item.itemId === 'private-row-0')!;
      const second = fixture.result.page.items.find(item => item.itemId === 'private-row-1')!;
      const native = fixture.result.page.items.find(item => item.itemId === 'private-row-9')!;
      const body = (item: Record<string, unknown>) => item.body as { name: string; input: Record<string, unknown>; mcpIdentity?: unknown };
      if (mode === 'native read') Object.assign(body(first), { name: 'read', input: { file_path: '/fixture/doc' } });
      if (mode === 'classified command') {
        Object.assign(body(first), { name: 'read', input: { command: "/bin/zsh -lc '" + authorized[0]!.replaceAll("'", "'\\''") + "'" } });
      }
      if (mode === 'repeated command' || mode === 'swapped commands') body(second).input.command = authorized[0];
      if (mode === 'swapped commands') body(first).input.command = authorized[1];
      if (mode === 'wrong document') body(native).input.doc_id = 'WrongFixtureDocument123';
      if (mode === 'wrong turn') first.turnScope = { kind: 'turn', turnItemId: 'neighbor-turn' };
      if (mode === 'wrong native identity') body(native).mcpIdentity = { server: 'feishu-cn', tool: 'fetch_doc' };
      return fixture.result;
    }, undefined, undefined, trial.text, () => ({ item: expanded }));
    ended = true;
    await release('wait');
    if (mode === 'classified command') {
      const result = await delivered(id);
      expect(result.verifiedAnswer).toMatchObject({ requestId: h.a.requestId, text: 'ACK-' + trial.text });
    } else {
      await vi.waitFor(async () => expect((await row(id))?.terminalFailure?.reasonCode).toBe('answer_unverifiable'), poll);
      expect((await row(id))?.verifiedAnswer).toBeUndefined();
      expect((await row(id))?.sentReply).toBeUndefined();
    }
    expect(h.errors).toEqual([]);
    expect(sent()).toHaveLength(1);
  }, 12_000);

it.runIf(process.platform === 'darwin').each(['neighbor name', 'wrong nonce'] as const)(
  'retains proven same-card trace on answer verification failure (%s)', async mismatch => {
    const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId: 'TestingExistingDoc123456' }, 'long');
    const id = 'om_execution_failed_trace', terminalRead = gate(), releaseTerminal = gate();
    const nativeName = 'feishu/fetch-doc';
    let ending = false;
    let finalSource!: ReturnType<typeof executionHistory>;
    await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: 105 }, (_, index) =>
      ({ kind: 'message', role: 'assistant', text: `earlier ${index}` }))));
    await writeFile(marker('execution-native-name.json'), JSON.stringify(mismatch === 'neighbor name' ? 'feishu/fetch-docs' : nativeName));
    if (mismatch === 'wrong nonce') await writeFile(marker('execution-wrong-nonce'), '');
    const h = await openThought(id, async a => {
      if (!ending) return executionHistory(a, trial.id, false, true, nativeName).result;
      finalSource = executionHistory(a, trial.id, true, true, nativeName);
      terminalRead.release();
      await releaseTerminal.promise;
      return finalSource.result;
    }, undefined, undefined, trial.text, () => ({ item: finalSource.expandedItem }));
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await vi.waitFor(() => expect(fake.content(id)).toContain('命令 · shell · 运行中'), poll);
    ending = true;
    await release('wait');
    await terminalRead.promise;
    await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.update).toMatchObject({ frame: 'failed', applied: true }), poll);
    const failed = (await row(id))!;
    expect(failed.terminalFailure?.reasonCode).toBe('answer_unverifiable');
    expect(failed.answerTerminal).toMatchObject({ requestId: h.a.requestId, runtimeId: h.a.runtimeId, status: 'done', turn: 'own', outcome: 'success' });
    expect(failed.verifiedAnswer).toBeUndefined();
    expect(failed.sentReply).toBeUndefined();
    expect(fake.content(id)).not.toContain('final_answer');
    expect(fake.content(id)).toContain('Thought');
    releaseTerminal.release();
    await vi.waitFor(() => expect(fake.visible(id)).toContain('9 条命令 · 1 次工具'), poll);
    expect(fake.content(id)).toContain('未能取得可发送的答案');
    expect(fake.content(id)).not.toContain('final_answer');
    const complete = (await row(id))!;
    expect(complete.dmLiveCard?.completedTrace?.rows).toHaveLength(11);
    expect(complete.dmLiveCard!.viewSequence).toBeGreaterThan(failed.dmLiveCard!.update!.sequence);
    expect(complete.dmLiveCard!.replyId).toBe(failed.dmLiveCard!.replyId);
    const next = actionValue(id, '下一页记录')!;
    const reply = complete.dmLiveCard!.replyId!;
    const chat = 'oc_dm_' + owner;
    await h.click(reply, chat, other, next);
    expect(fake.content(id)).not.toContain(`工具 · ${nativeName}`);
    await h.click(reply, chat, owner, next);
    expect(fake.content(id)).toContain(`工具 · ${nativeName}`);
    h.controls.ownerRefreshState = 'failed';
    const previouslyShown = fake.content(id);
    await h.click(reply, chat, owner, actionValue(id, '上一页记录')!);
    expect(fake.content(id)).toBe(previouslyShown);
    expect(service.events('reply', id)).toHaveLength(0);
    expect(fake.mounted.get(id)).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    expect(h.errors).toEqual([]);
  }, 12_000);

it.runIf(process.platform === 'darwin')('acknowledges pagination on the WebSocket before updating the original CardKit entity', async () => {
  const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId: 'TestingExistingDoc123456' }, 'long');
  const id = 'om_execution_page_ack';
  let ending = false;
  let source!: ReturnType<typeof executionHistory>;
  const h = await openThought(id, a => {
    source = executionHistory(a, trial.id, ending, true);
    return source.result;
  }, undefined, undefined, trial.text, () => ({ item: source.expandedItem }));
  ending = true;
  await release('wait');
  const final = await delivered(id);
  await vi.waitFor(() => expect(fake.visible(id)).toContain('9 条命令 · 1 次工具'), poll);
  const { cardId, replyId } = final.dmLiveCard!;
  const chat = 'oc_dm_' + owner;
  const first = actionValue(id, '下一页记录')!;
  const before = fake.updates.length;
  const preInteraction = { ...fake.entities.get(cardId!)! };
  let beforeAck = true;
  fake.afterUpdate = async () => {
    // Model Feishu accepting the entity write while the interaction keeps
    // rendering its earlier view. This fixture does not infer live behavior.
    if (beforeAck) Object.assign(fake.entities.get(cardId!)!, { text: preInteraction.text, content: preInteraction.content });
  };
  const acknowledgements: Array<{ code: number; data?: string }> = [];
  await h.clickViaWs(ack => { beforeAck = false; acknowledgements.push(ack); }, replyId!, chat, owner, first);
  expect(fake.updates).toHaveLength(before);
  expect(acknowledgements).toEqual([{ code: 200, data: Buffer.from('{}').toString('base64') }]);
  await vi.waitFor(() => expect(fake.content(id)).toContain('工具 · feishu-cn/fetch_doc'), poll);
  await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.viewWrite).toBeUndefined(), poll);
  expect(fake.updates).toHaveLength(before + 1);
  const next = fake.updates[before]!;
  expect(next).toMatchObject({ cardId, sequence: preInteraction.sequence + 1, uuid: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
  expect((await row(id))?.dmLiveCard).toMatchObject({ cardId, replyId, update: final.dmLiveCard!.update });
  expect(executionElements(id).find(e => e.element_id === 'final_answer')?.text?.content).toBe(final.verifiedAnswer?.text);

  const prev = actionValue(id, '上一页记录')!;
  const queued = vi.mocked(OrcaLiveCards.prototype.queueViewAfterCallback);
  const index = queued.mock.calls.length;
  await h.clickViaWs(() => { h.controls.ownerRefreshState = 'failed'; }, replyId!, chat, owner, prev);
  await queued.mock.results[index]!.value;
  expect(fake.updates).toHaveLength(before + 1);
  expect((await row(id))?.dmLiveCard?.viewSequence).toBe(next.sequence);
  expect(fake.mounted.get(id)).toHaveLength(1);
  expect(sent()).toHaveLength(1);
}, 12_000);

it.runIf(process.platform === 'darwin').each(['interaction rejection', 'unknown before apply', 'lost success receipt', 'twice unknown', 'revoked'] as const)(
  'keeps pagination usable and ordered after %s on the same SDK callback path', async failure => {
    const trial = await armTrial({ nativeTool: 'feishu-cn/fetch_doc', nativeDocId: 'TestingExistingDoc123456' }, 'long');
    const id = 'om_execution_page_replay';
    let ending = false;
    let source!: ReturnType<typeof executionHistory>;
    const h = await openThought(id, a => {
      source = executionHistory(a, trial.id, ending, true);
      return source.result;
    }, undefined, undefined, trial.text, () => ({ item: source.expandedItem }));
    ending = true;
    await release('wait');
    const final = await delivered(id);
    await vi.waitFor(() => expect(fake.visible(id)).toContain('9 条命令 · 1 次工具'), poll);
    const value = actionValue(id, '下一页记录')!;
    const reply = final.dmLiveCard!.replyId!;
    const chat = 'oc_dm_' + owner;
    const before = fake.updates.length;
    const firstEvent = 'ev_first_page';
    if (failure === 'interaction rejection') {
      fake.beforeUpdate = async () => {
        fake.beforeUpdate = undefined;
        throw Object.assign(new Error('synthetic interaction rejection'), { response: { data: { code: 200810 } } });
      };
    } else if (failure === 'lost success receipt') {
      fake.afterUpdate = async () => { fake.afterUpdate = undefined; throw new Error('synthetic lost receipt'); };
    } else {
      fake.beforeUpdate = async () => {
        if (failure !== 'twice unknown') fake.beforeUpdate = undefined;
        throw new Error('synthetic request outcome unknown');
      };
    }
    await h.click(reply, chat, owner, value, appId, firstEvent);
    const first = fake.updates[before]!;
    expect((await row(id))?.dmLiveCard?.viewWrite).toMatchObject({ sequence: first.sequence, uuid: first.uuid,
      outcome: failure === 'interaction rejection' ? 'interaction_busy' : 'unknown' });
    if (failure === 'interaction rejection') {
      await vi.waitFor(() => expect(fake.updates).toHaveLength(before + 2), poll);
      expect(fake.updates[before + 1]!.sequence).toBeGreaterThan(first.sequence);
      expect(fake.updates[before + 1]!.uuid).not.toBe(first.uuid);
    } else {
      await h.click(reply, chat, owner, value, appId, firstEvent);
      expect(fake.updates).toHaveLength(before + 1);
      if (failure === 'revoked') h.controls.ownerRefreshState = 'failed';
      await h.click(reply, chat, owner, value, appId, 'ev_second_page');
      expect(fake.updates).toHaveLength(before + (failure === 'revoked' ? 1 : 2));
      if (failure !== 'revoked') expect(fake.updates[before + 1]).toEqual(first);
    }
    if (failure !== 'twice unknown' && failure !== 'revoked') {
      await vi.waitFor(() => expect(fake.content(id)).toContain('工具 · feishu-cn/fetch_doc'), poll);
      expect(executionElements(id).find(e => e.element_id === 'final_answer')?.text?.content).toBe(final.verifiedAnswer?.text);
    } else expect(fake.content(id)).not.toContain('工具 · feishu-cn/fetch_doc');
    await h.click(reply, chat, owner, value, appId, 'ev_third_page');
    expect(fake.updates).toHaveLength(before + (failure === 'revoked' ? 1 : 2));
    expect(fake.mounted.get(id)).toHaveLength(1);
    expect(sent()).toHaveLength(1);
    expect(h.errors).toEqual([]);
  }, 12_000);

it.runIf(process.platform === 'darwin')('refuses a missing, revoked, or unverified execution grant without widening the request', async () => {
  const trial = await armTrial({ nativeTool: 'list_mcp_resources' }, 'execution');
  const h = await open(true, true, true, undefined, [owner, other]);
  await h.inject(message('om_execution_wrong_source', { sender: other, text: trial.text }));
  expect(await row('om_execution_wrong_source')).toBeUndefined();
  expect(sent()).toHaveLength(0);
  await writeFile(marker('missing-execution-tool'), '');
  const id = 'om_execution_bad_answer';
  await h.inject(message(id, { sender: owner, text: trial.text }));
  await vi.waitFor(async () => expect((await row(id))?.terminalFailure?.reasonCode).toBe('answer_unverifiable'), poll);
  expect((await row(id))?.verifiedAnswer).toBeUndefined();
  await rm(trial.ticket);
  await h.inject(message('om_execution_revoked', { sender: owner, text: trial.text }));
  expect(await row('om_execution_revoked')).toBeUndefined();
  expect(sent()).toHaveLength(1);
}, 12_000);

it('binds the stop button to the authenticated card and records exactly one durable stop', async () => {
  const diagnostic = vi.spyOn(log, 'localInfo');
  const h = await open(true, true, true, undefined, [owner, other]);
  await hold('wait');
  const id = 'om_execution_stop';
  await h.inject(message(id, { sender: owner, text: 'tokA' }));
  const a = await accepted(id);
  await vi.waitFor(() => expect(fake.content(id)).toContain('停答'), poll);
  const payload = actionValue(id, '停答')!;
  const replyId = (await row(id))!.dmLiveCard!.replyId!;
  const chatId = 'oc_dm_' + owner;
  await h.click(replyId, chatId, other, payload);
  await h.click('om_wrong_reply', chatId, owner, payload);
  expect((await row(id))?.stopRequestedBy).toBeUndefined();
  await h.click(replyId, chatId, owner, payload);
  const stopped = (await row(id))!;
  expect(stopped.stopRequestedBy).toBeDefined();
  expect(stopped.accepted).toEqual(a);
  const action = { tag: 'button', value: payload };
  await h.act({ messageId: replyId, chatId, operator: { openId: owner }, action,
    raw: { app_id: 'cli_wrong_app' } } as unknown as Parameters<EventMap['cardAction']>[0]);
  await h.act({ messageId: replyId, chatId, operator: { openId: owner },
    action: { tag: 'unsupported-private-tag', value: { opaque: 'arbitrary-client-value' } } } as unknown as Parameters<EventMap['cardAction']>[0]);
  await h.click(replyId, chatId, owner, payload);
  await vi.waitFor(() => expect(service.events('reply', id)).toHaveLength(1), poll);
  expect(JSON.stringify(service.events('reply', id))).toContain('Orca 运行取消未获确认');
  await release('wait');
  await contents(id, '已停止发送答案');
  await settledReactions(id);
  await vi.waitFor(async () => expect(await row(id)).toMatchObject({
    status: 'failed_terminal', terminalFailure: { phase: 'answer', reasonCode: 'stopped' },
    stoppedTerminal: { requestId: a.requestId, orcaSessionId: a.orcaSessionId, runtimeId: a.runtimeId,
      status: 'done', turn: 'own', outcome: 'success' },
  }), poll);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await row(id))?.stopRequestedBy).toBe(stopped.stopRequestedBy);
  expect((await row(id))?.stopHomeSettled).toBeUndefined();
  expect((await row(id))?.sentReply).toBeUndefined();
  expect(sent()).toHaveLength(1);
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-ingress', { app: 'matched', tag: 'button', kind: 'stop' });
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-ingress', { app: 'mismatch', tag: 'button', kind: 'stop' });
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-ingress', { app: 'missing', tag: 'unsupported', kind: 'invalid' });
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-outcome', { kind: 'stop', outcome: 'binding_denied' });
  expect(diagnostic).toHaveBeenCalledWith('orca', 'card-callback-outcome', { kind: 'stop', outcome: 'stop_recorded' });
  const logged = JSON.stringify(diagnostic.mock.calls);
  for (const privateValue of [replyId, chatId, owner, appId, 'cli_wrong_app', 'unsupported-private-tag', 'arbitrary-client-value', payload.token]) {
    expect(logged).not.toContain(privateValue);
  }
}, 12_000);

it.runIf(process.platform === 'darwin').each(['text-shared', 'card', 'lost-receipt', 'changed-turn', 'cleared'] as const)(
  'only attempts the original named Desktop Stop through %s', async mode => {
    const id = 'om_desktop_original';
    const turnId = '01a259e7-fcba-7612-b5ed-82501c0a9a43';
    let stopReads = 0;
    let writes = 0;
    let interrupted = false;
    const stale = mode === 'changed-turn' || mode === 'cleared';
    const shared = mode === 'text-shared' || mode === 'lost-receipt';
    const h = await openThought(id, async a => {
      const sample = thoughtHistory(a, 1, 'running');
      const original = sample.page.submissions[0]!;
      const body = sample.page.latestTurn.turn;
      const turn = Object.assign(body, { turnId });
      if (shared) sample.page.submissions.push({ ...original, clientMessageId: 'different-steer', providerItemId: 'orca:different-steer',
        ...{ answeredInTurn: { via: 'steer', turnItemId: sample.page.latestTurn.itemId } } });
      if ((await row(id))?.stopRequestedBy && ++stopReads >= 2 && stale) {
        if (mode === 'cleared') sample.page.epoch = 'replaced-epoch';
        else turn.turnId = '01a259e7-fcba-7612-b5ed-82501c0a9a44';
      }
      if (interrupted) Object.assign(turn, { state: 'interrupted', outcome: 'cancellation' });
      return sample;
    }, '1.4.298', 15_000, 'tokA', undefined, true, async (params, socket) => {
      writes++;
      const current = (await row(id))!;
      const sessionId = current.accepted!.chat!.sessionId;
      const expectedRuntimeFence = current.accepted!.chat!.fence + 1;
      expect(params.turnId).toBe(turnId);
      expect(params.envelope).toEqual({ sessionId, expectedRuntimeFence,
        clientOperationId: expect.stringMatching(/^\d{13}-[0-9a-f]{32}$/),
        payloadFingerprint: createHash('sha256').update(canonicalizeJcs({ method: 'agentSession.cancel', sessionId,
          fields: { turnId } })).digest('hex') });
      expect(current.desktopStop).toEqual({ state: 'reserved', turn: { turnId, itemId: 'codex:current-turn', fence: expectedRuntimeFence } });
      interrupted = true;
      if (mode === 'lost-receipt') socket.destroy();
      return { ok: true, replayed: false, value: { turnId, cancelled: true } };
    });
    await vi.waitFor(() => expect(fake.content(id)).toContain('停答'), poll);
    const payload = actionValue(id, '停答')!;
    const reply = (await row(id))!.dmLiveCard!.replyId!;
    const stopText = (key: string, sender = owner, target = id) => {
      const incoming = message(key, { sender, text: '/stop' });
      incoming.message.parent_id = target;
      return h.inject(incoming);
    };
    await h.click(reply, 'oc_dm_' + owner, other, payload);
    await stopText('om_wrong_identity', other);
    await stopText('om_wrong_target', owner, 'om_unrelated');
    expect((await row(id))?.desktopStop).toBeUndefined();
    expect(writes).toBe(0);
    if (mode === 'card') await h.click(reply, 'oc_dm_' + owner, owner, payload);
    else await stopText('om_desktop_stop');
    await stopText('om_desktop_stop');
    await h.click(reply, 'oc_dm_' + owner, owner, payload);
    await vi.waitFor(async () => expect((await row(id))?.desktopStop?.state).toBe(stale ? 'unknown' : mode === 'lost-receipt' ? 'unknown' : 'accepted'), poll);
    expect(writes).toBe(stale ? 0 : 1);
    const snapshots = process.env.ITEM123_TEST_SNAPSHOT_DIR;
    if (mode === 'lost-receipt') {
      if (snapshots) await copyFile(ledger.filePath, join(snapshots, 'lost-receipt-before-restart.json'));
      await channel?.disconnect();
      const reconnected = await open(true, true, true, 15_000, [owner]);
      await vi.waitFor(() => expect(waits(h.a.requestId)).toHaveLength(2), poll);
      expect(writes).toBe(1);
      expect((await row(id))?.desktopStop?.state).toBe('unknown');
      if (snapshots) await copyFile(ledger.filePath, join(snapshots, 'lost-receipt-after-restart.json'));
      Object.assign(h, reconnected);
    }
    if (!stale) await writeFile(marker('override-wait.json'), JSON.stringify({ code: 0, wanted: h.a.requestId,
      wire: { ok: true, _meta: { runtimeId: h.a.runtimeId }, result: { requestId: h.a.requestId, orcaSessionId: h.a.orcaSessionId,
        status: 'done', turn: shared ? 'shared' : 'own', outcome: 'cancellation' } } }));
    await release('wait');
    await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
    if (!stale) {
      const settled = shared ? { desktopStop: { state: 'stopped', shared: { homeSettled: true, proof: { turn: 'shared', desktopStop: { turnId } } } } }
        : { desktopStop: { state: 'stopped' }, bodylessHomeSettled: true };
      await vi.waitFor(async () => expect(await row(id)).toMatchObject(settled), poll);
      if (snapshots) await copyFile(ledger.filePath, join(snapshots, mode + '-settled.json'));
    }
    await contents(id, '已停止发送答案');
    expect((await row(id))?.sentReply).toBeUndefined();
    await stopText('om_late_stop');
    await h.click(reply, 'oc_dm_' + owner, owner, payload);
    await release('wait');
    await h.inject(message('om_desktop_next', { sender: owner, text: 'tokB' }));
    await delivered('om_desktop_next');
    expect(sent()).toHaveLength(2);
    expect(writes).toBe(stale ? 0 : 1);
    expect(h.errors).toEqual([]);
  }, 16_000);

it.runIf(process.platform === 'darwin').each([
  'text', 'text after restart', 'tools', 'tools restored prefix', 'shortened cancelled tail', 'foreign opener', 'not idle',
  'changed overlap', 'lost overlap', 'truncated answer',
] as const)('checks a limited read following a Desktop Stop (%s)', async mode => {
  const originalId = 'om_long_stop_a';
  const nextId = 'om_desktop_next';
  const turnId = '01a259e7-fcba-7612-b5ed-82501c0a9a43';
  let interrupted = false;
  let writes = 0;
  const h = await openThought(originalId, a => {
    const sample = thoughtHistory(a, 1, 'running');
    Object.assign(sample.page.latestTurn.turn, { turnId }, interrupted && { state: 'interrupted', outcome: 'cancellation' });
    if (interrupted) sample.page.working = mode === 'not idle';
    return sample;
  }, undefined, undefined, 'tokA', undefined, true, () => {
    writes++;
    interrupted = true;
    return { ok: true, replayed: false, value: { turnId, cancelled: true } };
  });
  const stop = message('om_long_stop', { sender: owner, text: '/stop' });
  stop.message.parent_id = originalId;
  await h.inject(stop);
  await vi.waitFor(() => expect(writes).toBe(1), poll);
  await writeFile(marker('override-wait.json'), JSON.stringify({ code: 0, wanted: h.a.requestId,
    wire: { ok: true, _meta: { runtimeId: h.a.runtimeId }, result: { requestId: h.a.requestId, orcaSessionId: h.a.orcaSessionId,
      status: 'done', turn: 'own', outcome: 'cancellation' } } }));
  await release('wait');
  await vi.waitFor(async () => expect(await row(originalId)).toMatchObject({ desktopStop: { state: 'stopped' }, bodylessHomeSettled: true }), poll);

  const toolRequest = mode.startsWith('tools');
  const restoredPrefix = mode === 'tools restored prefix';
  const old: Record<string, unknown>[] = Array.from({ length: restoredPrefix ? 60 : 120 }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `transcript-${index}` }));
  if (!restoredPrefix) old[old.length - 20] = { kind: 'tool', name: 'shell', state: 'completed', shortened: true };
  old.push({ kind: 'message', role: 'user', text: mode === 'foreign opener' ? 'foreign question' : h.a.prompt });
  if (mode === 'shortened cancelled tail') old.push({ kind: 'tool', name: 'shell', state: 'completed', shortened: true });
  old.push({ kind: 'tool', name: 'shell', state: 'failed' });
  await writeFile(marker('history.json'), JSON.stringify(old));
  await hold('interrupted-cli-read');
  await hold('wait');
  if (mode === 'text after restart') await hold('read');
  const reads = () => readLines<{ verb: string; limit: number; entries: number }>(marker('calls.jsonl')).filter(call => call.verb === 'read');
  const priorReads = reads().length;
  await h.inject(message(nextId, { sender: owner, text: toolRequest ? '/tools fixture tokB' : 'tokB' }));
  if (mode === 'text after restart') {
    await vi.waitFor(async () => expect((await row(nextId))?.dmLiveCard?.replyId).toBeTruthy(), poll);
    expect(await row(nextId)).toMatchObject({ status: 'received' });
    expect((await row(nextId))?.prepared).toBeUndefined();
    await channel?.disconnect();
    Object.assign(h, await open(true, true, true, 15_000, [owner]));
    await release('read');
  }
  if (['shortened cancelled tail', 'foreign opener', 'not idle'].includes(mode)) {
    await vi.waitFor(async () => {
      expect(reads().length).toBeGreaterThan(priorReads);
      expect(await row(nextId)).toMatchObject({ status: 'received' });
    }, poll);
    expect((await row(nextId))?.accepted).toBeUndefined();
    expect(sent()).toHaveLength(1);
    return;
  }
  const b = await accepted(nextId);
  expect(b.baseline).toEqual({ entries: old.slice(toolRequest ? -50 : -98), limited: true });
  if (mode === 'changed overlap') old[old.length - 1]!.name = 'read';
  await writeFile(marker('history.json'), JSON.stringify([...old,
    { kind: 'message', role: 'user', text: b.prompt },
    ...(toolRequest || mode === 'lost overlap' ? [{ kind: 'tool', name: 'read', state: 'completed' }] : []),
    { kind: 'message', role: 'assistant', text: `[bridge-reply ${b.nonce}]\nACK-B\n[/bridge-reply ${b.nonce}]`,
      ...(mode === 'truncated answer' && { shortened: true }) },
  ]));
  await release('wait');
  if (['changed overlap', 'lost overlap', 'truncated answer'].includes(mode)) {
    await vi.waitFor(async () => expect((await row(nextId))?.terminalFailure?.reasonCode).toBe('answer_unverifiable'), poll);
    expect((await row(nextId))?.verifiedAnswer).toBeUndefined();
    expect((await row(nextId))?.sentReply).toBeUndefined();
  } else {
    const deliveredB = await delivered(nextId);
    expect(deliveredB.verifiedAnswer?.text).toBe('ACK-B');
    expect(deliveredB.accepted?.requestId).toBe(b.requestId);
    const snapshots = process.env.ITEM123_TEST_SNAPSHOT_DIR;
    if (snapshots) await copyFile(ledger.filePath, join(snapshots, `limited-${mode.replaceAll(' ', '-')}-settled.json`));
  }
  expect(sent()).toHaveLength(2);
  expect(writes).toBe(1);
  expect(h.errors).toEqual([]);
}, 16_000);

it.runIf(process.platform === 'darwin')('keeps the pure Thought lifecycle for an ordinary owner DM', async () => {
  const id = 'om_owner_thought';
  let ended = false;
  const h = await openThought(id, a => {
    const fixture = thoughtHistory(a, ended ? 2 : 1, ended ? 'completed' : 'running');
    const { kind: _kind, ...turn } = fixture.page.latestTurn.turn;
    const lifecycle = { ...turn, ...(ended && { state: 'completed', outcome: 'success', completedAt: 4_900, durationMs: 4_000 }) };
    fixture.page.latestTurn.turn = lifecycle as typeof fixture.page.latestTurn.turn;
    Object.assign(fixture.page.items[3]!, { body: { ...lifecycle, kind: 'turn' }, revision: ended ? 2 : 1 });
    return fixture;
  }, undefined, undefined, 'tokA');
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await vi.waitFor(() => expect(fake.content(id)).toContain('思考中'), poll);
  ended = true;
  await release('wait');
  const result = await delivered(id);
  await vi.waitFor(() => expect(fake.content(id)).toContain('Thought · 2.2s'), poll);
  expect(fake.visible(id)).toContain('耗时 4.0s · 0 条命令 · 0 次工具');
  expect(result.verifiedAnswer?.text).toBe('ACK-A');
  expect(sent()[0]?.prompt).toContain('Use no outer code fence or tools.');
  expect(sent()[0]?.prompt).not.toContain('owner explicitly enabled');
  expect(fake.content(id)).not.toContain('PRIVATE-THOUGHT');
  expect(h.errors).toEqual([]);
}, 12_000);

it('binds an ordinary explicit /tools request to the original owner and keeps neighboring questions on default access', async () => {
  const h = await open(true, true, true, undefined, [owner, other]);
  const explicit = '/tools Read the safe synthetic sample';
  await h.inject(message('om_explicit_tool_foreign', { sender: other, text: explicit }));
  expect(await row('om_explicit_tool_foreign')).toBeUndefined();
  await h.inject(message('om_explicit_tool_request', { sender: owner, text: explicit }));
  await vi.waitFor(async () => {
    const r = await row('om_explicit_tool_request');
    expect({ status: r?.status, reason: r?.terminalFailure?.reasonCode ?? r?.uncertainty?.reasonCode,
      prepared: !!r?.prepared, admitted: !!r?.accepted, sent: sent().length }).toMatchObject({ admitted: true, sent: 1 });
  }, poll);
  const tool = await delivered('om_explicit_tool_request');
  expect(tool.toolRequest).toEqual({ profile: 'stage2', claimed: true });
  expect(tool.verifiedAnswer?.text).toBe('ACK-A');
  expect(sent()[0]?.prompt).toContain('The owner explicitly enabled the existing Home tools for this request.');
  expect(sent()[0]?.prompt).not.toContain('/tools');
  await h.inject(message('om_explicit_tool_request', { sender: owner, text: explicit }));
  await h.inject(message('om_explicit_tool_neighbor', { sender: owner, text: 'tokB' }));
  const plain = await delivered('om_explicit_tool_neighbor');
  expect(plain.toolRequest).toBeUndefined();
  expect(sent()).toHaveLength(2);
  expect(sent()[1]?.prompt).toContain('Use no outer code fence or tools.');
  expect(sent()[1]?.prompt).not.toContain('owner explicitly enabled');
}, 12_000);

it.each(['matching', 'different nonce', 'duplicate prior nonce', 'changed adjacent baseline'] as const)(
  'checks the exact /tools answer when a full post-read restores older history (%s)', async mode => {
    const old = Array.from({ length: 60 }, (_, index) => ({ kind: 'message', role: 'assistant', text: `baseline-${index}` }));
    await writeFile(marker('history.json'), JSON.stringify(old));
    await hold('wait');
    const h = await open(true, true, true, undefined, [owner]);
    const id = 'om_execution_complete_window';
    await h.inject(message(id, { sender: owner, text: '/tools read the synthetic fixture' }));
    const receipt = await accepted(id);
    expect(receipt.baseline).toEqual({ entries: old.slice(-50), limited: true });
    const nonce = mode === 'different nonce' ? '99999999-9999-4999-8999-999999999999' : receipt.nonce;
    if (mode === 'duplicate prior nonce') old[0]!.text = `[bridge-reply ${receipt.nonce}]`;
    if (mode === 'changed adjacent baseline') old[59]!.text = 'changed adjacent baseline';
    await writeFile(marker('history.json'), JSON.stringify([...old,
      { kind: 'message', role: 'user', text: receipt.prompt }, { kind: 'tool', name: 'shell', state: 'completed' },
      { kind: 'message', role: 'assistant', text: `[bridge-reply ${nonce}]\nACK-A\n[/bridge-reply ${nonce}]` },
    ]));
    await release('wait');
    if (mode === 'matching') {
      const result = await delivered(id);
      expect(result.verifiedAnswer).toMatchObject({ requestId: receipt.requestId, text: 'ACK-A' });
    } else {
      await vi.waitFor(async () => expect((await row(id))?.terminalFailure?.reasonCode).toBe('answer_unverifiable'), poll);
      expect((await row(id))?.verifiedAnswer).toBeUndefined();
      expect((await row(id))?.sentReply).toBeUndefined();
    }
    const reads = readLines<{ verb: string; limit: number; entries: number }>(marker('calls.jsonl')).filter(call => call.verb === 'read');
    expect(reads.map(({ entries, limit }) => [entries, limit])).toEqual([[60, 50], ...reads.slice(1).map(() => [63, 100])]);
    expect(sent()).toHaveLength(1);
  }, 12_000);

it.runIf(process.platform === 'darwin').each(['other profile', 'unnamed ticket', 'unnamed running profile'] as const)(
  'does not bind a tool trial with %s on the same App, root, Home and PID', async mode => {
    const trial = await armTrial(mode === 'unnamed ticket' ? { profile: undefined } : {});
    const id = 'om_trial_profile';
    const h = await open(true, true, true, undefined, [owner], mode === 'other profile' ? 'alternate-stage2' : 'stage2');
    if (mode === 'unnamed running profile') h.controls.profile = '';
    await h.inject(message(id, { sender: owner, text: trial.text }));
    const final = await delivered(id);
    expect(final.toolTrial).toBeUndefined();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.prompt).toContain('Use no outer code fence or tools.');
    expect(sent()[0]?.prompt).not.toContain(toolTrialCommand(trial.id));
    await settledReactions(id);
  }, 10000);

it.runIf(process.platform === 'darwin')('verifies a one-tool trial at a full count-limited answer window', async () => {
  const trial = await armTrial();
  const id = 'om_trial_full_window';
  await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: 105 }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `historical message ${index}` }))));
  const h = await open(true, true, true, undefined, [owner]);
  await h.inject(message(id, { sender: owner, text: trial.text }));
  await vi.waitFor(async () => expect(['outbound_sent', 'failed_terminal']).toContain((await row(id))?.status), poll);
  const final = await row(id);
  const reads = readLines<{ verb: string; limit: number; entries: number }>(marker('calls.jsonl')).filter(call => call.verb === 'read');
  expect(final?.status).toBe('outbound_sent');
  expect(reads.map(({ limit, entries }) => ({ limit, entries }))).toEqual([{ limit: 97, entries: 105 }, { limit: 100, entries: 108 }]);
  expect(final?.accepted?.baseline).toMatchObject({ limited: true });
  expect(final?.accepted?.baseline.entries).toHaveLength(97);
  expect(final?.verifiedAnswer?.text).toBe('ACK-' + trial.text + '\n\n工具 · shell 已完成（1 次）');
  expect(final?.dmLiveCard?.replyId).toBe(final?.sentReply?.feishuMessageId);
  expect(sent()).toHaveLength(1);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  await settledReactions(id);
}, 12000);

it('mounts the execution card before sending a separate formal reply to the original', async () => {
  const id = 'om_split_answer';
  await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: 120 }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `historical message ${index}` }))));
  const progressReceipt = gate();
  fake.mountReceipt.set(id, progressReceipt.promise);
  const h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('answer_verified'), poll);
  expect(fake.mounts).toHaveLength(1);
  expect(service.events('reply', id)).toHaveLength(0);
  progressReceipt.release();
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
  const final = (await row(id))!;
  expect(final.dmLiveCard).toMatchObject({ splitAnswer: true, replyId: 'om_visible_' + id,
    update: { frame: 'completed', applied: true } });
  expect(final.sentReply?.feishuMessageId).toBe('om_out_' + id);
  expect(final.accepted?.baseline).toMatchObject({ limited: true });
  expect(final.accepted?.baseline.entries).toHaveLength(74);
  const reads = readLines<{ verb: string; limit: number; entries: number }>(marker('calls.jsonl')).filter(call => call.verb === 'read');
  expect(reads.map(({ limit, entries }) => ({ limit, entries }))).toEqual([{ limit: 74, entries: 120 }, { limit: 100, entries: 123 }]);
  expect(fake.visible(id)).toBe('执行完成');
  expect(service.events('reply', id)).toEqual([expect.objectContaining({ request: {
    path: { message_id: id },
    data: { msg_type: 'post', uuid: final.dispatchToken,
      content: JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'md', text: 'ACK-A' }]] } }) },
  } })]);
  expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(6);
}, 12000);

it('resumes the second reply after the execution card update loses its receipt on restart', async () => {
  const id = 'om_split_restart';
  fake.beforeUpdate = async value => {
    if (value === '执行完成') throw new Error('synthetic update transport loss');
  };
  const h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await vi.waitFor(() => expect(fake.updates.some(update => update.text === '执行完成')).toBe(true), poll);
  expect((await row(id))?.dmLiveCard?.replyId).toBe('om_visible_' + id);
  expect(service.events('reply', id)).toHaveLength(0);
  await channel?.disconnect();
  fake.beforeUpdate = undefined;
  await open(true, true, undefined, undefined, [allowed], 'stage2');
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
  expect(fake.mounts).toHaveLength(1);
  expect(fake.visible(id)).toBe('执行完成');
  expect(service.events('reply', id)).toHaveLength(1);
  expect(sent()).toHaveLength(1);
}, 12000);

it('does not send another formal reply when its transport result is unknown', async () => {
  const id = 'om_split_reply_unknown', successor = 'om_split_next';
  service.lostReplyReceipts.add(id);
  let h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await vi.waitFor(async () => expect((await row(id))?.uncertainty).toMatchObject({ phase: 'outbound', reasonCode: 'reply_unknown' }), poll);
  await channel?.disconnect();
  h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await h.inject(message(successor, { text: 'tokB' }));
  await vi.waitFor(async () => expect((await row(successor))?.status).toBe('outbound_sent'), poll);
  expect(service.events('reply-effect-without-receipt', id)).toHaveLength(1);
  expect(service.events('reply', id)).toHaveLength(1);
  expect(fake.mounts.filter(reply => reply.path.message_id === id)).toHaveLength(1);
  expect(sent()).toHaveLength(2);
}, 12000);

it('holds back the separate reply after a stop wins the completed-card race', async () => {
  const id = 'om_split_stop', stopId = 'om_split_stop_event';
  const completing = gate(), finish = gate();
  fake.beforeUpdate = value => {
    if (value === '执行完成') { completing.release(); return finish.promise; }
  };
  const h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await completing.promise;
  const stop = message(stopId, { text: '/stop' });
  stop.message.parent_id = id;
  await h.inject(stop);
  await vi.waitFor(async () => expect((await row(id))?.stopRequestedBy).toBeTruthy(), poll);
  finish.release();
  await contents(id, '已停止发送答案');
  expect(service.events('reply', id)).toHaveLength(0);
  expect((await row(id))?.sentReply).toBeUndefined();
  expect(fake.mounts).toHaveLength(1);
}, 12000);

it('prevents a second visible execution card after an unconfirmed mount', async () => {
  const id = 'om_split_mount_unknown', next = 'om_split_mount_next';
  fake.lostMount.add(id);
  let h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('answer_verified'), poll);
  expect((await row(id))?.dmLiveCard?.mountStarted).toBe(true);
  await channel?.disconnect();
  h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await h.inject(message(next, { text: 'tokB' }));
  await vi.waitFor(async () => expect((await row(next))?.status).toBe('outbound_sent'), poll);
  expect(fake.mounts.filter(reply => reply.path.message_id === id)).toHaveLength(1);
  expect(service.events('reply', id)).toHaveLength(0);
  expect(sent()).toHaveLength(2);
}, 12000);

it('explains the missing final frame on the execution card without sending the unverified body', async () => {
  const id = 'om_split_unframed';
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'markerless_answer');
  const h = await open(true, true, undefined, undefined, [allowed], 'stage2', true);
  await h.inject(message(id));
  await contents(id, 'Orca 已完成，正式正文缺少完整的校验标记');
  expect(await row(id)).toMatchObject({ status: 'failed_terminal', answerVerificationFailure: 'reply_frame',
    answerTerminal: { turn: 'own', outcome: 'success' } });
  expect((await row(id))?.verifiedAnswer).toBeUndefined();
  expect(service.events('reply', id)).toHaveLength(0);
}, 12000);

it('keeps two reserved entries for an ordinary full count-limited answer window', async () => {
  const id = 'om_ordinary_full_window';
  vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', 'ordinary_no_tool');
  await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: 105 }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `historical message ${index}` }))));
  const h = await open();
  h.controls.profile = '';
  await h.inject(message(id));
  const final = await delivered(id);
  const reads = readLines<{ verb: string; limit: number; entries: number }>(marker('calls.jsonl')).filter(call => call.verb === 'read');
  expect(reads.map(({ limit, entries }) => ({ limit, entries }))).toEqual([{ limit: 98, entries: 105 }, { limit: 100, entries: 107 }]);
  expect(final.accepted?.baseline.entries).toHaveLength(98);
  expect(final.verifiedAnswer?.text).toBe('ACK-A');
  expect(sent()).toHaveLength(1);
  await settledReactions(id);
}, 12000);

it.runIf(process.platform === 'darwin').each(['binding', 'claim'] as const)(
  'checks the current trusted profile in the durable trial %s transaction', async step => {
    const trial = await armTrial(), id = 'om_trial_profile_switch';
    const entering = gate(), proceed = gate(), finished = gate();
    interceptLedger(store => {
      const wait = async () => { entering.release(); await proceed.promise; };
      if (step === 'binding') {
        const bind = store.recordInbound;
        store.recordInbound = async (...args) => {
          await wait();
          try { return await bind(...args); }
          finally { finished.release(); }
        };
      } else {
        const claim = store.claimSend;
        store.claimSend = async (...args) => { await wait(); return claim(...args); };
        const denied = store.recordSendNotAdmitted;
        store.recordSendNotAdmitted = async (...args) => {
          const record = await denied(...args);
          finished.release();
          return record;
        };
      }
    });
    const h = await open(true, true, true, undefined, [owner]);
    const injecting = h.inject(message(id, { sender: owner, text: trial.text }));
    await entering.promise;
    h.controls.profile = 'other-profile';
    proceed.release();
    await finished.promise;
    await injecting;
    const record = await row(id);
    if (step === 'binding') expect(record).toBeUndefined();
    else {
      expect(record?.toolTrial).toMatchObject({ id: trial.id, profile: 'stage2' });
      expect(record?.toolTrial?.claimed).toBeUndefined();
      expect(record?.accepted).toBeUndefined();
      await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
    }
    expect(service.events('cli-send')).toHaveLength(0);
  }, 12000);

it.runIf(process.platform === 'darwin').each([1, 105])('declines a trial with an extra tool and %i old entries', async historySize => {
  const trial = await armTrial();
  const id = 'om_trial_extra_tool';
  await writeFile(marker('history.json'), JSON.stringify(Array.from({ length: historySize }, (_, index) =>
    ({ kind: 'message', role: 'assistant', text: `historical message ${index}` }))));
  await writeFile(marker('extra-trial-tool'), '');
  const h = await open(true, true, true, undefined, [owner]);
  await h.inject(message(id, { sender: owner, text: trial.text }));
  await contents(id, '未能取得可发送的答案');
  const final = await row(id);
  expect(final?.terminalFailure?.reasonCode).toBe('answer_unverifiable');
  expect(final?.verifiedAnswer).toBeUndefined();
  expect(sent()).toHaveLength(1);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
}, 12000);

it.runIf(process.platform === 'darwin')('renders the exact one-shot tool trial in source order on the original card', async () => {
  const trial = await armTrial();
  const id = 'om_tool_trial', thirdRead = gate(), allowCompletion = gate();
  let reads = 0;
  const h = await openThought(id, async a => {
    const revision = ++reads;
    if (revision === 3) { thirdRead.release(); await allowCompletion.promise; }
    return toolHistory(a, revision, revision < 3 ? 'running' : 'completed');
  }, undefined, undefined, trial.text);
  const ledgerTrial = (await row(id))!.toolTrial;
  expect(ledgerTrial).toMatchObject({ id: trial.id, claimed: true });
  expect(h.a.prompt).toContain(toolTrialCommand(trial.id));
  await Promise.all([h.inject(message(id, { sender: owner, text: trial.text })),
    h.inject(message('om_tool_trial_copy', { sender: owner, text: trial.text }))]);
  expect(await row('om_tool_trial_copy')).toBeUndefined();
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\nThought for 2s\n工具 · shell 运行中');
  const runningSeq = (await row(id))?.dmLiveCard?.update?.sequence;
  await thirdRead.promise;
  expect((await row(id))?.dmLiveCard?.update?.sequence).toBe(runningSeq);
  allowCompletion.release();
  await contents(id, '正在处理\nThought for 2s\n工具 · shell 已完成 · 5s\nThought for 2s');
  await rm(trial.ticket); // Exact accepted prompt remains sufficient for the original wait/read.
  await release('wait');
  const final = await delivered(id);
  expect(final.accepted?.requestId).toBe(h.a.requestId);
  expect(final.verifiedAnswer?.text).toBe('ACK-' + trial.text + '\n\n工具 · shell 已完成（1 次）');
  expect(final.dmLiveCard?.update?.progress).toEqual([
    { state: 'completed', durationMs: 2200 }, { tool: 'shell', state: 'completed', durationMs: 5902 },
    { state: 'completed', durationMs: 2200 },
  ]);
  expect(await readFile(ledger.filePath, 'utf8')).not.toMatch(/PRIVATE-(HISTORY|THOUGHT|TOKEN|CALL-ID)/u);
  expect(fake.visible(id)).not.toMatch(/PRIVATE-|运行中/u);
  expect(h.calls.filter(method => method === 'status.get')).toHaveLength(1);
  expect(sent()).toHaveLength(1);
  expect(h.errors).toEqual([]);
  await settledReactions(id);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
}, 12000);

it.runIf(process.platform === 'darwin').each(['wrong owner', 'wrong pid', 'wrong digest', 'revoked after prepare'] as const)(
  'fails closed for a trial with %s', async mode => {
    const trial = await armTrial(mode === 'wrong owner' ? { ownerOpenId: allowed } : mode === 'wrong pid'
      ? { pid: process.pid + 1 } : mode === 'wrong digest' ? { messageSha256: 'a'.repeat(64) } : {});
    const id = 'om_tool_denied';
    if (mode === 'revoked after prepare') interceptLedger(store => {
      const prepare = store.prepareSend;
      store.prepareSend = async (...args) => {
        const saved = await prepare(...args);
        await rm(trial.ticket, { force: true });
        return saved;
      };
    });
    const h = await open(true, true, true, undefined, [owner]);
    await h.inject(message(id, { sender: owner, text: trial.text }));
    if (mode === 'revoked after prepare') {
      await contents(id, '未能取得可发送的答案');
      expect((await row(id))?.toolTrial?.claimed).toBeUndefined();
      expect(sent()).toHaveLength(0);
    } else {
      await delivered(id);
      expect((await row(id))?.toolTrial).toBeUndefined();
      expect(sent()[0]?.prompt).toContain('Use no outer code fence or tools.');
      expect(sent()[0]?.prompt).not.toContain(toolTrialCommand(trial.id));
    }
    await settledReactions(id);
  }, 10000);

it.runIf(process.platform === 'darwin')('consumes the trial before refusal and cannot arm copied messages or retry it', async () => {
  const trial = await armTrial();
  const ids = ['om_trial_race_a', 'om_trial_race_b'];
  await writeFile(marker('inject-refusal'), '');
  const h = await open(true, true, true, undefined, [owner]);
  await Promise.all(ids.map(id => h.inject(message(id, { sender: owner, text: trial.text }))));
  const bound = (await Promise.all(ids.map(row))).filter(r => r?.toolTrial);
  expect(bound).toHaveLength(1);
  const id = bound[0]!.sourceMessageId;
  await contents(id, '未能取得可发送的答案');
  expect((await row(id))?.toolTrial).toMatchObject({ id: trial.id, claimed: true });
  expect((await row(id))?.accepted).toBeUndefined();
  expect(sent()).toHaveLength(1);
  await settledReactions(id);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
}, 10000);

it.runIf(process.platform === 'darwin').each(['ticket refreshed', 'owner refresh failed', 'sender revoked', 'profile switched', 'stop', 'ask deadline'] as const)(
  'proves the exact trial nonce was not admitted when %s after durable claim', async mode => {
    const trial = await armTrial();
    const id = 'om_trial_final_boundary', entering = gate(), proceed = gate(), denied = gate();
    const recordedNonces: string[] = [];
    interceptLedger(store => {
      const launch = store.startToolTrialSend;
      const prove = store.recordSendNotAdmitted;
      store.startToolTrialSend = async (...args) => {
        entering.release();
        await proceed.promise;
        return launch(...args);
      };
      store.recordSendNotAdmitted = async (key, nonce) => {
        const r = await prove(key, nonce);
        expect(r.sendNotAdmitted || r.terminalFailure?.reasonCode === 'stopped').toBeTruthy();
        recordedNonces.push(nonce);
        denied.release();
        return r;
      };
    });
    const h = await open(true, true, true, mode === 'ask deadline' ? 1850 : undefined, [owner]);
    await h.inject(message(id, { sender: owner, text: trial.text }));
    await entering.promise;
    const claimed = await row(id);
    expect(claimed).toMatchObject({ sendGate: 'started', toolTrial: { id: trial.id, claimed: true } });
    if (mode === 'ticket refreshed') {
      await writeFile(trial.ticket, JSON.stringify({ ...trial.grant, expiresAt: Number(trial.grant.expiresAt) + 60_000 }));
    }
    if (mode === 'owner refresh failed') h.controls.ownerRefreshState = 'failed';
    if (mode === 'sender revoked') h.cfg.access.allowedUsers = [];
    if (mode === 'profile switched') h.controls.profile = 'other-profile';
    if (mode === 'stop') {
      const stop = message('om_trial_before_launch_stop', { sender: owner, text: '/stop' });
      stop.message.parent_id = id;
      await h.inject(stop);
      expect((await row(id))?.stopRequestedBy).toBeTruthy();
    }
    if (mode === 'ask deadline') await new Promise(resolve => setTimeout(resolve, 1900));
    proceed.release();
    await denied.promise;
    await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
    // Replaying this same source must not re-consume it with a default prompt.
    await h.inject(message(id, { sender: owner, text: trial.text }));
    const final = await row(id);
    expect(recordedNonces).toEqual([claimed?.prepared?.nonce]);
    expect(final?.toolTrial).toMatchObject({ id: trial.id, claimed: true });
    expect(final?.accepted).toBeUndefined();
    expect(sent()).toHaveLength(0);
    expect(service.events('cli-send')).toHaveLength(0);
  }, 12000);

it.runIf(process.platform === 'darwin')('lets stop commit after a trial launches while its CLI receipt is still held', async () => {
  const trial = await armTrial();
  const id = 'om_trial_after_launch';
  await hold('send');
  const h = await open(true, true, true, undefined, [owner]);
  await h.inject(message(id, { sender: owner, text: trial.text }));
  await vi.waitFor(() => expect(service.events('cli-send')).toHaveLength(1), poll);
  await rm(trial.ticket);
  const stop = message('om_trial_after_launch_stop', { sender: owner, text: '/stop' });
  stop.message.parent_id = id;
  await h.inject(stop);
  expect((await row(id))?.stopRequestedBy).toBeTruthy();
  expect((await row(id))?.accepted).toBeUndefined();
  await release('send');
  await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
  await contents(id, '已停止发送答案');
  const final = await row(id);
  expect(final?.accepted?.requestId).toBeTruthy();
  expect(final?.sentReply).toBeUndefined();
  expect(sent()).toHaveLength(1);
  await settledReactions(id);
}, 12000);

it.runIf(process.platform === 'darwin')('resumes the accepted trial from its frozen prompt even after the ticket is removed', async () => {
  const trial = await armTrial();
  const id = 'om_tool_trial_resume';
  let reads = 0;
  const h = await openThought(id, a => toolHistory(a, ++reads, 'running'), undefined, 1850, trial.text);
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\nThought for 2s\n工具 · shell 运行中');
  await rm(trial.ticket);
  await contents(id, 'Orca 已受理，当前状态待确认');
  const deadlineReads = reads;
  await vi.waitFor(() => expect(waits(h.a.requestId).length).toBeGreaterThanOrEqual(3), poll);
  await release('wait');
  const final = await delivered(id);
  expect(reads).toBe(deadlineReads);
  expect(final.accepted).toEqual(h.a);
  expect(final.dmLiveCard?.update?.progress).toBeUndefined();
  expect(final.verifiedAnswer?.text).toBe('ACK-' + trial.text + '\n\n工具 · shell 已完成（1 次）');
  expect(sent()).toHaveLength(1);
  await settledReactions(id);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
}, 12000);

it.runIf(process.platform === 'darwin').each(['moving head', 'disconnected read', 'source terminal'] as const)(
  'retains a proven completed Thought on the own terminal after %s', async mode => {
    const id = 'om_thought_completed_then_gap';
    let reads = 0;
    const h = await openThought(id, (a, socket, direction) => {
      const sample = thoughtHistory(a, 4, 'completed');
      if (++reads === 1) {
        if (mode === 'source terminal') Object.assign(sample.page.latestTurn.turn, { state: 'completed', outcome: 'success' });
        return sample;
      }
      if (mode === 'disconnected read') return socket.destroy();
      if (direction === 'tail') sample.page.hasOlder = true;
      else {
        const epoch = a.chat!.epoch;
        sample.page.direction = 'before';
        sample.page.hasNewer = true;
        sample.page.items = [{ ...sample.page.items[0]!, sequence: 11 }];
        sample.page.submissions = [];
        sample.page.window = { oldest: { epoch, sequence: 11 }, newest: { epoch, sequence: 11 }, nextCursor: { epoch, sequence: 11 } };
        sample.page.liveCursor.sequence++;
      }
      return sample;
    });
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await contents(id, '正在处理\nThought for 2s');
    const completed = (await row(id))?.dmLiveCard;
    expect(completed?.update?.thoughts).toEqual([{ state: 'completed', durationMs: 2200 }]);
    if (mode !== 'source terminal') {
      await contents(id, '正在处理');
      expect((await row(id))?.dmLiveCard?.update?.thoughts).toBeUndefined();
    }
    await hold('read');
    await release('wait');
    await contents(id, '正在核验结果\nThought for 2s').finally(() => release('read'));
    const final = await delivered(id);
    expect(final.dmLiveCard?.replyId).toBe(completed?.replyId);
    expect(fake.visible(id)).toBe('ACK-A\nThought for 2s');
    expect(sent()).toHaveLength(1);
    expect(h.errors).toEqual([]);
    await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
    await settledReactions(id);
    if (mode === 'source terminal') expect(reads).toBe(1);
  }, 12000);

it.runIf(process.platform === 'darwin').each([
  'missing admission', 'fingerprint mismatch', 'changed epoch', 'changed provider', 'deleted item',
  'backward head', 'backward revision', 'shared on a moving page',
] as const)('drops previously completed Thought when history reports %s', async mode => {
  const id = 'om_thought_invalidated';
  let reads = 0;
  const h = await openThought(id, (a, _socket, direction) => {
    const sample = thoughtHistory(a, 4, 'completed');
    if (++reads === 1) return sample;
    switch (mode) {
      case 'missing admission': sample.page.submissions = []; break;
      case 'fingerprint mismatch': sample.page.submissions[0]!.payloadFingerprint = 'f'.repeat(64); break;
      case 'changed epoch': sample.page.epoch = 'replacement'; break;
      case 'changed provider': sample.providerSession.id = 'replacement'; break;
      case 'deleted item': sample.page.items.pop(); sample.page.window.newest.sequence--; break;
      case 'backward head': sample.page.liveCursor.sequence--; break;
      case 'backward revision': sample.page.items.at(-1)!.revision--; sample.page.liveCursor.sequence++; break;
      case 'shared on a moving page': {
        if (direction === 'tail') sample.page.hasOlder = true;
        else {
          const epoch = a.chat!.epoch;
          const row = { ...sample.page.items[2]!, sequence: 11, itemId: 'orca:earlier-steer' };
          const steer = { ...sample.page.submissions[0]!, clientMessageId: 'earlier-steer', providerItemId: row.itemId,
            answeredInTurn: { via: 'steer', turnItemId: sample.page.latestTurn.itemId } };
          sample.page.direction = 'before';
          sample.page.hasNewer = true;
          sample.page.items = [row];
          sample.page.submissions = [steer];
          sample.page.window = { oldest: { epoch, sequence: 11 }, newest: { epoch, sequence: 11 }, nextCursor: { epoch, sequence: 11 } };
          sample.page.liveCursor.sequence++;
        }
        break;
      }
    }
    return sample;
  });
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\nThought for 2s');
  await contents(id, '正在处理');
  await hold('read');
  await release('wait');
  await contents(id, '正在核验结果').finally(() => release('read'));
  const final = await delivered(id);
  expect(final.dmLiveCard?.update?.thoughts).toBeUndefined();
  expect(fake.visible(id)).toBe('ACK-A');
  expect(sent()).toHaveLength(1);
  expect(h.errors).toEqual([]);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  await settledReactions(id);
}, 12000);

it.runIf(process.platform === 'darwin')('retires Thought at the business deadline and resumes the original wait with no new history reads', async () => {
  const id = 'om_thought_resume_wait';
  let reads = 0;
  const h = await openThought(id, a => thoughtHistory(a, ++reads, 'completed'), undefined, 1850);
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\nThought for 2s');
  await contents(id, 'Orca 已受理，当前状态待确认');
  const atDeadline = await row(id);
  expect(atDeadline).toMatchObject({ status: 'send_accepted', accepted: { requestId: h.a.requestId },
    dmLiveCard: { update: { frame: 'accepted_unavailable' } } });
  expect(atDeadline?.dmLiveCard?.update?.thoughts).toBeUndefined();
  const readsAtDeadline = reads;
  await vi.waitFor(() => expect(waits(h.a.requestId).length).toBeGreaterThanOrEqual(3), poll);
  const readsOnResume = reads;
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理');
  await release('wait');
  const final = await delivered(id);
  expect(readsOnResume).toBe(readsAtDeadline);
  expect(reads).toBe(readsAtDeadline);
  expect(fake.visible(id)).toBe('ACK-A');
  expect(final.dmLiveCard?.replyId).toBe(atDeadline?.dmLiveCard?.replyId);
  expect(final.accepted?.requestId).toBe(h.a.requestId);
  expect(sent()).toHaveLength(1);
  expect(h.errors).toEqual([]);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  await settledReactions(id);
}, 12000);

it.runIf(process.platform === 'darwin')('closes a Thought socket at the business deadline while the attempt still owns Home', async () => {
  const id = 'om_thought_deadline_in_flight';
  const preserving = gate(), preserve = gate(), historyEntered = gate(), socketClosed = gate(), lateResult = gate();
  const acquire = homeLock.acquireOrcaHome;
  vi.spyOn(homeLock, 'acquireOrcaHome').mockImplementationOnce(async (...args) => {
    const owned = await acquire(...args);
    return { ...owned, async preserve() {
      preserving.release();
      await preserve.promise;
      return owned.preserve();
    } };
  });
  let reads = 0;
  const h = await openThought(id, async (a, socket) => {
    if (++reads === 1) return thoughtHistory(a, 1, 'running');
    socket.once('close', () => socketClosed.release());
    historyEntered.release();
    await lateResult.promise;
    return thoughtHistory(a, 2, 'completed');
  }, undefined, 2200);
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\n思考中');
  await historyEntered.promise;
  await preserving.promise;
  await socketClosed.promise;
  await contents(id, 'Orca 已受理，当前状态待确认');
  expect(waits(h.a.requestId)).toHaveLength(2);
  lateResult.release();
  preserve.release();
  await vi.waitFor(() => expect(waits(h.a.requestId).length).toBeGreaterThanOrEqual(3), poll);
  await release('wait');
  const final = await delivered(id);
  expect(reads).toBe(2);
  expect(sent()).toHaveLength(1);
  expect(final.accepted?.requestId).toBe(h.a.requestId);
  expect(fake.visible(id)).toBe('ACK-A');
  expect(fake.updates.some(u => u.text.includes('Thought for'))).toBe(false);
  expect(h.errors).toEqual([]);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  await settledReactions(id);
}, 12000);

it.runIf(process.platform === 'darwin')('streams a no-tool Thought from its durable admission and retains it on the same final card', async () => {
  const id = 'om_thought_no_tool';
  let n = 0;
  const runningAfterReceipt = gate();
  const next = gate();
  const h = await openThought(id, async a => {
    n++;
    runningAfterReceipt.release();
    if (n === 3) await next.promise;
    return n <= 2 ? thoughtHistory(a, 1, 'running') : thoughtHistory(a, 4, 'completed');
  });
  await runningAfterReceipt.promise;
  await contents(id, 'Orca 已受理');
  expect(h.calls).toEqual(['status.get', 'agentSession.history']);
  expect(ownReactions(id)).toEqual(['OneSecond']);
  await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
  await contents(id, '正在处理\n思考中');
  const sequence = (await row(id))?.dmLiveCard?.update?.sequence;
  await vi.waitFor(() => expect(n).toBe(3), poll);
  expect((await row(id))?.dmLiveCard?.update?.sequence).toBe(sequence);
  next.release();
  await contents(id, '正在处理\nThought for 2s');
  await vi.waitFor(() => expect(ownReactions(id)).toEqual(['Typing']), poll);
  await release('wait');
  const r = await delivered(id);
  expect(fake.creates).toEqual(['已收到，准备处理']);
  expect(r.dmLiveCard?.update?.thoughts).toEqual([{ state: 'completed', durationMs: 2200 }]);
  expect(textOf(r.dmLiveCard!.update!.content)).toBe('ACK-A');
  expect(fake.visible(id)).toBe('ACK-A\nThought for 2s');
  expect(sent()).toHaveLength(1);
  await settledReactions(id);
  expect(r.dmLiveCard?.replyId).toBe(r.sentReply?.feishuMessageId);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  expect(h.errors).toEqual([]);
  expect(await readFile(ledger.filePath, 'utf8')).not.toMatch(/PRIVATE-(THOUGHT|TOKEN)|codex:root-reasoning/);
  const polls = h.calls.length;
  await new Promise(resolve => setTimeout(resolve, 1_100));
  expect(h.calls).toHaveLength(polls);
}, 12000);

it.runIf(process.platform === 'darwin').each(['own', 'shared', 'moving'] as const)(
  'joins a bounded older page before publishing %s Thought history', async mode => {
    const id = 'om_paged_thought';
    const olderRead = gate();
    const h = await openThought(id, (a, _socket, direction, before) => {
      const sample = thoughtHistory(a, 2, 'running');
      if (direction === 'tail') {
        sample.page.hasOlder = true;
        return sample;
      }
      expect(before).toBe(12);
      olderRead.release();
      const epoch = a.chat!.epoch;
      sample.page.direction = 'before';
      sample.page.hasNewer = true;
      sample.page.items = [{ ...sample.page.items[2]!, itemId: 'orca:earlier-submit', sequence: 11 }];
      sample.page.window = { oldest: { epoch, sequence: 11 }, newest: { epoch, sequence: 11 }, nextCursor: { epoch, sequence: 11 } };
      const other = { ...sample.page.submissions[0]!, clientMessageId: 'earlier-submit', providerItemId: 'orca:earlier-submit',
        submittedSequence: 11, ...(mode === 'shared' && { answeredInTurn: { via: 'steer', turnItemId: sample.page.latestTurn.itemId } }) };
      sample.page.submissions = [other];
      if (mode === 'moving') sample.page.liveCursor.sequence++;
      return sample;
    });
    await olderRead.promise;
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await contents(id, mode === 'own' ? '正在处理\n思考中' : '正在处理');
    await release('wait');
    await delivered(id);
    expect(fake.visible(id)).toBe('ACK-A');
    expect(h.errors).toEqual([]);
  }, 12000);

it.runIf(process.platform === 'darwin').each(['answer', 'stop', 'revocation', 'reconnect'] as const)(
  'fences a slow in-flight Thought query on %s while preserving the original business path', async mode => {
    const id = 'om_slow_thought';
    const stalled = gate(), reply = gate(), closed = gate();
    let n = 0;
    const h = await openThought(id, async (a, socket) => {
      if (mode === 'stop' && (await row(id))?.stopRequestedBy) return thoughtHistory(a, 2, 'completed');
      if (++n > 1) {
        socket.once('close', () => closed.release());
        stalled.release();
        await reply.promise;
      }
      return thoughtHistory(a, n, mode === 'answer' && n === 1 ? 'running' : 'completed');
    });
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await contents(id, mode === 'answer' ? '正在处理\n思考中' : '正在处理\nThought for 2s');
    await stalled.promise;
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(n).toBe(2);
    const beforeFence = fake.updates.length;
    if (mode === 'stop') {
      const stop = message('om_stop_thought', { text: '/stop' });
      stop.message.parent_id = id;
      await h.inject(stop);
      await contents(id, '已停止发送答案');
    }
    if (mode === 'revocation') h.cfg.access.allowedUsers = [];
    if (mode === 'reconnect') h.reconnect();
    await release('wait');
    if (mode === 'answer' || mode === 'reconnect') {
      await delivered(id);
      expect(fake.visible(id)).toBe('ACK-A');
    } else {
      await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
      expect((await row(id))?.sentReply).toBeUndefined();
    }
    await closed.promise;
    reply.release();
    expect(n).toBe(2);
    expect(fake.updates.slice(beforeFence).some(u => /Thought|思考中/.test(u.text))).toBe(false);
    expect(fake.mounted.get(id)).toHaveLength(1);
    await settledReactions(id);
    expect(h.errors).toEqual([]);
  }, 12000);

it.runIf(process.platform === 'darwin').each(['unsupported', 'missing page', 'wrong epoch'] as const)(
  'shows generic progress when the Thought source has %s', async reason => {
    const id = 'om_unproven_thought';
    const h = await openThought(id, a => {
      const sample = thoughtHistory(a, 1, 'running');
      if (reason === 'missing page') sample.page.hasNewer = true;
      if (reason === 'wrong epoch') sample.page.epoch = 'old-epoch';
      return sample;
    }, reason === 'unsupported' ? '1.4.299' : undefined);
    await vi.waitFor(() => expect(h.calls).toHaveLength(reason === 'unsupported' ? 1 : 2), poll);
    await overrideWait(h.a, { status: 'timed_out', stage: 'turn_running' });
    await contents(id, '正在处理');
    await release('wait');
    await delivered(id);
    expect(fake.visible(id)).toBe('ACK-A');
    expect(fake.updates.every(u => !/Thought|思考中/.test(u.text))).toBe(true);
    expect(h.errors).toEqual([]);
  }, 12000);

async function settledReactions(id: string) {
  await vi.waitFor(async () => {
    const r = await row(id);
    expect(r?.dmDisplay?.oneSecond.phase).toBe('settled');
    if (r?.typing) expect(r.typing.phase).toBe('settled');
    expect(ownReactions(id)).toEqual([]);
  }, poll);
}

it('opens authorized sources at intake and coalesces trustworthy progress on the same reply', async () => {
  await hold('read');
  await hold('wait');
  const { inject } = await open();
  const aId = 'om_live_a', bId = 'om_live_b';
  const untouched = service.seed(aId);
  await inject(message(aId));
  await inject(message(aId));
  await inject(message('om_denied', { sender: other }));
  await inject(message('om_wrong_app'), 'cli_other_app');
  await inject(message(bId, { text: 'tokB' }));
  await contents(aId, '已收到，准备处理');
  await contents(bId, '已收到，准备处理');
  expect(await row('om_denied')).toBeUndefined();
  expect(await row('om_wrong_app')).toBeUndefined();
  expect(service.events('add', 'om_denied')).toEqual([]);
  expect(service.events('add', 'om_wrong_app')).toEqual([]);
  expect(sent()).toHaveLength(0);
  expect(fake.mounts).toHaveLength(2);
  for (const id of [aId, bId]) {
    await vi.waitFor(async () => expect((await row(id))?.dmDisplay?.oneSecond).toMatchObject({
      phase: 'present', evidence: 'create_receipt',
    }), poll);
    expect(ownReactions(id)).toEqual(['OneSecond']);
    expect(service.events('admission', id)).toEqual([{ op: 'admission', id, persisted: true }]);
  }
  await release('read');
  const a = await accepted(aId);
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  expect(waits(a.requestId)[0]?.timeoutSeconds).toBe(1);
  await contents(aId, 'Orca 已受理');
  await overrideWait(a, { status: 'timed_out', stage: 'queued' });
  await contents(aId, '已排队');
  await overrideWait(a, { status: 'timed_out', stage: 'submitted' });
  await contents(aId, '已提交');
  expect(ownReactions(aId)).toEqual(['OneSecond']);
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  await contents(aId, '正在处理');
  await vi.waitFor(() => expect(ownReactions(aId)).toEqual(['Typing']), poll);
  expect((await row(aId))?.dmDisplay?.observation).toMatchObject({ requestId: a.requestId, state: 'running' });
  expect(waits(a.requestId).at(-1)?.timeoutSeconds).toBe(3);
  const n = fake.updates.length;
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  expect(fake.updates).toHaveLength(n);
  expect((await row(bId))?.status).toBe('received');
  expect(sent()).toHaveLength(1);
  await release('wait');
  await delivered(aId);
  await delivered(bId);
  await Promise.all([settledReactions(aId), settledReactions(bId)]);
  expect((await row(aId))?.dmDisplay?.oneSecond.evidence).toBe('delete_receipt');
  expect((await row(aId))?.typing?.evidence).toBe('delete_receipt');
  expect(service.events('add', aId).map(e => e.emoji)).toEqual(['OneSecond', 'Typing']);
  expect(service.events('delete', aId).map(e => e.emoji)).toEqual(['OneSecond', 'Typing']);
  expect(service.visible(aId)).toEqual(untouched);
  expect(fake.visible(aId)).toBe(body());
  expect(fake.visible(bId)).toBe(body('B'));
  expect(sent()).toHaveLength(2);
}, 15000);

it.each([
  ['slow-read', [1, 12], 'Orca 已受理，当前状态待确认'],
  ['permission', [1, 3, 12], '等待人工处理'],
  ['question', [1, 3, 12], '等待人工处理'],
] as const)('keeps the ordinary confirmation budget after %s', async (kind, seconds, visible) => {
  await writeFile(marker('independent-window.json'), JSON.stringify({ kind }));
  const id = 'om_confirm';
  const { inject } = await open();
  await inject(message(id));
  const a = await accepted(id);
  for (const [i, n] of seconds.entries()) {
    await vi.waitFor(() => expect(waits(a.requestId).at(i)?.timeoutSeconds).toBe(n), poll);
    // The first call is unheld. Its fixture installs the hold for the next call.
    if (i === 0) continue;
    if (i === 1 && kind !== 'slow-read') await vi.waitFor(() => expect(ownReactions(id)).toEqual(['Typing']), poll);
    if (i === seconds.length - 1) await contents(id, visible);
    if (i === seconds.length - 1 && kind !== 'slow-read') await settledReactions(id);
    await release('wait');
  }
  await delivered(id);
  await settledReactions(id);
  expect(fake.visible(id)).toBe(body());
  expect(sent()).toHaveLength(1);
  expect(waits(a.requestId)).toHaveLength(seconds.length);
}, 12000);

it('rereads a fast verified answer before first create and mounts the answer frame directly', async () => {
  const id = 'om_fast';
  const reached = gate(), allowCreate = gate();
  interceptLedger(store => {
    const start = store.startLiveCardCall;
    let held = false;
    store.startLiveCardCall = async (...args) => {
      if (!held) { held = true; reached.release(); await allowCreate.promise; }
      return start(...args);
    };
  });
  const ready = vi.spyOn(OrcaLiveCards.prototype, 'answerReady');
  const { inject } = await open();
  await inject(message(id));
  await reached.promise;
  expect((await row(id))?.dmLiveCard?.initial?.frame).toBe('received');
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(orcaLedgerKey(appId, id)), poll);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  expect(fake.creates).toHaveLength(0);
  allowCreate.release();
  await delivered(id);
  expect(fake.creates).toEqual([body()]);
  expect(fake.updates).toEqual([]);
  await settledReactions(id);
  expect(service.events('add', id).map(e => e.emoji)).not.toContain('Typing');
  expect(sent()).toHaveLength(1);
});

it('mounts only the durable intake frame when create spans a reconnect', async () => {
  const id = 'om_first_mount_reconnect';
  const beforeCreate = gate(), startCreate = gate(), entityCreated = gate(), createReceipt = gate(), mountReceipt = gate();
  interceptLedger(store => {
    const start = store.startLiveCardCall;
    let held = false;
    store.startLiveCardCall = async (...args) => {
      if (!held) { held = true; beforeCreate.release(); await startCreate.promise; }
      return start(...args);
    };
  });
  const create = fake.create;
  fake.create = async request => {
    const result = await create(request);
    entityCreated.release();
    await createReceipt.promise;
    return result;
  };
  fake.mountReceipt.set(id, mountReceipt.promise);
  await hold('wait');
  const h = await open();
  await h.inject(message(id));
  await beforeCreate.promise;
  const a = await accepted(id);
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  startCreate.release();
  await entityCreated.promise;
  const initial = (await row(id))?.dmLiveCard?.initial;
  expect(initial?.frame).toBe('received');
  expect(fake.mounts).toHaveLength(0);
  h.reconnect();
  createReceipt.release();
  await contents(id, '已收到，准备处理');
  expect(fake.mounts).toHaveLength(1);
  expect(fake.mounts[0]?.data.uuid).toBe(initial?.uuid);
  expect(fake.updates).toHaveLength(0);
  mountReceipt.release();
  await contents(id, 'Orca 已受理');
  await release('wait');
  const final = await delivered(id);
  expect(final.accepted?.requestId).toBe(a.requestId);
  expect(final.dmLiveCard?.initial).toEqual(initial);
  expect(fake.creates).toEqual(['已收到，准备处理']);
  expect(fake.visible(id)).toBe(body());
  expect(sent()).toHaveLength(1);
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
}, 12000);

it('allows the answer to overtake an in-flight progress write and rejects that late lower sequence', async () => {
  const id = 'om_late', stalled = gate(), finishStale = gate();
  fake.beforeUpdate = text => {
    if (text === '正在处理') { stalled.release(); return finishStale.promise; }
  };
  await hold('wait');
  const { inject } = await open();
  await inject(message(id));
  const a = await accepted(id);
  await contents(id, 'Orca 已受理');
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  await stalled.promise;
  await release('wait');
  const final = (await delivered(id)).dmLiveCard!.update!;
  expect(fake.visible(id)).toBe(body());
  expect(fake.updates.at(-1)?.sequence).toBe(final.sequence);
  finishStale.release();
  await vi.waitFor(() => expect(fake.stale).toHaveLength(1), poll);
  expect(fake.stale[0]).toBeLessThan(final.sequence);
  expect(fake.visible(id)).toBe(body());
  expect((await row(id))?.dmLiveCard?.update).toEqual(final);
}, 12000);

it('keeps a lost mount receipt pending without a second visible reply, even after restart', async () => {
  const id = 'om_unknown', bId = 'om_after';
  const ack = gate();
  fake.mountReceipt.set(id, ack.promise);
  fake.lostMount.add(id);
  let h = await open();
  await h.inject(message(id));
  await vi.waitFor(() => expect(fake.mounted.get(id)).toHaveLength(1), poll);
  await h.inject(message(bId, { text: 'tokB' }));
  await delivered(bId);
  expect((await row(id))?.status).toBe('answer_verified');
  expect((await row(id))?.dmLiveCard?.replyId).toBeUndefined();
  expect((await row(id))?.dmLiveCard?.cardId).toBeDefined();
  await expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' });
  ack.release();
  await h.inject(message(id));
  await channel?.disconnect();
  // Stage 1 remains available for new intake, while a previous live intent is fenced.
  h = await open(false);
  await h.inject(message(id));
  await h.inject(message(bId, { text: 'tokB' }));
  await h.inject(message('om_legacy_after', { text: 'tokC' }));
  await vi.waitFor(async () => expect((await row('om_legacy_after'))?.status).toBe('outbound_sent'), poll);
  await vi.waitFor(async () => expect((await row('om_legacy_after'))?.dmDisplay?.oneSecond.phase).toBe('settled'), poll);
  expect((await row('om_legacy_after'))?.outboundCard).toBeDefined();
  expect((await row(id))?.sentReply).toBeUndefined();
  expect(fake.mounts.filter(r => r.path.message_id === id)).toHaveLength(1);
  expect(fake.mounts.filter(r => r.path.message_id === bId)).toHaveLength(1);
  expect(fake.updates.some(r => r.cardId === fake.mounted.get(id)?.[0]?.cardId)).toBe(false);
  expect(service.events('reply', id)).toHaveLength(0);
  expect(sent()).toHaveLength(3);
}, 15000);

it('records no mount or delivery if create returns a card ID with a failing business code', async () => {
  const id = 'om_create_unknown';
  fake.createCode = 300000;
  const { inject } = await open();
  await inject(message(id));
  await vi.waitFor(async () => expect((await row(id))?.status).toBe('answer_verified'), poll);
  expect(fake.creates).toHaveLength(1);
  expect(fake.mounts).toHaveLength(0);
  const saved = (await row(id))!.dmLiveCard!;
  expect(saved.initial).toBeDefined();
  expect(saved.cardId).toBeUndefined();
  expect((await row(id))?.sentReply).toBeUndefined();
});

it('keeps a final update unconfirmed when Feishu only reports duplicate UUID use', async () => {
  const id = 'om_update_unknown';
  fake.answerUpdateCode = 200770;
  await hold('wait');
  const { inject } = await open();
  await inject(message(id));
  await contents(id, 'Orca 已受理');
  await release('wait');
  await contents(id, body()); // The replacement service applied it, but the bridge lacks a successful receipt.
  await inject(message(id));
  const saved = (await row(id))!;
  expect(saved.status).toBe('answer_verified');
  expect(saved.sentReply).toBeUndefined();
  expect(saved.dmLiveCard?.update?.frame).toBe('answer');
  expect(saved.dmLiveCard?.update?.applied).toBeUndefined();
  expect(fake.updates.filter(r => r.text === body())).toHaveLength(1);
  expect(fake.mounted.get(id)).toHaveLength(1);
});

it('reads a prior V3 final-card delivery and never opens a live card for its redelivery', async () => {
  const legacyId = 'om_stage1_delivered', liveId = 'om_stage2_new';
  let h = await open(false);
  await h.inject(message(legacyId));
  await vi.waitFor(async () => {
    const saved = await row(legacyId);
    expect(saved?.sentReply?.feishuMessageId).toBe('om_out_' + legacyId);
    expect(saved?.dmDisplay?.oneSecond.phase).toBe('settled');
  }, poll);
  expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(3);
  await channel?.disconnect();
  h = await open();
  await h.inject(message(legacyId));
  await h.inject(message(liveId, { text: 'tokB' }));
  await delivered(liveId);
  expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(5);
  expect((await row(legacyId))?.dmLiveCard).toBeUndefined();
  expect(service.events('reply', legacyId)).toHaveLength(1);
  expect(fake.mounts.map(req => req.path.message_id)).toEqual([liveId]);
  expect(sent()).toHaveLength(2);
}, 12000);

it('preserves old V4 card-only deliveries without backfilling their reactions', async () => {
  const oldId = 'om_v4_card_only', newId = 'om_v5_reactions';
  let h = await open(true, false);
  await h.inject(message(oldId));
  const old = await delivered(oldId);
  expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(4);
  expect(old.dmDisplay).toBeUndefined();
  await channel?.disconnect();
  h = await open();
  await h.inject(message(oldId));
  await h.inject(message(newId, { text: 'tokB' }));
  await delivered(newId);
  await settledReactions(newId);
  expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(5);
  expect(await row(oldId)).toEqual(old);
  expect(service.events('add', oldId)).toEqual([]);
  expect(service.events('delete', oldId)).toEqual([]);
  expect(fake.mounts.map(r => r.path.message_id)).toEqual([oldId, newId]);
  expect(sent()).toHaveLength(2);
}, 12000);

it('keeps reaction receipts, card delivery and Home release independent', async () => {
  const id = 'om_reaction_io', mountReceipt = gate();
  fake.mountReceipt.set(id, mountReceipt.promise);
  await hold('read');
  await hold('wait');
  const { inject } = await open();
  await inject(message(id));
  await contents(id, '已收到，准备处理');
  await vi.waitFor(() => expect(ownReactions(id)).toEqual(['OneSecond']), poll);
  await release('read');
  const a = await accepted(id);
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  await vi.waitFor(async () => {
    const r = await row(id);
    expect(r?.typing?.phase).toBe('present');
    expect(r?.dmDisplay?.oneSecond.evidence).toBe('delete_receipt');
    expect(r?.dmLiveCard?.replyId).toBeUndefined();
  }, poll);
  service.deleteMode = 'hold-receipt';
  await release('wait');
  await vi.waitFor(async () => expect((await row(id))?.typing?.phase).toBe('remove_unknown'), poll);
  await vi.waitFor(() => expect(lstat(lease())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
  mountReceipt.release();
  await delivered(id);
  expect((await row(id))?.typing?.phase).toBe('remove_unknown');
  service.deleteGate.release();
  await settledReactions(id);
  expect((await row(id))?.typing?.evidence).toBe('delete_receipt');
  expect(sent()).toHaveLength(1);
}, 12000);

it('finishes a mounted initial frame with stop if its mount receipt arrives after stop', async () => {
  const id = 'om_stop_during_mount', ack = gate();
  fake.mountReceipt.set(id, ack.promise);
  await hold('wait');
  const ready = vi.spyOn(OrcaLiveCards.prototype, 'answerReady');
  const { inject } = await open();
  await inject(message(id));
  await vi.waitFor(() => expect(fake.mounted.get(id)).toHaveLength(1), poll);
  await release('wait');
  await vi.waitFor(() => expect(ready).toHaveBeenCalledWith(orcaLedgerKey(appId, id)), poll);
  const stopMsg = message('om_stop_pending_mount', { text: '/stop' });
  stopMsg.message.parent_id = id;
  await inject(stopMsg);
  ack.release();
  await contents(id, '已停止发送答案');
  await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.update?.applied).toBe(true), poll);
  expect(fake.creates).toHaveLength(1);
  expect(fake.mounts).toHaveLength(1);
  expect(fake.updates.map(r => r.text)).toEqual(['已停止发送答案']);
  expect((await row(id))?.sentReply).toBeUndefined();
  expect(sent()).toHaveLength(1);
}, 12000);

it.each(['stop', 'revocation'] as const)('rechecks %s after an answer intent is frozen', async mode => {
  const id = 'om_fenced', frozen = gate(), unpause = gate();
  let held = false;
  interceptLedger(store => {
    const start = store.startLiveCardCall;
    store.startLiveCardCall = async (key, call) => {
      if (!held && (await store.get(key))?.dmLiveCard?.update?.frame === 'answer') {
        held = true;
        frozen.release();
        await unpause.promise;
      }
      return start(key, call);
    };
  });
  await hold('wait');
  const h = await open();
  await h.inject(message(id));
  await contents(id, 'Orca 已受理');
  const stopMsg = message('om_command', { text: '/stop' });
  stopMsg.message.parent_id = id;
  await release('wait');
  await frozen.promise;
  if (mode === 'stop') {
    await h.inject(stopMsg);
    expect((await row(id))?.stopRequestedBy).toBe(orcaLedgerKey(appId, 'om_command'));
  } else h.cfg.access.allowedUsers = [];
  unpause.release();
  if (mode === 'stop') {
    await contents(id, '已停止发送答案');
    await vi.waitFor(() => expect(service.events('reply', 'om_command')).toHaveLength(1), poll);
  } else {
    // A second, permitted business turn proves the revoked job is no longer
    // holding the Home or blocking current delivery work.
    h.cfg.access.allowedUsers = [other];
    await h.inject(message('om_new_allowed', { sender: other, text: 'tokB' }));
    await delivered('om_new_allowed');
  }
  expect(fake.mounted.get(id)).toHaveLength(1);
  expect(fake.creates).not.toContain(body());
  expect(fake.updates.some(r => r.text === body())).toBe(false);
  expect((await row(id))?.sentReply).toBeUndefined();
}, 12000);

it.each(['accepted', 'running'] as const)('withdraws old connection progress from %s and leaves the original wait running', async prior => {
  const id = 'om_reconnect';
  await hold('wait');
  const h = await open();
  await h.inject(message(id));
  await contents(id, 'Orca 已受理');
  const a = await accepted(id);
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  if (prior === 'running') {
    await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
    await contents(id, '正在处理');
    await vi.waitFor(() => expect(ownReactions(id)).toEqual(['Typing']), poll);
  }
  h.reconnect();
  await contents(id, 'Orca 已受理');
  if (prior === 'running') await settledReactions(id);
  await overrideWait(a, { status: 'timed_out', stage: 'queued' });
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  expect(fake.updates.some(r => r.text === '已排队')).toBe(false);
  await release('wait');
  await delivered(id);
  await settledReactions(id);
  const typingAdds = service.events('add', id).filter(e => e.emoji === 'Typing');
  expect(typingAdds).toHaveLength(prior === 'running' ? 1 : 0);
  expect(sent()).toHaveLength(1);
  expect(fake.visible(id)).toBe(body());
}, 12000);

async function holdRunningAtReconnect(id: string, runningStarted: ReturnType<typeof gate>) {
  await hold('wait');
  const h = await open();
  await h.inject(message(id));
  const a = await accepted(id);
  await contents(id, 'Orca 已受理');
  await vi.waitFor(() => expect(waits(a.requestId)).toHaveLength(1), poll);
  await overrideWait(a, { status: 'timed_out', stage: 'turn_running' });
  await runningStarted.promise;
  h.reconnect();
  return h;
}

it('publishes a conservative takeover frame before a previous connection can apply its stale update', async () => {
  const id = 'om_reconnect_pending', started = gate(), completeOld = gate();
  fake.beforeUpdate = text => {
    if (text === '正在处理') { started.release(); return completeOld.promise; }
  };
  await holdRunningAtReconnect(id, started);
  const oldSequence = fake.updates.find(u => u.text === '正在处理')!.sequence;
  await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.update).toMatchObject({
    sequence: oldSequence + 1, frame: 'accepted', applied: true,
  }), poll);
  completeOld.release();
  await vi.waitFor(() => expect(fake.stale).toEqual([oldSequence]), poll);
  expect(fake.visible(id)).toBe('Orca 已受理');
  expect((await row(id))?.sentReply).toBeUndefined();
  await release('wait');
  await delivered(id);
  expect(fake.visible(id)).toBe(body());
  expect(sent()).toHaveLength(1);
}, 12000);

it('settles each receipt against its own sequence across repeated reconnects', async () => {
  const id = 'om_reconnect_receipts';
  const runningApplied = gate(), oldReceipt = gate(), middleApplied = gate(), middleReceipt = gate();
  const oldSettled = gate(), middleSettled = gate();
  let oldSequence = 0;
  fake.afterUpdate = (text, sequence) => {
    if (text === '正在处理') { oldSequence = sequence; runningApplied.release(); return oldReceipt.promise; }
    if (text === 'Orca 已受理' && sequence === oldSequence + 1 && oldSequence > 0) {
      middleApplied.release();
      return middleReceipt.promise;
    }
  };
  interceptLedger(store => {
    const save = store.recordLiveCardReceipt;
    store.recordLiveCardReceipt = async (key, receipt) => {
      const result = await save(key, receipt);
      if (receipt.kind === 'updated' && receipt.sequence === oldSequence) oldSettled.release();
      if (receipt.kind === 'updated' && receipt.sequence === oldSequence + 1 && oldSequence > 0) middleSettled.release();
      return result;
    };
  });
  const h = await holdRunningAtReconnect(id, runningApplied);
  await middleApplied.promise;
  oldReceipt.release();
  await oldSettled.promise;
  const pending = (await row(id))?.dmLiveCard?.update;
  expect(pending).toMatchObject({ sequence: oldSequence + 1, frame: 'accepted' });
  expect(pending?.applied).toBeUndefined();
  h.reconnect();
  await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.update).toMatchObject({
    sequence: oldSequence + 2, frame: 'accepted', applied: true,
  }), poll);
  middleReceipt.release();
  await middleSettled.promise;
  expect((await row(id))?.dmLiveCard?.update).toMatchObject({ sequence: oldSequence + 2, applied: true });
  expect((await row(id))?.sentReply).toBeUndefined();
  await release('wait');
  await delivered(id);
}, 12000);

it.each(['answer', 'stop', 'revocation'] as const)('orders %s with progress from both connection generations', async mode => {
  const id = 'om_reconnect_terminal';
  const runningStarted = gate(), oldEffect = gate(), takeoverStarted = gate(), takeoverEffect = gate();
  let oldSequence = 0;
  fake.beforeUpdate = (text, sequence) => {
    if (text === '正在处理') { oldSequence = sequence; runningStarted.release(); return oldEffect.promise; }
    if (text === 'Orca 已受理' && sequence === oldSequence + 1 && oldSequence > 0) {
      takeoverStarted.release();
      return takeoverEffect.promise;
    }
  };
  const h = await holdRunningAtReconnect(id, runningStarted);
  await takeoverStarted.promise;
  if (mode === 'stop') {
    const stop = message('om_reconnect_stop', { text: '/stop' });
    stop.message.parent_id = id;
    await h.inject(stop);
  }
  if (mode === 'revocation') h.cfg.access.allowedUsers = [other];
  await release('wait');
  if (mode === 'answer') {
    const outcome = await delivered(id);
    expect(outcome.dmLiveCard?.update).toMatchObject({ sequence: oldSequence + 2, frame: 'answer', applied: true });
  } else if (mode === 'stop') {
    await contents(id, '已停止发送答案');
    await vi.waitFor(async () => expect((await row(id))?.dmLiveCard?.update).toMatchObject({
      sequence: oldSequence + 2, frame: 'stopped', applied: true,
    }), poll);
  } else {
    await h.inject(message('om_reconnect_next', { sender: other, text: 'tokB' }));
    await delivered('om_reconnect_next');
  }
  takeoverEffect.release();
  oldEffect.release();
  if (mode !== 'revocation') {
    await vi.waitFor(() => expect(fake.stale).toEqual(expect.arrayContaining([oldSequence, oldSequence + 1])), poll);
    expect(fake.visible(id)).toBe(mode === 'answer' ? body() : '已停止发送答案');
  }
  if (mode !== 'answer') {
    expect((await row(id))?.sentReply).toBeUndefined();
    expect(fake.updates.some(u => u.text === body())).toBe(false);
  }
  await settledReactions(id);
  expect(fake.mounted.get(id)).toHaveLength(1);
}, 12000);
