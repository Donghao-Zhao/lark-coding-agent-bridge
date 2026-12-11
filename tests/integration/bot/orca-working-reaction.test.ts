import type { LarkChannelOptions } from '@larksuite/channel';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverStoppedOrcaTerminal, releaseStoppedOrcaHome } from '../../../src/agent/orca/checkpoint';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import * as ledgerModule from '../../../src/bot/orca-ledger';
import * as atomicModule from '../../../src/platform/atomic-write';
import { createOrcaMessageLedger, orcaLedgerKey, type OrcaAccepted } from '../../../src/bot/orca-ledger';
import { orcaLedgerRootDir } from '../../../src/bot/orca-ledger';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { runOrcaAnswerRecovery } from '../../../src/cli/commands/orca-answer-recovery';
import { register } from '../../../src/runtime/registry';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { canonicalizeJcs } from '../../../src/session/jcs';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { admin, allowed, appId, barrier, FeishuService, listed, message, offlineChannel, other, owner,
  readLines, unlisted } from '../../fixtures/cp4-working-reaction-channel';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';
import { acquireOrcaHome } from '../../../src/agent/orca/home-lock';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async original => ({
  ...await original<typeof import('@larksuite/channel')>(), createLarkChannel,
}));

const checkout = process.cwd();
const cliWrapper = fileURLToPath(new URL('../../fixtures/cp4-working-reaction-cli.cjs', import.meta.url));
const crashFixture = fileURLToPath(new URL('../../fixtures/orca-stop-crash.ts', import.meta.url));
const require = createRequire(import.meta.url);
const viteNode = createRequire(require.resolve('vitest/package.json')).resolve('vite-node/vite-node.mjs');
const session = 'orca_session_id:gate6b_synthetic';
const poll = { timeout: 4500, interval: 20 };
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
let bridge: BridgeChannel | undefined;
let ledger: ReturnType<typeof createOrcaMessageLedger>;
let service: FeishuService;
let expectedAdds: Array<[string, string]>;

function marker(name: string) { return join(tmp.profile, name); }
function hold(name: string) { return writeFile(marker(name), ''); }
function release(name: string) { return rm(marker(name), { force: true }); }
function calls() {
  return readLines<{ verb: string; timedOut?: boolean; invalid?: boolean; prompt?: string; session?: string; requestId?: string;
    stage?: string; timeoutSeconds?: number; sourceClockMs?: number }>(marker('calls.jsonl'));
}
function row(id: string) { return ledger.get(orcaLedgerKey(appId, id)); }
function scenario(name: string) { vi.stubEnv('CP4_FAKE_ORCA_SCENARIO', name); }
async function stop() {
  await bridge?.disconnect();
  bridge = undefined;
}

beforeEach(async () => {
  tmp = await createTmpProfile('orca-gate6b-');
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, tmp.root);
  vi.stubEnv('LARK_CHANNEL_HOME', join(tmp.root, 'bridge'));
  vi.stubEnv('CP4_FAKE_ORCA_DIR', tmp.profile);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  scenario('normal');
  const paths = resolveAppPaths({ profile: 'gate6b' });
  ledger = createOrcaMessageLedger({ rootDir: join(paths.rootDir, 'orca-inbox', createHash('sha256').update(appId).digest('hex')) });
  // Observe through the original ledger's read API; no private reaction fields.
  service = new FeishuService(tmp.profile, async id => !!await row(id));
  expectedAdds = [];
  await writeCp4OrcaAgent(tmp.root);
  await rename(join(tmp.root, 'agent'), join(tmp.root, 'cp4-agent.cjs'));
  await Promise.all([
    copyFile(cliWrapper, join(tmp.root, 'agent')), mkdir(paths.profileDir, { recursive: true }),
    writeFile(marker('scenario.json'), JSON.stringify({ session, scenario: 'normal' })),
    writeFile(marker('receipts.json'), '{}'),
    writeFile(marker('history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }])),
  ]);
  process.chdir(tmp.root);
});

afterEach(async context => {
  try {
    service.addGate.release();
    service.deleteGate.release();
    service.replyGate?.release();
    for (const gate of service.replyGates.values()) gate.release();
    await Promise.all([release('hold-send'), release('hold-wait'), release('hold-wait-tokA'), release('hold-wait-tokB'),
      release('blocked-wait'), hold('resume')]);
    await stop();
    const events = service.events();
    console.info('GATE6B ' + JSON.stringify({ test: context.task.name, events,
      cli: calls().map(({ verb, timedOut, invalid }) => ({ verb, timedOut, invalid })) }));
    // Whole-channel assertions catch extra writes to a root, another scope,
    // foreign reactions, a fallback API, or a duplicate after the main check.
    expect.soft(events.filter(e => e.op === 'add').map(e => [e.id, e.emoji]).sort(), 'source reaction POSTs').toEqual(expectedAdds.sort());
    for (const entry of events.filter(e => e.op === 'add')) {
      expect.soft(service.events('admission', entry.id)).toContainEqual(expect.objectContaining({ persisted: true }));
    }
    const applied = events.filter(e => e.op === 'applied');
    for (const entry of events.filter(e => e.op === 'delete')) {
      expect.soft(applied.some(a => a.id === entry.id && a.rid === entry.rid), 'DELETE targeted own applied ID').toBe(true);
    }
    expect.soft(events.filter(e => e.op.startsWith('fallback-') || e.op === 'unexpected-http')).toEqual([]);
    expect.soft(calls().filter(c => c.invalid || c.verb === 'send' && c.session !== session)).toEqual([]);
  } finally {
    process.chdir(checkout);
    vi.unstubAllEnvs();
    createLarkChannel.mockReset();
    await tmp.cleanup();
  }
});

async function open(timeoutMs = 12000, allowedUsers = [allowed], mentionGroups: string[] | null = [listed], deferOrcaDispatch = false, dmFinalCard?: boolean) {
  const cfg = createDefaultProfileConfig({
    agentKind: 'orca', mode: 'personal', orca: { session, timeoutMs, mentionGroups: mentionGroups ?? undefined, dmFinalCard },
    accounts: { app: { id: appId, tenant: 'feishu', secret: 'synthetic-gate6b' } },
    access: { allowedUsers, allowedChats: [], admins: [admin], requireMentionInGroup: true },
  });
  cfg.workspaces.default = tmp.workspace;
  const paths = resolveAppPaths({ profile: 'gate6b' });
  const controls: Controls = { cfg, profileConfig: cfg, profile: paths.profile, configPath: paths.configFile,
    processId: 'gate6b', botOwnerId: owner, ownerRefreshState: 'unknown',
    async refreshOwner() {}, async exit() {}, async restart() {} };
  let transport!: ReturnType<typeof offlineChannel>;
  createLarkChannel.mockImplementationOnce((opts: LarkChannelOptions) => {
    transport = offlineChannel(opts, service);
    return transport.channel;
  });
  bridge = await startChannel({ cfg, controls, appPaths: paths, agent: createRuntimeAgent(cfg, paths), deferOrcaDispatch,
    sessions: new SessionStore(paths.sessionsFile), workspaces: new WorkspaceStore(paths.workspacesFile) });
  expect(controls.ownerRefreshState).toBe('ok');
  return { inject: transport.inject, setMessageTransform: transport.setMessageTransform, cfg, connection: bridge };
}

function expectAdds(...ids: string[]) { expectedAdds.push(...ids.map((id): [string, string] => [id, 'Typing'])); }
function count(op: string, id?: string) { return service.events(op, id).length; }

function stopMessage(id: string, parent?: string, options?: Parameters<typeof message>[1], root?: string) {
  const raw = message(id, { ...options, text: '/stop' });
  if (parent) raw.message.parent_id = parent;
  if (root) raw.message.root_id = root;
  return raw;
}

const sentRequests = () => calls().filter(call => call.verb === 'send');
const waitCalls = (requestId: string) => service.events('cli-wait').filter(event => event.requestId === requestId);
const replyText = (id: string) => service.events('reply', id).map(({ request }) =>
  JSON.parse(request!.data.content).zh_cn.content[0][0].text as string);
const leaseLink = () => join(tmp.root, '.lark-channel', 'registry', 'locks', 'orca-ask', 'gate6b_synthetic.lock');

function overrideWait(a: OrcaAccepted, code: number, result: Record<string, unknown>,
  { runtimeId = a.runtimeId, holdAfter = false } = {}) {
  return writeFile(marker('override-wait.json'), JSON.stringify({ code, wanted: a.requestId, holdAfter,
    wire: { ok: true, _meta: { runtimeId },
      result: { requestId: a.requestId, orcaSessionId: a.orcaSessionId, ...result } } }));
}

describe('Orca DM final card', () => {
  const stageOpen = () => open(15_000, [allowed], [listed], false, true);
  const marks = (id: string) => service.visible(id)
    .filter(r => r.operator.operator_id === appId && r.operator.operator_type === 'app')
    .map(r => r.reaction_type.emoji_type).sort();
  const start = async (id = 'om_stage') => {
    await hold('hold-wait');
    const h = await stageOpen();
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('send_accepted'), poll);
    await vi.waitFor(() => expect(marks(id)).toContain('OneSecond'), poll);
    await vi.waitFor(async () => expect((await row(id))?.dmDisplay?.oneSecond.phase).toBe('present'), poll);
    const accepted = (await row(id))!.accepted!;
    await vi.waitFor(() => expect(waitCalls(accepted.requestId)).toHaveLength(1), poll);
    return { ...h, id, accepted };
  };
  const sample = async (accepted: OrcaAccepted, stage: string) => {
    const n = waitCalls(accepted.requestId).length;
    await overrideWait(accepted, 2, { status: 'timed_out', stage }, { holdAfter: true });
    await release('hold-wait');
    await vi.waitFor(() => expect(waitCalls(accepted.requestId)).toHaveLength(n + 1), poll);
  };

  const timedWindow = (completedAt: number, holdAt: string[] = []) => {
    scenario('display_window');
    return writeFile(marker('display-window.json'), JSON.stringify({ submittedAt: 1_500, runningAt: 2_500, completedAt, holdAt }));
  };
  const replyRequest = (id: string) => service.events('reply', id).map(e => e.request!);
  const settled = (id: string) => vi.waitFor(async () => {
    const r = (await row(id))!;
    expect(r.dmDisplay?.oneSecond.phase).toBe('settled');
    if (r.typing) expect(r.typing.phase).toBe('settled');
  }, poll);
  const observe = (hook: (store: ledgerModule.OrcaMessageLedger) => void) => {
    const factory = ledgerModule.createOrcaMessageLedger;
    return vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
      const store = factory(options);
      hook(store);
      return store;
    });
  };
  const holdClaim = (id: string, point: 'before' | 'after', emoji: ledgerModule.OrcaReactionType = 'Typing',
    beforeNoSend?: () => Promise<void>) => {
    const held = barrier(), unpause = barrier(), ownerFinished = barrier();
    let paused = false;
    const key = orcaLedgerKey(appId, id);
    const mock = observe(store => {
      const claim = store.updateTyping, own = store.withTypingOwner;
      store.updateTyping = async (...args) => {
        if (args[0] === key && args[3] === emoji && args[2].evidence === 'create_not_sent') await beforeNoSend?.();
        if (args[0] !== key || args[1] !== 'pending' || args[2].phase !== 'add_unknown' || args[3] !== emoji) return claim(...args);
        paused = true;
        const pause = () => { held.release(); return unpause.promise; };
        if (point === 'before') await pause();
        const result = await claim(...args);
        if (point === 'after') await pause();
        return result;
      };
      store.withTypingOwner = (candidate, work) => own(candidate, async () => {
        try { await work(); }
        finally { if (candidate === key && paused) ownerFinished.release(); }
      });
    });
    return { held, unpause, ownerFinished, mock };
  };

  it('keeps OneSecond through queued and submitted, then confirms Typing before clearing it', async () => {
    scenario('tool_answer');
    const a = 'om_stage_a', b = 'om_stage_b';
    expectedAdds.push([a, 'OneSecond'], [a, 'Typing'], [b, 'OneSecond']);
    const h = await start(a);
    await h.inject(message('om_denied_stage', { sender: other }));
    expect(await row('om_denied_stage')).toBeUndefined();
    await sample(h.accepted, 'queued');
    await h.inject(message(b, { text: 'tokB' }));
    await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
    await sample(h.accepted, 'submitted');
    expect(marks(a)).toEqual(['OneSecond']);
    expect((await row(a))?.typing).toBeUndefined();
    expect((await row(b))?.status).toBe('received');
    checkSends('tokA');

    service.addMode = 'hold-receipt';
    await sample(h.accepted, 'turn_running');
    await vi.waitFor(() => expect(marks(a)).toEqual(['OneSecond', 'Typing']), poll);
    expect((await row(a))?.typing).toMatchObject({ phase: 'add_unknown', emojiType: 'Typing' });
    noDelete(a);
    service.addGate.release();
    await vi.waitFor(() => expect(marks(a)).toEqual(['Typing']), poll);
    const trace = service.events(undefined, a);
    expect(trace.findIndex(e => e.op === 'removed' && e.rid === trace.find(e => e.op === 'applied' && e.emoji === 'OneSecond')?.rid))
      .toBeGreaterThan(trace.findIndex(e => e.op === 'add-receipt' && e.rid === trace.find(e => e.op === 'applied' && e.emoji === 'Typing')?.rid));
    expect((await row(a))?.dmDisplay?.observation).toMatchObject({ state: 'running', requestId: h.accepted.requestId });
    expect(marks(b)).toEqual(['OneSecond']);
    await sample(h.accepted, 'turn_running');
    await h.inject(message(a));
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
    await Promise.all([settled(a), settled(b)]);
    for (const [id, letter] of [[a, 'A'], [b, 'B']] as const) {
      const final = (await row(id))!;
      const [reply] = replyRequest(id);
      expect(replyRequest(id)).toHaveLength(1);
      expect(reply).toEqual({ path: { message_id: id }, data: { msg_type: 'interactive', ...final.outboundCard } });
      expect(final.outboundCard?.uuid).not.toBe(final.dispatchToken);
      expect(JSON.parse(reply!.data.content).body.elements).toEqual([
        { tag: 'div', text: { tag: 'plain_text', content: `ACK-${letter}\n\n工具 · shell 已完成（1 次）` } },
      ]);
      expect(final.sentReply?.feishuMessageId).toBe('om_out_' + id);
    }
  }, 15_000); // Multiple real CLI children and both reaction cleanup scans run in this test.

  it('samples the medium run inside the old 12 second blind window without upgrading queued messages', async () => {
    const a = 'om_window_a', b = 'om_window_b';
    await timedWindow(8_500, ['queued', 'turn_running']);
    const h = await stageOpen();
    expectedAdds.push([a, 'OneSecond'], [a, 'Typing'], [b, 'OneSecond']);
    await hold('hold-read');
    await h.inject(message(a));
    await vi.waitFor(() => expect(marks(a)).toEqual(['OneSecond']), poll);
    await release('hold-read');
    await vi.waitFor(() => expect(calls().filter(c => c.verb === 'wait').map(c => c.stage)).toEqual(['queued']), poll);
    const aRequest = (await row(a))!.accepted!.requestId;
    await h.inject(message(b, { text: 'tokB' }));
    await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
    expect((await row(b))?.status).toBe('received');
    expect((await row(a))?.typing).toBeUndefined();
    await release('hold-wait-tokA');
    await vi.waitFor(() => expect(marks(a)).toEqual(['Typing']), poll);
    expect(count('reply', a)).toBe(0);
    expect(marks(b)).toEqual(['OneSecond']);
    expect((await row(b))?.accepted).toBeUndefined();
    await timedWindow(8_500);
    await release('hold-wait-tokA');
    await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
    const waits = calls().filter(c => c.verb === 'wait' && c.requestId === aRequest);
    expect(waits.map(c => [c.timeoutSeconds, c.stage ?? 'done', c.sourceClockMs])).toEqual([
      [1, 'queued', 1000], [1, 'submitted', 2000], [1, 'turn_running', 3000], [3, 'turn_running', 6000], [3, 'done', 8500],
    ]);
    for (const id of [a, b]) expect(replyRequest(id)[0]?.data.msg_type).toBe('interactive');
    await Promise.all([settled(a), settled(b)]);
    checkBodies(a, b); checkSends('tokA', 'tokB');
  });

  it.each([true, false])('short turn uses one terminal wait and the expected final reply with display=%s', async display => {
    const id = 'om_wait_window_short';
    await timedWindow(450);
    const h = await open(15_000, [allowed], [listed], false, display);
    await hold('hold-read');
    expectedAdds.push([id, display ? 'OneSecond' : 'Typing']);
    await h.inject(message(id));
    await vi.waitFor(() => expect(count('add-receipt', id)).toBe(1), poll);
    await release('hold-read');
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    expect(calls().filter(c => c.verb === 'wait')).toEqual([
      expect.objectContaining({ timeoutSeconds: display ? 1 : 12, timedOut: false, sourceClockMs: 450 }),
    ]);
    expect(replyRequest(id).map(r => r.data.msg_type)).toEqual([display ? 'interactive' : 'post']);
    checkBodies(id); checkSends('tokA');
  });

  it.each(['slow-read', 'permission', 'question'] as const)('keeps the original business wait for independent replay %s', async kind => {
    const id = 'om_independent_window', h = await start(id);
    expectedAdds.push([id, 'OneSecond']);
    const requestId = h.accepted.requestId, lease = await readlink(leaseLink());
    await writeFile(marker('independent-window.json'), JSON.stringify({ kind }));
    await release('hold-wait');
    if (kind !== 'slow-read') {
      expectedAdds.push([id, 'Typing']);
      await vi.waitFor(() => expect(marks(id)).toEqual(['Typing']), poll);
      await release('hold-wait');
    }
    await vi.waitFor(() => expect(waitCalls(requestId).at(-1)?.timeoutSeconds).toBe(12), poll);
    if (kind !== 'slow-read') await settled(id);
    expect(marks(id)).toEqual(kind === 'slow-read' ? ['OneSecond'] : []);
    expect((await row(id))?.status).toBe('send_accepted');
    expect(await readlink(leaseLink())).toBe(lease);
    expect(replyRequest(id)).toEqual([]);
    await h.inject(message(id));
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    const committed = (await row(id))!;
    expect(committed.accepted?.requestId).toBe(requestId);
    expect(committed.verifiedAnswer).toMatchObject({ requestId, text: 'ACK-A' });
    const [reply] = replyRequest(id);
    expect(reply?.path.message_id).toBe(id);
    expect(reply?.data.msg_type).toBe('interactive');
    expect(JSON.parse(reply!.data.content).body.elements[0].text.content).toBe('ACK-A');
    await settled(id);
    await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
    const trace = readLines(marker('independent-window.jsonl'));
    expect(trace).toEqual(kind === 'slow-read' ? [
      { seconds: 1, until: 1000, status: 'unproven', reason: 'unread' }, { seconds: 12, until: 1400, status: 'done' },
    ] : [
      { seconds: 1, until: 1000, status: 'timed_out', stage: 'turn_running' },
      { seconds: 3, until: 4000, status: 'timed_out', stage: 'turn_running', blockedOn: kind },
      { seconds: 12, until: 7000, status: 'done' },
    ]);
    console.info('WAIT-REPLAY ' + JSON.stringify({ kind, trace, requestId, status: committed.status, finalCards: replyRequest(id).length }));
    checkBodies(id); checkSends('tokA');
  }, 16_000);

  it.each(['unread', 'fenced', 'runtime', 'request'] as const)('keeps %s conservative around confirmation', async kind => {
    const id = 'om_invalid_confirmation', h = await start(id), a = h.accepted;
    expectedAdds.push([id, 'OneSecond']);
    const lease = await readlink(leaseLink());
    if (kind !== 'fenced') {
      await overrideWait(a, 1, { status: 'unproven', reason: 'unread' }, { holdAfter: true });
      await release('hold-wait');
      await vi.waitFor(() => expect(waitCalls(a.requestId).map(e => e.timeoutSeconds)).toEqual([1, 12]), poll);
    }
    await overrideWait(a, kind === 'fenced' || kind === 'unread' ? 1 : 0, kind === 'fenced'
      ? { status: 'fenced', reason: 'context_replaced' }
      : kind === 'unread' ? { status: 'unproven', reason: 'unread' }
        : { status: 'done', turn: 'own', outcome: 'success', ...(kind === 'request' && { requestId: undefined }) },
      kind === 'runtime' ? { runtimeId: 'unexpected-runtime' } : {});
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.uncertainty?.phase).toBe('answer'), poll);
    expect(waitCalls(a.requestId).map(e => e.timeoutSeconds)).toEqual(kind === 'fenced' ? [1] : [1, 12]);
    expect(await readlink(leaseLink())).toBe(lease);
    expect(replyRequest(id)).toEqual([]);
    await settled(id);
    checkSends('tokA');
  }, 16_000);

  it.each(['stop', 'reconnect'] as const)('preserves %s while the original wait confirms a human blocker', async event => {
    const id = 'om_confirm_handoff', h = await start(id), a = h.accepted;
    expectedAdds.push([id, 'OneSecond'], [id, 'Typing']);
    await sample(a, 'turn_running');
    await vi.waitFor(() => expect(marks(id)).toEqual(['Typing']), poll);
    await overrideWait(a, 2, { status: 'timed_out', stage: 'turn_running', blockedOn: 'question' }, { holdAfter: true });
    await release('hold-wait');
    await vi.waitFor(() => expect(waitCalls(a.requestId).map(e => e.timeoutSeconds)).toEqual([1, 3, 12]), poll);
    await settled(id);
    const lease = await readlink(leaseLink());
    const command = 'om_confirm_stop';
    if (event === 'stop') {
      await h.inject(stopMessage(command, id));
      expect((await row(id))?.stopRequestedBy).toBe(orcaLedgerKey(appId, command));
    } else {
      await stop();
      await stageOpen();
      await vi.waitFor(() => expect(waitCalls(a.requestId).map(e => e.timeoutSeconds)).toEqual([1, 3, 12, 1]), poll);
      expect(await readlink(leaseLink())).toBe(lease);
    }
    expect((await row(id))?.accepted?.requestId).toBe(a.requestId);
    expect(replyRequest(id)).toEqual([]);
    await release('hold-wait');
    if (event === 'stop') {
      await vi.waitFor(async () => expect((await row(id))?.stoppedTerminal?.requestId).toBe(a.requestId), poll);
      await until('reply', command);
      expect(replyRequest(id)).toEqual([]);
      checkBodies(command);
    } else {
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(['interactive']);
      checkBodies(id);
    }
    await vi.waitFor(() => expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' }), poll);
    checkSends('tokA');
  }, 16_000);

  it('requires raw App, human sender, chat and message identity even on an enabled non-strict profile', async () => {
    const h = await open(15_000, [allowed], null, false, true);
    const raw = message('om_disagrees_raw');
    await h.inject(message('om_foreign_app'), 'cli_foreign_fixture');
    h.setMessageTransform(m => ({ ...m, raw: undefined }));
    await h.inject(message('om_no_raw'));
    h.setMessageTransform(m => ({ ...m, raw: { ...m.raw!, sender: message('unused', { sender: other }).sender } }));
    await h.inject(message('om_foreign_sender'));
    h.setMessageTransform(m => ({ ...m, raw: { ...m.raw!, message: { ...message(m.messageId).message, chat_id: 'oc_foreign_fixture' } } }));
    await h.inject(message('om_foreign_chat'));
    h.setMessageTransform(m => ({ ...m, raw: { ...m.raw!, message: raw.message } }));
    await h.inject(message('om_foreign_message'));
    for (const id of ['om_foreign_app', 'om_no_raw', 'om_foreign_sender', 'om_foreign_chat', 'om_foreign_message']) {
      expect(await row(id)).toBeUndefined();
    }
    expect(marks('om_foreign_app')).toEqual([]);
    expect(service.events('cli-send')).toEqual([]);
    checkBodies();
  });

  it('keeps legacy proof-bound recovery without granting new reactions or a card to old unproved or other-Home rows', async () => {
    const chatId = 'oc_dm_' + allowed, orcaSessionId = session.slice('orca_session_id:'.length);
    const shape = (id: string) => ({ appId, chatId, messageId: id, replyToMessageId: id, senderId: allowed, chatType: 'p2p' as const });
    const legacy = await ledger.recordInbound({ source: shape('om_old_verified'), scopeId: chatId,
      inboundText: 'tokA', orcaSessionId, typing: true });
    const queued = await ledger.recordInbound({ source: shape('om_old_queued'), scopeId: chatId,
      inboundText: 'tokB', orcaSessionId, typing: true });
    const foreign = await ledger.recordInbound({ source: { ...shape('om_other_home'),
      original: { appId, chatId, chatType: 'p2p', senderOpenId: allowed, senderType: 'user' } },
      scopeId: chatId, inboundText: 'tokB', orcaSessionId: 'other-synthetic-home', dmFinalCard: true });
    const prepared = syntheticOrcaPreparation(legacy.record.dispatchToken, session, 'tokA');
    const requestId = randomUUID();
    await ledger.prepareSend(legacy.record.key, prepared);
    await ledger.recordSendAccepted(legacy.record.key, { ...prepared, requestId, orcaSessionId, delivery: 'admitted_submitted' });
    await ledger.recordVerifiedAnswer(legacy.record.key, { text: 'ACK-A', requestId, orcaSessionId });
    await open(15_000, [allowed], null, false, true);
    await sent('om_old_verified');
    await vi.waitFor(async () => {
      expect((await ledger.get(queued.record.key))?.typing?.phase).toBe('settled');
      expect((await ledger.get(foreign.record.key))?.dmDisplay?.oneSecond.phase).toBe('settled');
    }, poll);
    expect((await ledger.get(queued.record.key))?.status).toBe('received');
    expect((await ledger.get(legacy.record.key))?.outboundCard).toBeUndefined();
    checkBodies('om_old_verified'); checkSends();
  });

  it.each(['App', 'Home'] as const)('fences a former %s binding before Typing and final delivery', async binding => {
    const h = await start('om_replaced_binding');
    expectedAdds.push([h.id, 'OneSecond']);
    if (binding === 'App') h.cfg.accounts.app.id = 'cli_new_binding';
    else h.cfg.orca!.session = 'orca_session_id:new-synthetic-home';
    await sample(h.accepted, 'turn_running');
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(h.id))?.terminalFailure?.reasonCode).toBe('authorization_denied'), poll);
    await settled(h.id);
    checkBodies(); checkSends('tokA');
  });

  it('cleans a late OneSecond add after the fast answer and never asks for Typing', async () => {
    const id = 'om_fast_card';
    expectedAdds.push([id, 'OneSecond']);
    service.addMode = 'hold-effect';
    const h = await stageOpen();
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(['interactive']);
    expect((await row(id))?.dmDisplay?.oneSecond).toMatchObject({ phase: 'add_unknown', cleanup: true });
    expect((await row(id))?.typing).toBeUndefined();
    expect(marks(id)).toEqual([]);
    service.addGate.release();
    await settled(id);
    expect(marks(id)).toEqual([]);
  });

  it.each(['permission', 'question', 'shared'] as const)('cleans Running on %s without a final body or a Home release', async kind => {
    const id = 'om_human_wait';
    expectedAdds.push([id, 'OneSecond'], [id, 'Typing']);
    const h = await start(id);
    await sample(h.accepted, 'turn_running');
    await vi.waitFor(() => expect(marks(id)).toEqual(['Typing']), poll);
    await overrideWait(h.accepted, kind === 'shared' ? 0 : 2, kind === 'shared'
      ? { status: 'done', turn: 'shared', outcome: 'success' }
      : { status: 'timed_out', stage: 'turn_running', blockedOn: kind });
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.uncertainty?.phase).toBe('answer'), poll);
    expect(waitCalls(h.accepted.requestId).map(e => e.timeoutSeconds)).toEqual(kind === 'shared' ? [1, 3] : [1, 3, 12]);
    await settled(id);
    // The last durable sample accompanies an external intent. A blocked
    // display observation invalidates the live visit without a snapshot.
    expect((await row(id))?.dmDisplay?.observation?.state).toBe('running');
    expect(replyRequest(id)).toEqual([]);
    expect(await readlink(leaseLink())).toBeTruthy();
  });

  it.each([
    ['runtime', { runtimeId: 'neighbor-runtime' }, {}],
    ['Home', {}, { orcaSessionId: 'neighbor-home' }],
    ['request', {}, { requestId: '11111111-1111-4111-a111-111111111111' }],
    ['missing request', {}, { requestId: undefined }],
    ['contradictory turn', {}, { turn: 'own' }],
    ['unconfirmed blockedOn', {}, { blockedOn: 'unrecognized' }],
  ] as const)('rejects a running sample with %s', async (_name, meta, fields) => {
    const id = 'om_bad_observation';
    expectedAdds.push([id, 'OneSecond']);
    const h = await start(id);
    await overrideWait(h.accepted, 2, { status: 'timed_out', stage: 'turn_running', ...fields }, meta);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.uncertainty?.phase).toBe('answer'), poll);
    await settled(id);
    expect((await row(id))?.dmDisplay?.observation).toBeUndefined();
    expect((await row(id))?.typing).toBeUndefined();
    expect(replyRequest(id)).toEqual([]);
  });

  it('ignores a reason-bearing running sample without changing the existing business wait', async () => {
    const id = 'om_ambiguous_running';
    expectedAdds.push([id, 'OneSecond']);
    const h = await start(id);
    const waits = waitCalls(h.accepted.requestId).length;
    await overrideWait(h.accepted, 2, { status: 'timed_out', stage: 'turn_running', reason: 'contradictory' }, { holdAfter: true });
    await release('hold-wait');
    await vi.waitFor(() => expect(waitCalls(h.accepted.requestId).length).toBeGreaterThan(waits), poll);
    expect((await row(id))?.typing).toBeUndefined();
    expect(marks(id)).toEqual(['OneSecond']);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(['interactive']);
  });

  it('rechecks authorization during a running wait and cleans Typing before the wait returns', async () => {
    const id = 'om_revoke_running';
    expectedAdds.push([id, 'OneSecond'], [id, 'Typing']);
    const h = await start(id);
    await sample(h.accepted, 'turn_running');
    await vi.waitFor(() => expect(marks(id)).toEqual(['Typing']), poll);
    h.cfg.access.allowedUsers = [];
    await settled(id);
    expect((await row(id))?.status).toBe('send_accepted');
    await sample(h.accepted, 'turn_running');
    expect(marks(id)).toEqual([]);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.terminalFailure?.reasonCode).toBe('authorization_denied'), poll);
    expect(replyRequest(id)).toEqual([]);
  });

  it('finds the exact OneSecond across pages and cleans it after a receipt loss with the flag off', async () => {
    const id = 'om_waiting_unknown';
    expectedAdds.push([id, 'OneSecond']);
    const otherReactions = service.seed(id, 'OneSecond');
    service.addMode = 'lose-receipt';
    service.listMode = 'denied';
    await hold('hold-wait');
    const h = await stageOpen();
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.dmDisplay?.oneSecond.evidence).toBe('discovery_unresolved'), poll);
    await stop();
    service.listMode = 'ok';
    const rollback = await open();
    await rollback.inject(message(id));
    await settled(id);
    expect(service.visible(id)).toEqual(otherReactions);
    expect(service.events('list', id)).toContainEqual(expect.objectContaining({ emoji: 'OneSecond', page: '' }));
    expect(service.events('list', id).some(e => e.emoji === 'OneSecond' && e.page)).toBe(true);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(['post']);
    expect((await row(id))?.outboundCard).toBeUndefined();
    checkSends('tokA');
  });

  it.each(['stop', 'revoke'] as const)('suppresses the prepared card when %s wins before claim', async mode => {
    const id = 'om_card_suppressed';
    expectedAdds.push([id, 'OneSecond']);
    const h = await start(id);
    const gate = barrier();
    // Patch the prototype-less factory used by startChannel before opening
    // the replacement with the accepted Home. Existing state stays on disk.
    await stop();
    const create = ledgerModule.createOrcaMessageLedger;
    vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
      const l = create(options);
      const claim = l.withOutboundClaim;
      l.withOutboundClaim = async (...args) => { await gate.promise; return claim(...args); };
      return l;
    });
    const active = await stageOpen();
    try {
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.outboundCard).toBeDefined(), poll);
      if (mode === 'stop') await active.inject(stopMessage('om_stage_stop', id));
      else active.cfg.access.allowedUsers = [];
      gate.release();
      if (mode === 'stop') {
        await vi.waitFor(async () => expect((await row(id))?.stopHomeSettled).toBe(true), poll);
        await vi.waitFor(async () => expect((await row('om_stage_stop'))?.stopCommand?.ack?.notice).toBe('answer_suppressed'), poll);
      } else {
        await vi.waitFor(async () => expect((await row(id))?.terminalFailure?.reasonCode).toBe('authorization_denied'), poll);
      }
      await settled(id);
      expect(replyRequest(id)).toEqual([]);
      checkSends('tokA');
      expect(h.accepted.requestId).toBe((await row(id))?.accepted?.requestId);
    } finally { gate.release(); vi.restoreAllMocks(); }
  });

  it('uses the already-prepared payload exactly once after restart with the flag off', async () => {
    const id = 'om_disabled_prepared';
    expectedAdds.push([id, 'OneSecond']);
    const create = ledgerModule.createOrcaMessageLedger;
    vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
      const l = create(options);
      const prepare = l.prepareOutbound;
      l.prepareOutbound = async (...args) => {
        await prepare(...args);
        throw new Error('synthetic interruption after card preparation');
      };
      // Hold the prepared row until shutdown. The next process will use the
      // real gate and the current profile with the flag disabled.
      l.withOutboundClaim = async key => ({ kind: 'busy', record: (await l.get(key))! });
      return l;
    });
    try {
      const h = await start(id);
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_prepared'), poll);
      const prepared = (await row(id))!.outboundCard!;
      expect(replyRequest(id)).toEqual([]);
      await stop();
      await open();
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      expect(replyRequest(id)).toEqual([{ path: { message_id: id }, data: { msg_type: 'interactive', ...prepared } }]);
      await settled(id);
      checkSends('tokA');
      expect(h.accepted.requestId).toBe((await row(id))?.accepted?.requestId);
    } finally { vi.restoreAllMocks(); }
  });

  it.each(['stop', 'revoke', 'lost receipt'] as const)('retains the original card intent after outbound wins over %s', async mode => {
    const id = 'om_card_claim';
    expectedAdds.push([id, 'OneSecond']);
    const h = await start(id);
    const gate = barrier();
    service.replyGates.set(id, gate);
    if (mode === 'lost receipt') service.lostReplyReceipts.add(id);
    await release('hold-wait');
    await until('reply', id);
    const claimed = (await row(id))!;
    expect(claimed.status).toBe('outbound_claimed');
    if (mode === 'stop') {
      await h.inject(stopMessage('om_stage_stop_late', id));
      await vi.waitFor(async () => expect((await row('om_stage_stop_late'))?.stopCommand?.ack?.state).toBe('sent'), poll);
      expect((await row('om_stage_stop_late'))?.stopCommand?.ack?.notice).toBe('reply_unknown');
    } else if (mode === 'revoke') h.cfg.access.allowedUsers = [];
    gate.release();
    await vi.waitFor(async () => expect((await row(id))?.status).toBe(mode === 'lost receipt' ? 'uncertain' : 'outbound_sent'), poll);
    await settled(id);
    if (mode === 'lost receipt') {
      expect((await row(id))?.uncertainty).toMatchObject({ phase: 'outbound', reasonCode: 'reply_unknown' });
      expect(count('reply-effect-without-receipt', id)).toBe(1);
    }
    await stop();
    const disabled = await open();
    await disabled.inject(message(id));
    await stop();
    expect((await row(id))?.outboundCard).toEqual(claimed.outboundCard);
    expect(replyRequest(id)).toEqual([{ path: { message_id: id }, data: { msg_type: 'interactive', ...claimed.outboundCard } }]);
    checkSends('tokA');
  });

  it('recovers the outbound claim after SIGKILL with a visible card and no local receipt', async () => {
    const id = 'om_a', chatId = 'oc_dm_' + allowed;
    const original = { appId, chatId, chatType: 'p2p' as const, senderOpenId: allowed, senderType: 'user' as const };
    const orcaSessionId = session.slice('orca_session_id:'.length);
    const { record } = await ledger.recordInbound({ source: { appId, chatId, chatType: 'p2p', senderId: allowed, original,
      messageId: id, replyToMessageId: id }, scopeId: chatId, orcaSessionId, inboundText: 'tokA', dmFinalCard: true });
    const prepared = syntheticOrcaPreparation(record.dispatchToken, session, 'tokA');
    const requestId = randomUUID();
    await ledger.prepareSend(record.key, prepared);
    await ledger.recordSendAccepted(record.key, { ...prepared, requestId, orcaSessionId, delivery: 'admitted_submitted' });
    await ledger.recordVerifiedAnswer(record.key, { requestId, orcaSessionId, text: 'ACK-A' });
    // Isolate the outbound crash cut. A concurrent reaction writer could
    // leave a separate snapshot lock that the existing 30 s stale-lock policy
    // deliberately keeps in place across immediate restart.
    await ledger.updateTyping(record.key, 'pending', { phase: 'settled', evidence: 'never_created' }, 'OneSecond');
    expect(await crashWorker('final-card-after-effect')).toMatchObject({ signal: 'SIGKILL', killed: false });
    const claim = (await row(id))!;
    expect(claim.status).toBe('outbound_claimed');
    expect(claim.sentReply).toBeUndefined();
    expect(count('reply-effect-without-receipt', id)).toBe(1);
    const rollback = await open();
    await rollback.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.uncertainty).toMatchObject({
      phase: 'outbound', reasonCode: 'reply_unknown', lastConfirmedStatus: 'outbound_claimed',
    }), poll);
    await settled(id);
    expect(replyRequest(id)).toEqual([{ path: { message_id: id }, data: { msg_type: 'interactive', ...claim.outboundCard } }]);
    expect((await row(id))?.outboundCard).toEqual(claim.outboundCard);
    expect(sentRequests()).toEqual([]);
  });

  it('delivers complete long non-ASCII verified text and tool summary in one card', async () => {
    scenario('long_answer');
    const id = 'om_oversize';
    expectedAdds.push([id, 'OneSecond']);
    const h = await stageOpen();
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    const r = (await row(id))!;
    const [reply] = replyRequest(id);
    expect(replyRequest(id)).toEqual([{ path: { message_id: id }, data: { msg_type: 'interactive', ...r.outboundCard } }]);
    expect(JSON.parse(reply!.data.content).body.elements[0].text.content)
      .toBe('答'.repeat(4_001) + '\n原句 🦀 "原样"\n\n工具 · shell 已完成（1 次）');
    expect(Buffer.byteLength(JSON.stringify(reply!.data), 'utf8')).toBeLessThanOrEqual(30_000);
  });

  it('retains an over-limit verified answer without a post or card attempt, including after restart', async () => {
    scenario('oversize_answer');
    const id = 'om_over_wire_limit';
    expectedAdds.push([id, 'OneSecond']);
    const h = await stageOpen();
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.terminalFailure).toMatchObject({ phase: 'outbound', reasonCode: 'card_too_large' }), poll);
    const r = (await row(id))!;
    expect(r.verifiedAnswer?.text).toBe('答'.repeat(10_001));
    expect(r.sentReply).toBeUndefined();
    expect(r.outboundClaim).toBeUndefined();
    await settled(id);
    await stop();
    const next = await stageOpen();
    await next.inject(message(id));
    expect(replyRequest(id)).toEqual([]);
    expect((await row(id))?.verifiedAnswer).toEqual(r.verifiedAnswer);
    checkSends('tokA');
  });

  it.each([false, true])('preserves group post routing with the flag on (topic=%s)', async topic => {
    const h = await stageOpen(), id = 'om_stage_group';
    expectAdds(id);
    await h.inject(message(id, { group: listed, mention: 'direct', topic }));
    await sent(id, 'A', topic);
    expect((await row(id))?.dmDisplay).toBeUndefined();
    expect((await row(id))?.outboundCard).toBeUndefined();
    checkBodies(id);
  });

  it.each(['before', 'after'] as const)('rules out a late Typing POST %s its claim when exact done is waiting for final read', async point => {
    const id = 'om_typing_after_done';
    expectedAdds.push([id, 'OneSecond']);
    const { held, unpause, ownerFinished, mock } = holdClaim(id, point);
    try {
      const { accepted } = await start(id);
      await hold('hold-read');
      await sample(accepted, 'turn_running');
      await held.promise;
      await release('hold-wait');
      await vi.waitFor(() => expect(count('cli-read')).toBe(2), poll);
      expect((await row(id))?.status).toBe('send_accepted');
      expect(await readlink(leaseLink())).toBeTruthy();
      service.log({ op: 'exact-done-consumed-before-final-read-return', id });
      unpause.release();
      await ownerFinished.promise;
      expect(marks(id)).toEqual(['OneSecond']);
      expect((await row(id))?.typing?.phase).toBe(point === 'before' ? undefined : 'pending');
      expect(count('reply', id)).toBe(0);
      await release('hold-read');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      await settled(id);
      await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
      checkBodies(id); checkSends('tokA');
    } finally {
      unpause.release();
      await release('hold-read');
      mock.mockRestore();
    }
  }, 16_000);

  it.each(['revoke', 'disable'] as const)('rechecks %s after the Typing claim and before invoking REST', async policy => {
    const id = 'om_typing_policy_gate';
    expectedAdds.push([id, 'OneSecond']);
    const { held, unpause, ownerFinished, mock } = holdClaim(id, 'after');
    try {
      const h = await start(id);
      await sample(h.accepted, 'turn_running');
      await held.promise;
      if (policy === 'revoke') h.cfg.access.allowedUsers = [];
      else h.cfg.orca!.dmFinalCard = false;
      unpause.release();
      await ownerFinished.promise;
      expect((await row(id))?.typing).toMatchObject({ phase: 'pending', evidence: 'create_not_sent', cleanup: true });
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe(policy === 'revoke' ? 'failed_terminal' : 'outbound_sent'), poll);
      expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(policy === 'revoke' ? [] : ['post']);
      await settled(id);
    } finally { unpause.release(); mock.mockRestore(); }
  }, 16_000);

  it.each(['before POST', 'after POST'] as const)('orders replacement /stop %s, settles the original A and lets B answer once', async point => {
    const id = 'om_typing_stopped', b = 'om_typing_next';
    const stopId = 'om_typing_stop';
    expectedAdds.push([id, 'OneSecond'], [b, 'OneSecond']);
    const gate = point === 'before POST' ? holdClaim(id, 'after') : undefined;
    let old: BridgeChannel | undefined;
    try {
      const h = await start(id);
      old = h.connection;
      if (!gate) {
        expectedAdds.push([id, 'Typing']);
        service.addMode = 'hold-receipt';
      }
      await sample(h.accepted, 'turn_running');
      if (gate) await gate.held.promise;
      else await vi.waitFor(() => expect(marks(id)).toEqual(['OneSecond', 'Typing']), poll);
      expect((await row(id))?.typing).toMatchObject({ phase: 'add_unknown', evidence: 'create_started' });
      const replacement = await open(15_000, [allowed], [listed], true, true);
      await replacement.inject(stopMessage(stopId, id));
      expect((await row(id))?.stopRequestedBy).toBe(orcaLedgerKey(appId, stopId));
      service.log({ op: 'stop-durable-from-replacement', id });
      if (gate) {
        gate.unpause.release();
        await gate.ownerFinished.promise;
        expect((await row(id))?.typing).toMatchObject({ phase: 'pending', evidence: 'create_not_sent', cleanup: true });
      }
      await old.disconnect();
      old = undefined;
      // The receipt and cleanup of an already-issued reaction can finish
      // after the other connection takes over.
      service.addMode = 'ok';
      service.addGate.release();
      await hold('hold-wait-tokB');
      await replacement.inject(message(b, { text: 'tokB' }));
      await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
      await release('hold-wait');
      await replacement.connection.activateOrcaDispatch!();
      await vi.waitFor(async () => {
        expect((await row(id))?.stoppedTerminal?.requestId).toBe(h.accepted.requestId);
        expect((await row(b))?.status).toBe('send_accepted');
      }, poll);
      expect((await row(b))?.accepted?.requestId).not.toBe(h.accepted.requestId);
      expect(await readlink(leaseLink())).toBeTruthy();
      await release('hold-wait-tokB');
      await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
      await settled(id); await settled(b);
      expect(replyRequest(id)).toEqual([]);
      const [reply] = replyRequest(b);
      expect(reply?.path.message_id).toBe(b);
      expect(JSON.parse(reply!.data.content).body.elements[0].text.content).toBe('ACK-B');
      checkBodies(stopId, b); checkSends('tokA', 'tokB');
    } finally {
      gate?.unpause.release();
      service.addGate.release();
      if (old && old !== bridge) await old.disconnect();
      gate?.mock.mockRestore();
    }
  }, 16_000);

  it.each(['stop first', 'held receipt', 'lost receipt'] as const)('orders replacement /stop with OneSecond (%s) and keeps B independent', async order => {
    const id = 'om_onesec_order_a', b = 'om_onesec_order_b', command = 'om_onesec_order_stop';
    const stopFirst = order === 'stop first', acceptedFirst = order === 'lost receipt';
    const gate = stopFirst ? holdClaim(id, 'after', 'OneSecond') : undefined;
    let outgoing: BridgeChannel | undefined;
    try {
      await hold(acceptedFirst ? 'hold-wait' : 'hold-read');
      if (!stopFirst) {
        expectedAdds.push([id, 'OneSecond']);
        service.addMode = 'hold-receipt';
      }
      if (acceptedFirst) {
        const add = service.add.bind(service);
        vi.spyOn(service, 'add').mockImplementation(async (transport, source, emoji) => {
          const result = await add(transport, source, emoji);
          if (source === id && emoji === 'OneSecond') throw new Error('synthetic lost receipt after server effect');
          return result;
        });
      }
      const first = await stageOpen();
      outgoing = first.connection;
      await first.inject(message(id));
      if (gate) await gate.held.promise;
      else await vi.waitFor(() => expect(marks(id)).toEqual(['OneSecond']), poll);
      await vi.waitFor(() => expect(count(acceptedFirst ? 'cli-wait' : 'cli-read')).toBe(1), poll);
      const beforeStop = (await row(id))!;
      expect(beforeStop.dmDisplay?.oneSecond).toMatchObject({ phase: 'add_unknown', evidence: 'create_started' });
      expect(!!beforeStop.accepted).toBe(acceptedFirst);
      const next = await open(15_000, [allowed], [listed], true, true);
      await next.inject(stopMessage(command, id));
      expect((await row(id))?.stopRequestedBy).toBe(orcaLedgerKey(appId, command));
      service.log({ op: 'stop-durable-before-onesec-resume', id });
      if (gate) {
        gate.unpause.release();
        await gate.ownerFinished.promise;
        expect((await row(id))?.dmDisplay?.oneSecond).toMatchObject({ phase: 'pending', evidence: 'create_not_sent', cleanup: true });
      }
      await outgoing.disconnect();
      outgoing = undefined;
      await release('hold-read');
      await hold('hold-wait-tokB');
      service.addMode = 'ok';
      service.addGate.release();
      expectedAdds.push([b, 'OneSecond']);
      await next.inject(message(b, { text: 'tokB' }));
      await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
      await release('hold-wait');
      await next.connection.activateOrcaDispatch!();
      await vi.waitFor(async () => expect((await row(b))?.accepted?.requestId).toBeDefined(), poll);
      if (acceptedFirst) {
        expect((await row(id))?.stoppedTerminal?.requestId).toBe(beforeStop.accepted!.requestId);
        expect((await row(b))?.accepted?.requestId).not.toBe(beforeStop.accepted!.requestId);
      } else {
        expect((await row(id))?.accepted).toBeUndefined();
        expect((await row(id))?.terminalFailure?.reasonCode).toBe('stopped');
      }
      await release('hold-wait-tokB');
      await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
      await settled(id); await settled(b);
      const trace = service.events(undefined, id);
      const post = trace.findIndex(e => e.op === 'add' && e.emoji === 'OneSecond');
      if (stopFirst) expect(post).toBe(-1);
      else {
        expect(post).toBeGreaterThanOrEqual(0);
        expect(post).toBeLessThan(trace.findIndex(e => e.op === 'stop-durable-before-onesec-resume'));
        expect(count('delete', id)).toBe(1);
      }
      if (acceptedFirst) expect(trace.some(e => e.op === 'list' && e.emoji === 'OneSecond')).toBe(true);
      const [reply] = replyRequest(b);
      expect(reply?.path.message_id).toBe(b);
      expect(reply?.data.msg_type).toBe('interactive');
      expect(JSON.parse(reply!.data.content).body.elements[0].text.content).toBe('ACK-B');
      checkBodies(command, b);
      checkSends(...(acceptedFirst ? ['tokA', 'tokB'] : ['tokB']));
    } finally {
      gate?.unpause.release();
      service.addGate.release();
      await release('hold-read');
      if (outgoing && outgoing !== bridge) await outgoing.disconnect();
      vi.restoreAllMocks();
    }
  }, 16_000);

  it.each(['wait terminal', 'durable answer', 'revoke', 'disable'] as const)('blocks first OneSecond after %s wins before the SDK gate', async winner => {
    const id = 'om_onesec_gate_winner';
    const { held, unpause, ownerFinished, mock } = holdClaim(id, 'after', 'OneSecond');
    try {
      await hold('hold-wait');
      const h = await stageOpen();
      await h.inject(message(id));
      await held.promise;
      await vi.waitFor(() => expect(count('cli-wait')).toBe(1), poll);
      if (winner === 'revoke') h.cfg.access.allowedUsers = [];
      else if (winner === 'disable') h.cfg.orca!.dmFinalCard = false;
      else if (winner === 'wait terminal') {
        await hold('hold-read');
        await release('hold-wait');
        await vi.waitFor(() => expect(count('cli-read')).toBe(2), poll);
        expect((await row(id))?.status).toBe('send_accepted');
      } else {
        await release('hold-wait');
        await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      }
      expect((await row(id))?.dmDisplay?.oneSecond.phase).toBe('add_unknown');
      unpause.release();
      await ownerFinished.promise;
      expect(count('add', id)).toBe(0);
      const reaction = (await row(id))?.dmDisplay?.oneSecond;
      expect(reaction).toMatchObject(reaction?.phase === 'settled' ? { evidence: 'never_created' }
        : { phase: 'pending', evidence: 'create_not_sent' });
      await release('hold-read');
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe(winner === 'revoke' ? 'failed_terminal' : 'outbound_sent'), poll);
      await settled(id);
      expect(replyRequest(id).map(r => r.data.msg_type)).toEqual(winner === 'revoke' ? [] : [winner === 'disable' ? 'post' : 'interactive']);
      checkSends('tokA');
    } finally {
      unpause.release();
      await release('hold-read');
      mock.mockRestore();
    }
  }, 16_000);

  it.each(['before', 'after'] as const)('keeps old OneSecond inert on reconnect %s the no-send write', async point => {
    const id = 'om_onesec_exact_done_restart', b = 'om_onesec_exact_done_next';
    const aboutToRecordNoSend = barrier(), allowNoSend = barrier();
    const gate = holdClaim(id, 'after', 'OneSecond', point === 'before' ? () => {
      aboutToRecordNoSend.release();
      return allowNoSend.promise;
    } : undefined);
    try {
      await hold('hold-wait');
      const first = await stageOpen();
      await first.inject(message(id));
      await gate.held.promise;
      await vi.waitFor(() => expect(count('cli-wait')).toBe(1), poll);
      const a = (await row(id))!.accepted!;
      const originalLease = await readlink(leaseLink());
      await hold('hold-read');
      await release('hold-wait');
      await vi.waitFor(() => expect(count('cli-read')).toBe(2), poll);
      expect((await row(id))?.status).toBe('send_accepted');
      service.log({ op: 'exact-done-consumed-before-onesec-reconnect', id });
      gate.unpause.release();
      if (point === 'after') {
        await gate.ownerFinished.promise;
        expect((await row(id))?.dmDisplay?.oneSecond.evidence).toBe('create_not_sent');
      } else await aboutToRecordNoSend.promise;
      await stop();
      if (point === 'before') expect((await row(id))?.dmDisplay?.oneSecond.phase).toBe('add_unknown');
      await hold('hold-wait');
      gate.mock.mockRestore();
      const scanned = barrier();
      let selected = false;
      const scanMock = observe(store => {
        const scan = store.listTypingWork;
        store.listTypingWork = async (...args) => {
          const before = await row(id);
          const rows = await scan(...args);
          if (before?.dmDisplay?.oneSecond.phase === 'pending' && store.listTypingWork !== scan) {
            store.listTypingWork = scan;
            selected = rows.some(r => r.sourceMessageId === id);
            scanned.release();
          }
          return rows;
        };
      });
      let after;
      try {
        after = await stageOpen();
        await vi.waitFor(() => expect(waitCalls(a.requestId)).toHaveLength(2), poll);
        expect(await readlink(leaseLink())).toBe(originalLease);
        allowNoSend.release();
        await gate.ownerFinished.promise;
        await scanned.promise;
      } finally { scanMock.mockRestore(); }
      expect(selected).toBe(false);
      expect((await row(id))?.dmDisplay?.oneSecond).toMatchObject({ phase: 'pending', cleanup: false, evidence: 'create_not_sent' });
      expect(count('add', id)).toBe(0);
      expect(count('reply', id)).toBe(0);
      service.log({ op: 'replacement-wait-held-no-onesec', id });
      await hold('hold-wait-tokB');
      expectedAdds.push([b, 'OneSecond']);
      await after.inject(message(b, { text: 'tokB' }));
      await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
      expect((await row(b))?.status).toBe('received');
      await release('hold-read');
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(b))?.status).toBe('send_accepted'), poll);
      expect((await row(id))?.accepted?.requestId).toBe(a.requestId);
      expect((await row(b))?.accepted?.requestId).not.toBe(a.requestId);
      expect(await readlink(leaseLink())).not.toBe(originalLease);
      await release('hold-wait-tokB');
      await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
      for (const [source, answer] of [[id, 'ACK-A'], [b, 'ACK-B']] as const) {
        const [reply] = replyRequest(source);
        expect(reply?.path.message_id).toBe(source);
        expect(reply?.data.msg_type).toBe('interactive');
        expect(JSON.parse(reply!.data.content).body.elements[0].text.content).toBe(answer);
      }
      await settled(id); await settled(b);
      checkBodies(id, b); checkSends('tokA', 'tokB');
    } finally {
      gate.unpause.release();
      allowNoSend.release();
      await release('hold-read');
      gate.mock.mockRestore();
    }
  }, 18_000);

  it.each(['queued', 'submitted', 'turn_running', 'blocked', 'missing identity', 'shared conflict', 'shared done'] as const)(
    'uses only verified fresh wait evidence for an admitted OneSecond intent (%s)', async state => {
      const id = 'om_onesec_resumed_sample';
      const key = orcaLedgerKey(appId, id);
      // Preserve the initial pending record, including its absent evidence,
      // while acquiring a real synthetic acceptance and Home lease.
      const mock = observe(store => {
        const own = store.withTypingOwner;
        store.withTypingOwner = (candidate, work) => candidate === key ? Promise.resolve() : own(candidate, work);
      });
      try {
        await hold('hold-wait');
        const old = await stageOpen();
        await old.inject(message(id));
        await vi.waitFor(() => expect(count('cli-wait')).toBe(1), poll);
        const a = (await row(id))!.accepted!;
        const lease = await readlink(leaseLink());
        await stop();
        mock.mockRestore();
        const previous = (await row(id))!.dmDisplay!.oneSecond;
        expect(previous).toMatchObject({ phase: 'pending', cleanup: false });
        expect(previous.evidence).toBeUndefined();
        await stageOpen();
        await vi.waitFor(() => expect(waitCalls(a.requestId)).toHaveLength(2), poll);
        expect(await readlink(leaseLink())).toBe(lease);
        expect((await ledger.listTypingWork(appId)).some(r => r.key === key)).toBe(false);
        expect(count('add', id)).toBe(0);
        if (['queued', 'submitted', 'turn_running'].includes(state)) {
          expectedAdds.push([id, 'OneSecond']);
          if (state === 'turn_running') expectedAdds.push([id, 'Typing']);
          await sample(a, state);
          await vi.waitFor(() => expect(service.events('add', id).map(e => e.emoji))
            .toEqual(state === 'turn_running' ? ['OneSecond', 'Typing'] : ['OneSecond']), poll);
          await release('hold-wait');
          await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
          checkBodies(id);
        } else {
          await overrideWait(a, state === 'shared done' ? 0 : 2, state === 'shared done'
            ? { status: 'done', turn: 'shared', outcome: 'success' }
            : { status: 'timed_out', stage: 'turn_running', ...(state === 'blocked' ? { blockedOn: 'permission' }
              : state === 'missing identity' ? { requestId: undefined } : { turn: 'shared' }) });
          await release('hold-wait');
          await vi.waitFor(async () => expect((await row(id))?.uncertainty?.phase).toBe('answer'), poll);
          expect(await readlink(leaseLink())).toBe(lease);
          checkBodies();
        }
        await settled(id);
        checkSends('tokA');
      } finally { mock.mockRestore(); }
    }, 16_000);

  it.skipIf(process.platform === 'win32')('isolates a paused reaction SDK and immediately recovers the original accepted request after SIGKILL', async () => {
    const id = 'om_a', b = 'om_after_dead_stage_owner', command = 'om_stop_dead_stage_owner';
    const key = orcaLedgerKey(appId, id);
    const startFile = join(dirname(ledger.filePath), 'reaction-start-' + createHash('sha256').update(key).digest('hex') + '.lock');
    const foreign = service.seed(id, 'OneSecond');
    const mock = observe(store => {
      const own = store.withTypingOwner;
      store.withTypingOwner = (candidate, work) => candidate === key ? Promise.resolve() : own(candidate, work);
    });
    let exited: ReturnType<typeof crashWorker> | undefined;
    let childPid: number | undefined;
    try {
      await hold('hold-wait');
      const first = await stageOpen();
      await first.inject(message(id));
      await vi.waitFor(() => expect(count('cli-wait')).toBe(1), poll);
      const a = (await row(id))!;
      const accepted = a.accepted!;
      const lease = await readlink(leaseLink());
      await stop();
      mock.mockRestore();
      expectedAdds.push([id, 'OneSecond'], [b, 'OneSecond']);
      await overrideWait(accepted, 2, { status: 'timed_out', stage: 'queued' }, { holdAfter: true });
      exited = crashWorker('stage-reaction-after-effect');
      await vi.waitFor(() => expect(waitCalls(accepted.requestId)).toHaveLength(2), poll);
      await release('hold-wait');
      let reactionId: string | undefined;
      await vi.waitFor(async () => {
        const owner = JSON.parse(await readFile(marker('stage-reaction-owner'), 'utf8'));
        childPid = owner.pid;
        reactionId = owner.rid;
      }, poll);
      expect(process.kill(childPid!, 0)).toBe(true);
      await expect(readFile(ledger.filePath + '.lock.lock')).rejects.toMatchObject({ code: 'ENOENT' });
      const startOwner = await readFile(startFile, 'utf8');
      expect(JSON.parse(startOwner)).toMatchObject({ pid: childPid, token: expect.any(String) });
      const before = await row(id);
      expect(before?.accepted).toEqual(accepted);
      expect(before?.dmDisplay?.oneSecond).toMatchObject({ phase: 'add_unknown', evidence: 'create_started' });
      expect(before?.dmDisplay?.oneSecond.reactionId).toBeUndefined();
      expect(await readlink(leaseLink())).toBe(lease);
      expect(service.visible(id).some(r => r.reaction_id === reactionId)).toBe(true);

      const stopSource = { ...a.source, messageId: command, replyToMessageId: command };
      const stopInput = { source: stopSource, scopeId: a.scopeId, orcaSessionId: a.orcaSessionId, inboundText: '/stop' };
      await expect(ledger.recordStop(stopInput, id, () => true)).rejects.toThrow('orca_ledger_busy');
      await expect(ledger.stopTyping(key, () => true)).rejects.toThrow('orca_ledger_busy');
      expect(await readFile(startFile, 'utf8')).toBe(startOwner);
      expect(await row(id)).toEqual(before);
      expect(await row(command)).toBeUndefined();
      const after = await open(15_000, [allowed], [listed], true, true);
      await after.inject(message(b, { text: 'tokB' }));
      await vi.waitFor(() => expect(marks(b)).toEqual(['OneSecond']), poll);
      expect((await row(b))?.status).toBe('received');
      checkSends('tokA');

      process.kill(childPid!, 'SIGKILL');
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      childPid = undefined;
      const deathConfirmed = Date.now();
      await after.inject(stopMessage(command, id));
      const stopMs = Date.now() - deathConfirmed;
      await expect(readFile(startFile)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await row(id))?.accepted).toEqual(accepted);
      await hold('hold-wait-tokB');
      await release('hold-wait');
      await after.connection.activateOrcaDispatch!();
      await vi.waitFor(async () => {
        expect((await row(id))?.stoppedTerminal?.requestId).toBe(accepted.requestId);
        expect((await row(b))?.status).toBe('send_accepted');
      }, poll);
      expect((await row(b))?.accepted?.requestId).not.toBe(accepted.requestId);
      expect(await readlink(leaseLink())).not.toBe(lease);
      await release('hold-wait-tokB');
      await vi.waitFor(async () => expect((await row(b))?.status).toBe('outbound_sent'), poll);
      await settled(id); await settled(b);
      const elapsedMs = Date.now() - deathConfirmed;
      expect(elapsedMs).toBeLessThan(12_000);
      console.info('STAGE-REACTION-RECOVERY ' + JSON.stringify({ stopMs, elapsedMs, reactionId,
        accepted: accepted.requestId, replacement: (await row(b))?.accepted?.requestId }));
      expect(service.events('delete', id).map(e => e.rid)).toEqual([reactionId]);
      expect(service.visible(id)).toEqual(foreign);
      const [reply] = replyRequest(b);
      expect(reply?.path.message_id).toBe(b);
      expect(reply?.data.msg_type).toBe('interactive');
      expect(JSON.parse(reply!.data.content).body.elements[0].text.content).toBe('ACK-B');
      checkBodies(command, b); checkSends('tokA', 'tokB');
    } finally {
      if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch { /* Already exited. */ } }
      await release('hold-wait');
      await exited;
      mock.mockRestore();
    }
  }, 20_000);

  it.each(['terminal', 'running'] as const)('waits for a new observation before using a v3 pending Typing on reconnect (%s)', async next => {
    const id = 'om_reconnect_pending';
    expectedAdds.push([id, 'OneSecond']);
    const { accepted: a } = await start(id);
    await stop();
    // Seed the format that 4daf2a2 wrote from a running observation before
    // it acquired the reaction owner. There was no attempted Typing POST.
    const snapshot = JSON.parse(await readFile(ledger.filePath, 'utf8'));
    const r = snapshot.records.find((r: ledgerModule.OrcaLedgerRecord) => r.sourceMessageId === id);
    r.dmDisplay.observation = { requestId: a.requestId, runtimeId: a.runtimeId, orcaSessionId: a.orcaSessionId, state: 'running' };
    r.typing = { phase: 'pending', cleanup: false, attempts: 0, updatedAt: r.updatedAt, emojiType: 'Typing' };
    snapshot.checksum = createHash('sha256').update(JSON.stringify(snapshot.records)).digest('hex');
    await writeFile(ledger.filePath, JSON.stringify(snapshot));
    if (next === 'terminal') {
      await writeFile(marker('history.json'), JSON.stringify([...a.baseline.entries,
        { kind: 'message', role: 'user', text: a.prompt },
        { kind: 'message', role: 'assistant', text: `[bridge-reply ${a.nonce}]\nACK-A\n[/bridge-reply ${a.nonce}]` },
      ]));
      await overrideWait(a, 0, { status: 'done', turn: 'own', outcome: 'success' });
    }
    const scanned = barrier();
    const mock = observe(store => {
      const scan = store.listTypingWork;
      store.listTypingWork = async (...args) => {
        const rows = await scan(...args);
        if (store.listTypingWork !== scan) {
          store.listTypingWork = scan;
          expect(rows.some(r => r.sourceMessageId === id)).toBe(false);
          scanned.release();
        }
        return rows;
      };
    });
    try {
      await stageOpen();
      await vi.waitFor(() => expect(waitCalls(a.requestId)).toHaveLength(2), poll);
      await scanned.promise;
      mock.mockRestore();
      expect(marks(id)).toEqual(['OneSecond']);
      if (next === 'running') {
        expectedAdds.push([id, 'Typing']);
        await sample(a, 'turn_running');
        await vi.waitFor(() => expect(marks(id)).toEqual(['Typing']), poll);
      }
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      await settled(id);
      checkBodies(id); checkSends('tokA');
    } finally { mock.mockRestore(); }
  }, 16_000);

  it('keeps the final checkpoint independent of a running-only snapshot stall', async () => {
    const id = 'om_running_write_eliminated';
    expectedAdds.push([id, 'OneSecond']);
    let skipOwner = false, displayWrites = 0;
    const releaseWrite = barrier();
    const mock = observe(store => {
      const own = store.withTypingOwner;
      store.withTypingOwner = (key, work) => skipOwner ? Promise.resolve() : own(key, work);
    });
    const write = atomicModule.writeFileAtomic;
    const atomic = vi.spyOn(atomicModule, 'writeFileAtomic').mockImplementation(async (target, payload, options) => {
      if (target === ledger.filePath && JSON.parse(payload.toString()).records.some((r: ledgerModule.OrcaLedgerRecord) =>
        r.sourceMessageId === id && r.status === 'send_accepted' && r.dmDisplay?.observation?.state === 'running' &&
        r.typing?.phase === 'pending')) {
        displayWrites++;
        await releaseWrite.promise;
      }
      return write(target, payload, options);
    });
    try {
      const { accepted } = await start(id);
      skipOwner = true;
      await sample(accepted, 'turn_running');
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      expect(displayWrites).toBe(0);
      expect((await row(id))?.typing).toBeUndefined();
      await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
      checkBodies(id); checkSends('tokA');
    } finally { releaseWrite.release(); atomic.mockRestore(); mock.mockRestore(); }
  }, 16_000);

  it('shares the snapshot lock for the necessary Typing intent, with no POST after a held write loses to done', async () => {
    const id = 'om_required_intent_stall';
    expectedAdds.push([id, 'OneSecond']);
    const entered = barrier(), unpause = barrier(), verifying = barrier();
    const mock = observe(store => {
      const verify = store.recordVerifiedAnswer;
      store.recordVerifiedAnswer = (...args) => { verifying.release(); return verify(...args); };
    });
    const write = atomicModule.writeFileAtomic;
    const atomic = vi.spyOn(atomicModule, 'writeFileAtomic').mockImplementation(async (target, payload, options) => {
      if (target === ledger.filePath && JSON.parse(payload.toString()).records.some((r: ledgerModule.OrcaLedgerRecord) =>
        r.sourceMessageId === id && r.status === 'send_accepted' && r.typing?.phase === 'add_unknown')) {
        service.log({ op: 'required-typing-intent-write-held', id });
        entered.release();
        await unpause.promise;
      }
      return write(target, payload, options);
    });
    try {
      const { accepted } = await start(id);
      await sample(accepted, 'turn_running');
      await entered.promise;
      await release('hold-wait');
      await verifying.promise;
      expect((await row(id))?.status).toBe('send_accepted');
      expect(count('reply', id)).toBe(0);
      expect(await readlink(leaseLink())).toBeTruthy();
      service.log({ op: 'required-typing-intent-write-released', id });
      unpause.release();
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      await settled(id);
      await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
      checkBodies(id); checkSends('tokA');
    } finally { unpause.release(); atomic.mockRestore(); mock.mockRestore(); }
  }, 16_000);

  it('releases Home and replies while the accepted Typing REST call is held, then cleans its late receipt', async () => {
    const id = 'om_typing_late_receipt';
    expectedAdds.push([id, 'OneSecond'], [id, 'Typing']);
    const { accepted } = await start(id);
    service.addMode = 'hold-receipt';
    await sample(accepted, 'turn_running');
    await vi.waitFor(() => expect(marks(id)).toEqual(['OneSecond', 'Typing']), poll);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
    expect((await row(id))?.typing).toMatchObject({ phase: 'add_unknown', cleanup: true });
    await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
    service.addGate.release();
    await settled(id);
    expect(marks(id)).toEqual([]);
    checkBodies(id); checkSends('tokA');
  }, 16_000);

  it.each(['present', 'add_unknown'] as const)('reconciles a v3 %s Typing on reconnect without reissuing POST', async phase => {
    const id = 'om_recover_stage_typing';
    expectedAdds.push([id, 'OneSecond'], [id, 'Typing']);
    let retireOldReactions = false;
    const mock = observe(store => {
      const own = store.withTypingOwner;
      store.withTypingOwner = (key, work) => retireOldReactions ? Promise.resolve() : own(key, work);
    });
    try {
      const { accepted } = await start(id);
      if (phase === 'add_unknown') service.addMode = 'lose-receipt';
      await sample(accepted, 'turn_running');
      await vi.waitFor(async () => expect((await row(id))?.typing?.phase).toBe(phase), poll);
      await vi.waitFor(() => expect(marks(id)).toContain('Typing'), poll);
      retireOldReactions = true;
      await stop();
      expect((await row(id))?.typing?.phase).toBe(phase);
      service.addMode = 'ok';
      await stageOpen();
      await vi.waitFor(async () => expect((await row(id))?.typing?.phase).toBe('settled'), poll);
      expect(marks(id)).not.toContain('Typing');
      if (phase === 'add_unknown') expect(service.events('list', id)).toContainEqual(expect.objectContaining({ emoji: 'Typing' }));
      expect((await row(id))?.status).toBe('send_accepted');
      await release('hold-wait');
      await vi.waitFor(async () => expect((await row(id))?.status).toBe('outbound_sent'), poll);
      await settled(id);
      checkBodies(id); checkSends('tokA');
    } finally { mock.mockRestore(); }
  }, 16_000);
});

async function seedQuestionPair() {
  const chatId = 'oc_dm_' + allowed;
  const original = { appId, chatId, chatType: 'p2p' as const, senderOpenId: allowed, senderType: 'user' as const };
  const orcaSessionId = session.slice('orca_session_id:'.length);
  for (const [messageId, inboundText] of [['om_a', 'tokA'], ['om_b', 'tokB']] as const) {
    await ledger.recordInbound({ source: { appId, chatId, chatType: 'p2p', senderId: allowed, original,
      messageId, replyToMessageId: messageId }, scopeId: chatId, inboundText, orcaSessionId });
  }
}

async function prepareRecoveryTarget(id = 'om_service_recovery') {
  const h = await open(1500);
  const paths = resolveAppPaths({ profile: 'gate6b' });
  await saveRootConfig(createRootConfig('gate6b', h.cfg), paths.configFile);
  await register({ appId, tenant: 'feishu', profileName: 'gate6b', agentKind: 'orca',
    configPath: paths.configFile, version: 'synthetic', registryFile: paths.userRegistryFile });

  const chatId = 'oc_dm_' + allowed;
  const original = { appId, chatId, chatType: 'p2p' as const, senderOpenId: allowed, senderType: 'user' as const };
  const { record } = await ledger.recordInbound({ source: { appId, messageId: id, replyToMessageId: id,
    chatId, chatType: 'p2p', senderId: allowed, senderIdType: 'open_id', original },
  scopeId: chatId, inboundText: 'tokA', orcaSessionId: session.slice('orca_session_id:'.length) });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, session, record.inboundText);
  prepared.runtimeId = 'cp4-local-runtime';
  await ledger.prepareSend(record.key, prepared);
  const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: session.slice('orca_session_id:'.length),
    delivery: 'admitted_submitted' as const };
  await ledger.recordSendAccepted(record.key, accepted);
  const acceptedRow = (await ledger.get(record.key))!;
  await ledger.markUncertain(record.key, 'answer', 'reconcile', acceptedRow.revision);
  const home = await acquireOrcaHome(accepted.orcaSessionId, accepted.nonce);
  await home.recordAcceptance(accepted);
  await home.preserve();
  await writeFile(marker('receipts.json'), JSON.stringify({ [accepted.requestId]: { requestId: accepted.requestId,
    prompt: accepted.prompt } }));
  const priorSend = { verb: 'send', session, requestId: accepted.requestId, prompt: accepted.prompt };
  await writeFile(marker('calls.jsonl'), JSON.stringify(priorSend) + '\n');
  return { id, record, accepted, priorSend, chatId, original };
}

function crashWorker(mode: string) {
  const child = promisify(execFile)(process.execPath, [viteNode, crashFixture, dirname(dirname(ledger.filePath)), mode, appId, session],
    { cwd: checkout, env: process.env, timeout: 9000, killSignal: 'SIGKILL' });
  return child.then(() => undefined, (err: unknown) => err);
}

describe('request-scoped /stop through SDK 0.6.1 events', () => {
  it.each([
    { name: 'own failure', code: 0, terminal: { status: 'done', turn: 'own', outcome: 'failure' } },
    { name: 'own cancellation', code: 0, terminal: { status: 'done', turn: 'own', outcome: 'cancellation' } },
    { name: 'pre-turn refusal', code: 1, terminal: { status: 'refused', reason: 'rejected_before_turn' } },
  ])('persists $name bodylessly and releases only A after terminal-proof SIGKILL', async ({ code, terminal }) => {
    await seedQuestionPair();
    await hold('hold-wait-tokA');
    const exited = crashWorker('bodyless-persist');
    try {
      await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
      const a = (await row('om_a'))!.accepted!;
      await overrideWait(a, code, terminal);
      await release('hold-wait-tokA');
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      expect((await row('om_a'))?.bodylessTerminal).toMatchObject({ ...terminal,
        requestId: a.requestId, orcaSessionId: a.orcaSessionId, runtimeId: a.runtimeId });
      expect((await row('om_a'))?.status).toBe('failed_terminal');
      await expect(readlink(leaseLink())).resolves.toBeTruthy();
      expect(replyText('om_a')).toEqual([]);

      await open();
      await sent('om_b', 'B');
      expect((await row('om_a'))?.bodylessHomeSettled).toBe(true);
      expect(waitCalls(a.requestId)).toHaveLength(1);
      expect(sentRequests()).toHaveLength(2);
      checkBodies('om_b');
    } finally {
      await release('hold-wait-tokA');
      await exited;
    }
  }, 16000);

  it('settles a bodyless A after SIGKILL following its exact Home release and advances B', async () => {
    await seedQuestionPair();
    await hold('hold-wait-tokA');
    const exited = crashWorker('bodyless-release');
    try {
      await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
      const a = (await row('om_a'))!.accepted!;
      await overrideWait(a, 0, { status: 'done', turn: 'own', outcome: 'failure' });
      await release('hold-wait-tokA');
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      expect((await row('om_a'))?.bodylessTerminal).toMatchObject({ requestId: a.requestId,
        orcaSessionId: a.orcaSessionId, runtimeId: a.runtimeId, status: 'done', turn: 'own', outcome: 'failure' });
      await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });

      await open();
      await sent('om_b', 'B');
      expect((await row('om_a'))?.bodylessHomeSettled).toBe(true);
      expect(waitCalls(a.requestId)).toHaveLength(1);
      expect(sentRequests()).toHaveLength(2);
      checkBodies('om_b');
    } finally {
      await release('hold-wait-tokA');
      await exited;
    }
  }, 16000);

  it('recovers one accepted row through the real running profile service control command', async () => {
    const { id, record, accepted, priorSend, chatId, original } = await prepareRecoveryTarget();
    expect(JSON.parse(await readFile(marker('receipts.json'), 'utf8'))[accepted.requestId]).toEqual({
      requestId: accepted.requestId, prompt: accepted.prompt,
    });

    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const outcome = await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: id, timeoutMs: 5000 });
      expect(calls().filter(call => call.invalid)).toEqual([]);
      expect(outcome)
        .toBe('recovered');
      expect(await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: id, timeoutMs: 5000 }))
        .toBe('refused');
    } finally { output.mockRestore(); }

    expect((await row(id))?.status).toBe('outbound_sent');
    expect((await row(id))?.verifiedAnswer).toMatchObject({ requestId: accepted.requestId });
    expect((await row(id))?.sentReply?.feishuMessageId).toBe('om_out_' + id);
    expect(calls().filter(call => call.verb === 'send')).toEqual([priorSend]);
    expect(calls().filter(call => call.verb === 'wait').map(call => call.requestId)).toEqual([accepted.requestId]);
    expect(service.events('reply', id)).toHaveLength(1);
    expect(service.events('reply', id)[0]?.request?.path.message_id).toBe(id);
    expect(service.events('reply', id)[0]?.request?.data.uuid).toBe(record.dispatchToken);
    expect(replyText(id)).toEqual(['ACK-A']);

    const idB = 'om_service_recovery_B';
    const sourceB = { appId, messageId: idB, replyToMessageId: idB, chatId, chatType: 'p2p' as const,
      senderId: allowed, senderIdType: 'open_id' as const, original };
    const { record: receivedB } = await ledger.recordInbound({ source: sourceB, scopeId: chatId,
      inboundText: 'tokB', orcaSessionId: session.slice('orca_session_id:'.length) });
    const preparedB = syntheticOrcaPreparation(receivedB.dispatchToken, session, receivedB.inboundText);
    preparedB.runtimeId = 'cp4-local-runtime';
    preparedB.baseline = { entries: JSON.parse(await readFile(marker('history.json'), 'utf8')), limited: false };
    await ledger.prepareSend(receivedB.key, preparedB);
    const acceptedB = { ...preparedB, requestId: randomUUID(), orcaSessionId: session.slice('orca_session_id:'.length),
      delivery: 'admitted_submitted' as const };
    await ledger.recordSendAccepted(receivedB.key, acceptedB);
    const beforeUncertainB = (await ledger.get(receivedB.key))!;
    await ledger.markUncertain(receivedB.key, 'answer', 'reconcile', beforeUncertainB.revision);
    const homeB = await acquireOrcaHome(acceptedB.orcaSessionId, acceptedB.nonce);
    await homeB.recordAcceptance(acceptedB);
    await homeB.preserve();
    const receiptMap = JSON.parse(await readFile(marker('receipts.json'), 'utf8'));
    receiptMap[acceptedB.requestId] = { requestId: acceptedB.requestId, prompt: acceptedB.prompt };
    await writeFile(marker('receipts.json'), JSON.stringify(receiptMap));

    scenario('timeout_until_resume');
    expect(await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: idB, timeoutMs: 5000 }))
      .toBe('deferred');
    expect((await row(idB))?.status).toBe('uncertain');
    expect(replyText(idB)).toEqual([]);
    scenario('normal');
    expect(await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: idB, timeoutMs: 5000 }))
      .toBe('recovered');
    expect((await row(idB))?.status).toBe('outbound_sent');
    expect(waitCalls(acceptedB.requestId).length).toBeGreaterThan(1);
    expect(waitCalls(acceptedB.requestId).every(call => call.requestId === acceptedB.requestId)).toBe(true);
    expect(calls().filter(call => call.verb === 'send')).toEqual([priorSend]);
    expect(replyText(idB)).toEqual(['ACK-B']);
  });

  it('reports deferred after a Feishu reply effect loses its receipt and never resends it', async () => {
    const { id, accepted, priorSend } = await prepareRecoveryTarget('om_service_reply_receipt_lost');
    service.lostReplyReceipts.add(id);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    let outcome: string;
    try {
      outcome = await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: id, timeoutMs: 5000 });
    } finally { output.mockRestore(); }

    expect(outcome!).toBe('deferred');
    expect((await row(id))?.status).toBe('uncertain');
    expect((await row(id))?.uncertainty).toMatchObject({ phase: 'outbound', reasonCode: 'reply_unknown' });
    expect((await row(id))?.sentReply).toBeUndefined();
    expect(service.events('reply', id)).toHaveLength(1);
    expect(service.events('reply-effect-without-receipt', id)).toHaveLength(1);
    expect(calls().filter(call => call.verb === 'send')).toEqual([priorSend]);
    expect(waitCalls(accepted.requestId).map(call => call.requestId)).toEqual([accepted.requestId]);
  });

  it('reports terminal after exact answer-unverifiable cleanup without sending a Feishu body', async () => {
    scenario('answer_unverifiable');
    const { id, accepted, priorSend } = await prepareRecoveryTarget('om_service_answer_unverifiable');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    let outcome: string;
    try {
      outcome = await runOrcaAnswerRecovery({ profile: 'gate6b', appId, sourceMessageId: id, timeoutMs: 5000 });
    } finally { output.mockRestore(); }

    const completed = await row(id);
    expect(outcome!).toBe('terminal');
    expect(completed).toMatchObject({ status: 'failed_terminal', terminalFailure: {
      phase: 'answer', reasonCode: 'answer_unverifiable' }, answerHomeSettled: true,
      answerTerminal: { requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId,
        runtimeId: accepted.runtimeId, status: 'done', turn: 'own', outcome: 'success' } });
    expect(completed?.verifiedAnswer).toBeUndefined();
    expect(completed?.sentReply).toBeUndefined();
    await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
    expect(service.events('reply', id)).toEqual([]);
    expect(calls().filter(call => call.verb === 'send')).toEqual([priorSend]);
    expect(waitCalls(accepted.requestId).every(call => call.requestId === accepted.requestId)).toBe(true);
  });

  it.each(['answer-terminal-before-home', 'answer-terminal-after-home'] as const)(
    'finishes answer-unverifiable A cleanup after SIGKILL at %s, then lets B reply once', async mode => {
      scenario('answer_unverifiable');
      await seedQuestionPair();
      await hold('hold-wait-tokA');
      const exited = crashWorker(mode);
      try {
        await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
        const a = (await row('om_a'))!.accepted!;
        await release('hold-wait-tokA');
        expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
        const failed = (await row('om_a'))!;
        expect(failed).toMatchObject({ status: 'failed_terminal', terminalFailure: {
          phase: 'answer', reasonCode: 'answer_unverifiable' }, answerTerminal: {
          requestId: a.requestId, orcaSessionId: a.orcaSessionId, runtimeId: a.runtimeId,
          status: 'done', turn: 'own', outcome: 'success' } });
        expect(failed.verifiedAnswer).toBeUndefined();
        expect(replyText('om_a')).toEqual([]);
        if (mode === 'answer-terminal-before-home') await expect(readlink(leaseLink())).resolves.toBeTruthy();
        else await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });

        await open();
        await sent('om_b', 'B');
        expect((await row('om_a'))?.answerHomeSettled).toBe(true);
        expect((await row('om_b'))?.status).toBe('outbound_sent');
        expect(waitCalls(a.requestId)).toHaveLength(1);
        expect(sentRequests().filter(call => call.prompt?.includes('tokA'))).toHaveLength(1);
        expect(replyText('om_a')).toEqual([]);
        expect(replyText('om_b')).toEqual(['ACK-B']);
      } finally {
        await release('hold-wait-tokA');
        await exited;
      }
    }, 16000);

  it('releases the exact A lease after SIGKILL with its terminal proof persisted but lock still held', async () => {
    await seedQuestionPair();
    const before = (await row('om_a'))!;
    const prepared = syntheticOrcaPreparation(before.dispatchToken, session, before.inboundText);
    prepared.runtimeId = 'cp4-local-runtime';
    await ledger.prepareSend(before.key, prepared);
    const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: session.slice('orca_session_id:'.length),
      delivery: 'admitted_submitted' as const };
    await ledger.recordSendAccepted(before.key, accepted);
    const acceptedRow = (await row('om_a'))!;
    const proof = { status: 'done' as const, turn: 'own' as const, outcome: 'success' as const,
      requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId, runtimeId: accepted.runtimeId };
    expect((await ledger.recordAnswerUnverifiable(before.key, acceptedRow.revision, proof)).applied).toBe(true);
    const home = await acquireOrcaHome(accepted.orcaSessionId, accepted.nonce);
    await home.recordAcceptance(accepted);
    await home.preserve();

    const exited = crashWorker('answer-home-proof-only');
    try {
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      const lease = await readlink(leaseLink());
      const proofFile = JSON.parse(await readFile(join(lease, 'stopped-terminal'), 'utf8'));
      expect(proofFile.proof).toEqual(proof);
      expect(await row('om_a')).toMatchObject({ terminalFailure: { reasonCode: 'answer_unverifiable' }, answerTerminal: proof });
      expect((await row('om_a'))?.answerHomeSettled).toBeUndefined();
      expect(replyText('om_a')).toEqual([]);

      await open();
      await sent('om_b', 'B');
      expect((await row('om_a'))?.answerHomeSettled).toBe(true);
      expect(waitCalls(accepted.requestId)).toHaveLength(0);
      expect(calls().filter(call => call.verb === 'send')).toHaveLength(1);
      expect(replyText('om_a')).toEqual([]);
      expect(replyText('om_b')).toEqual(['ACK-B']);
    } finally { await exited; }
  }, 16000);

  it('recovers a stopped request only after its exact own-success proof, without resending A', async () => {
    await seedQuestionPair();
    await hold('hold-wait-tokA');
    const exited = crashWorker('terminal-release');
    const command = stopMessage('om_stop_terminal', 'om_a');
    try {
      await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
      const a = (await row('om_a'))!.accepted!;
      const h = await open();
      await h.inject(command);
      await vi.waitFor(async () => expect((await row('om_stop_terminal'))?.stopCommand?.ack?.state).toBe('sent'), poll);
      await stop();
      await overrideWait(a, 0, { status: 'done', turn: 'own', outcome: 'success' });
      await release('hold-wait-tokA');
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await row('om_a'))?.status).toBe('send_accepted');
      expect((await row('om_a'))?.stoppedTerminal).toMatchObject({ requestId: a.requestId, status: 'done', turn: 'own', outcome: 'success' });
      expect(replyText('om_a')).toEqual([]);

      const waits = waitCalls(a.requestId).length;
      await open();
      await sent('om_b', 'B');
      expect(waitCalls(a.requestId)).toHaveLength(waits);
      expect((await row('om_a'))?.terminalFailure?.reasonCode).toBe('stopped');
      checkSends('tokA', 'tokB');
      checkBodies('om_b', 'om_stop_terminal');
    } finally {
      await release('hold-wait-tokA');
      await exited;
    }
  }, 16000);

  it('keeps Home and adjacent B fenced after an unstopped shared completion', async () => {
    await seedQuestionPair();
    await hold('hold-wait-tokA');
    const h = await open();
    await h.inject(message('om_a'));
    await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
    const a = (await row('om_a'))!.accepted!;
    await overrideWait(a, 0, { status: 'done', turn: 'shared', outcome: 'success' });
    await release('hold-wait-tokA');
    await vi.waitFor(async () => expect((await row('om_a'))?.uncertainty?.phase).toBe('answer'), poll);
    expect((await row('om_a'))?.stoppedTerminal).toBeUndefined();
    expect((await row('om_a'))?.terminalFailure).toBeUndefined();
    await expect(readlink(leaseLink())).resolves.toBeTruthy();
    expect((await row('om_b'))?.status).toBe('received');
    expect(sentRequests()).toHaveLength(1);
    expect(service.events('reply')).toEqual([]);
    await stop();
  }, 16000);

  it.each([
    ['runtime', 'post_wait_wrong_runtime'],
    ['Home', 'post_wait_wrong_home'],
  ] as const)('keeps A leased and B protected after an exact wait plus post-wait wrong %s', async (_identity, fakeScenario) => {
    scenario(fakeScenario);
    await seedQuestionPair();
    await hold('hold-wait-tokA');
    const h = await open();
    await h.inject(message('om_a'));
    await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
    const a = (await row('om_a'))!.accepted!;
    await vi.waitFor(() => expect(waitCalls(a.requestId)).toHaveLength(1), poll);
    const originalLease = await readlink(leaseLink());
    expect((await row('om_b'))?.status).toBe('received');
    await release('hold-wait-tokA');

    await vi.waitFor(async () => expect((await row('om_a'))?.uncertainty?.phase).toBe('answer'), poll);
    const uncertain = await row('om_a');
    expect(uncertain).toMatchObject({ status: 'uncertain', accepted: { requestId: a.requestId } });
    expect(uncertain?.stoppedTerminal).toBeUndefined();
    expect(uncertain?.answerTerminal).toBeUndefined();
    expect(uncertain?.bodylessTerminal).toBeUndefined();
    expect(uncertain?.verifiedAnswer).toBeUndefined();
    expect(uncertain?.terminalFailure).toBeUndefined();
    expect(await readlink(leaseLink())).toBe(originalLease);
    expect((await row('om_b'))?.status).toBe('received');
    expect(sentRequests()).toHaveLength(1);
    expect(service.events('reply')).toEqual([]);
    expect(replyText('om_a')).toEqual([]);
    await expect(acquireOrcaHome(a.orcaSessionId, randomUUID())).rejects.toMatchObject({ disposition: 'reconcile' });
    await stop();
  }, 16000);

  it('reconciles a stop accepted by the replacement SDK connection before dispatch activation', async () => {
    const old = await open();
    let outgoingStopped = false;
    try {
      await hold('hold-wait-tokA');
      expectAdds('om_a', 'om_b');
      await old.inject(message('om_a'));
      await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
      const a = (await row('om_a'))!.accepted!;
      const replacement = await open(12000, [allowed], [listed], true);
      await replacement.inject(stopMessage('om_stop_handoff', 'om_a'));
      await replacement.inject(message('om_b', { text: 'tokB' }));
      expect((await row('om_a'))?.stopRequestedBy).toBeDefined();
      expect((await row('om_b'))?.status).toBe('received');
      expect((await row('om_stop_handoff'))?.stopCommand?.ack).toBeUndefined();
      await old.connection.disconnect();
      outgoingStopped = true;
      await release('hold-wait-tokA');
      await replacement.connection.activateOrcaDispatch!();
      await sent('om_b', 'B');
      await vi.waitFor(async () => expect((await row('om_stop_handoff'))?.stopCommand?.ack?.state).toBe('sent'), poll);
      expect((await row('om_a'))?.stoppedTerminal?.requestId).toBe(a.requestId);
      checkBodies('om_stop_handoff', 'om_b');
      checkSends('tokA', 'tokB');
    } finally {
      if (bridge !== old.connection && !outgoingStopped) await old.connection.disconnect();
    }
  }, 12000);

  it('revisits A when a durable stop arrives after the uncertain CAS but before its visit returns', async () => {
    const committed = barrier(), returnSnapshot = barrier();
    const factory = ledgerModule.createOrcaMessageLedger;
    const mock = vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
      const store = factory(options);
      const mark = store.markUncertain;
      store.markUncertain = async (...args) => {
        const beforeStop = await mark(...args);
        if (args[0] === orcaLedgerKey(appId, 'om_a') && args[1] === 'answer') {
          committed.release();
          await returnSnapshot.promise;
        }
        return beforeStop;
      };
      return store;
    });
    try {
      const h = await open();
      await hold('hold-wait-tokA');
      expectAdds('om_a', 'om_b');
      await h.inject(message('om_a'));
      await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
      const a = (await row('om_a'))!.accepted!;
      await hold('blocked-wait');
      await release('hold-wait-tokA');
      await vi.waitFor(async () => expect((await row('om_a'))?.uncertainty?.phase).toBe('answer'), poll);
      await committed.promise;
      const priorWaits = waitCalls(a.requestId).length;
      await h.inject(stopMessage('om_stop_race', 'om_a'));
      await vi.waitFor(async () => expect((await row('om_stop_race'))?.stopCommand?.ack?.state).toBe('sent'), poll);
      await h.inject(message('om_b', { text: 'tokB' }));
      expect((await row('om_b'))?.status).toBe('received');
      await release('blocked-wait');
      returnSnapshot.release();

      await sent('om_b', 'B');
      expect(waitCalls(a.requestId)).toHaveLength(priorWaits + 1);
      expect((await row('om_a'))?.stoppedTerminal?.requestId).toBe(a.requestId);
      checkSends('tokA', 'tokB');
      checkBodies('om_stop_race', 'om_b');
    } finally {
      returnSnapshot.release();
      mock.mockRestore();
    }
  }, 12000);

  it.each([
    { status: 'done', turn: 'own', outcome: 'success', stage: 'turn_running' },
    { status: 'refused', reason: 'rejected_before_turn', turn: 'shared', stage: 'turn_running' },
  ])('retains the fence on contradictory terminal wire status $status', async wire => {
    const h = await open();
    await hold('hold-wait-tokA');
    expectAdds('om_a', 'om_b');
    await h.inject(message('om_a'));
    await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
    const a = (await row('om_a'))!.accepted!;
    const aLease = await readlink(leaseLink());
    await h.inject(message('om_b', { text: 'tokB' }));
    await h.inject(stopMessage('om_stop_wire', 'om_a'));
    await vi.waitFor(async () => expect((await row('om_stop_wire'))?.stopCommand?.ack?.state).toBe('sent'), poll);
    await overrideWait(a, wire.status === 'done' ? 0 : 1, wire);
    await release('hold-wait-tokA');
    await vi.waitFor(() => expect(waitCalls(a.requestId).length).toBeGreaterThanOrEqual(2), poll);
    expect((await row('om_a'))?.stoppedTerminal).toBeUndefined();
    expect(await readlink(leaseLink())).toBe(aLease);
    expect((await row('om_b'))?.status).toBe('received');
    checkSends('tokA');
    checkBodies('om_stop_wire');
  }, 12000);

  it('retries a live unstopped question after exact pre-admission refusal', async () => {
    const h = await open();
    await hold('inject-refusal');
    expectAdds('om_a');
    await h.inject(message('om_a'));
    await vi.waitFor(async () => expect((await row('om_a'))?.lastOutcome?.kind).toBe('proven_not_sent'), poll);
    await release('inject-refusal');
    await sent('om_a');
    checkSends('tokA', 'tokA');
    checkBodies('om_a');
  }, 12000);

  it('retires an exact non-admission lease after SIGKILL and drops retry when the source is revoked', async () => {
    const target = session.slice('orca_session_id:'.length);
    for (const [messageId, senderId, inboundText] of [['om_a', other, 'tokA'], ['om_b', allowed, 'tokB']] as const) {
      const chatId = 'oc_dm_' + senderId;
      const original = { appId, chatId, chatType: 'p2p' as const, senderOpenId: senderId, senderType: 'user' as const };
      await ledger.recordInbound({ source: { appId, chatId, chatType: 'p2p', senderId, original,
        messageId, replyToMessageId: messageId }, scopeId: chatId, inboundText, orcaSessionId: target });
    }
    await hold('inject-refusal');
    const crash = promisify(execFile)(process.execPath,
      [viteNode, crashFixture, dirname(dirname(ledger.filePath)), 'refusal-proof', appId, session],
      { cwd: checkout, env: process.env, timeout: 9000, killSignal: 'SIGKILL' });
    await expect(crash).rejects.toMatchObject({ signal: 'SIGKILL', killed: false });
    expect((await row('om_a'))?.sendNotAdmitted).toBe(true);
    expect(await readlink(leaseLink())).toContain('gate6b_synthetic.lease-');
    await release('inject-refusal');
    await open();
    await sent('om_b', 'B');
    expect((await row('om_a'))?.lastOutcome?.kind).toBe('proven_not_sent');
    checkBodies('om_b');
    checkSends('tokA', 'tokB');
  }, 16000);

  it('suppresses accepted A through a blocked wait and restart, and ignores a delayed duplicate while B owns Home', async () => {
    let h = await open();
    await hold('hold-wait-tokA');
    await hold('hold-wait-tokB');
    expectAdds('om_a', 'om_b');
    const command = stopMessage('om_stop_a', 'om_a', {}, 'om_a');
    await h.inject(message('om_a'));
    await vi.waitFor(() => expect(count('applied', 'om_a')).toBe(1), poll);
    await hold('blocked-wait');
    await release('hold-wait-tokA');
    await vi.waitFor(async () => expect((await row('om_a'))?.uncertainty?.phase).toBe('answer'), poll);
    const request = (await row('om_a'))!.accepted!;
    await h.inject(message('om_b', { text: 'tokB' }));
    await vi.waitFor(() => expect(count('applied', 'om_b')).toBe(1), poll);
    await h.inject(command);
    await vi.waitFor(() => expect(replyText('om_stop_a')).toEqual([expect.stringContaining('Orca 运行取消未获确认')]), poll);
    const stored = (await row('om_stop_a'))!;
    expect(stored.stopCommand?.targetKey).toBe(orcaLedgerKey(appId, 'om_a'));
    expect(service.events('reply', 'om_stop_a')[0]?.request?.data.uuid).toBe(stored.dispatchToken);
    await vi.waitFor(async () => expect((await row('om_a'))?.typing?.phase).toBe('settled'), poll);
    const bReaction = service.visible('om_b');
    expect(bReaction).toHaveLength(1);
    expect((await row('om_b'))?.status).toBe('received');
    expect(sentRequests()).toHaveLength(1);
    await stop();

    const callsBefore = waitCalls(request.requestId).length;
    await release('blocked-wait');
    h = await open();
    await vi.waitFor(async () => expect((await row('om_b'))?.status).toBe('send_accepted'), poll);
    const a = (await row('om_a'))!;
    expect(a.stoppedTerminal).toMatchObject({ requestId: request.requestId, runtimeId: request.runtimeId, status: 'done' });
    expect(a.terminalFailure?.reasonCode).toBe('stopped');
    expect(waitCalls(request.requestId).length).toBeGreaterThan(callsBefore);
    expect(service.visible('om_b')).toEqual(bReaction);
    await h.inject(command);
    expect((await row('om_b'))?.stopRequestedBy).toBeUndefined();
    await release('hold-wait-tokB');
    await vi.waitFor(() => expect(replyText('om_b')).toEqual(['ACK-B']), poll);
    expect(service.events('reply').map(entry => entry.id)).toEqual(['om_stop_a', 'om_b']);
    expect(sentRequests()).toHaveLength(2);
    expect(calls().filter(c => c.invalid)).toEqual([]);
  });

  it('requires a direct group mention and same trusted user, app, room, topic and explicit non-root parent', async () => {
    const h = await open(12000, [allowed], [listed, unlisted]);
    await hold('hold-wait');
    const topic = { group: listed, topic: true, mention: 'direct' as const };
    expectAdds('om_question');
    const original = message('om_question', topic);
    await h.inject(original);
    await vi.waitFor(async () => expect((await row('om_question'))?.accepted).toBeDefined(), poll);
    await h.inject(stopMessage('om_root', original.message.root_id, topic));
    await h.inject(stopMessage('om_admin', 'om_question', { ...topic, sender: admin }));
    await h.inject(stopMessage('om_owner', 'om_question', { ...topic, sender: owner }));
    await h.inject(stopMessage('om_room', 'om_question', { ...topic, group: unlisted }));
    await h.inject(stopMessage('om_wrong_root', 'om_question', topic, 'om_other_root'));
    const wrongTopic = stopMessage('om_wrong_thread', 'om_question', topic);
    wrongTopic.message.thread_id = 'omt_other';
    await h.inject(wrongTopic);
    await h.inject(stopMessage('om_no_mention', 'om_question', { ...topic, mention: undefined }));
    await h.inject(stopMessage('om_broadcast', 'om_question', { ...topic, mention: 'all' }));
    const fallback = stopMessage('om_fallback', 'om_question', topic);
    fallback.sender.sender_id = { user_id: allowed, union_id: allowed };
    await h.inject(fallback);
    await h.inject(stopMessage('om_other_app', 'om_question', topic), 'cli_other');
    for (const id of ['om_root', 'om_admin', 'om_owner', 'om_room', 'om_wrong_root', 'om_wrong_thread']) {
      await vi.waitFor(() => expect(replyText(id)).toEqual([expect.stringContaining('引用你发给我的原提问')]), poll);
      expect(service.events('reply', id)[0]?.request?.data.reply_in_thread).toBe(true);
    }
    for (const id of ['om_no_mention', 'om_broadcast', 'om_fallback', 'om_other_app']) {
      expect(await row(id)).toBeUndefined();
      expect(replyText(id)).toEqual([]);
    }
    expect((await row('om_question'))?.stopRequestedBy).toBeUndefined();

    await h.inject(stopMessage('om_explicit', 'om_question', topic));
    await vi.waitFor(() => expect(replyText('om_explicit')).toEqual([expect.stringContaining('Orca 运行取消未获确认')]), poll);
    expect(service.events('reply', 'om_explicit')[0]?.request?.data.reply_in_thread).toBe(true);
    await release('hold-wait');
    await vi.waitFor(async () => expect((await row('om_question'))?.status).toBe('failed_terminal'), poll);
    expect(sentRequests()).toHaveLength(1);
    expect(replyText('om_question')).toEqual([]);
  });

  it('cancels B before bridge admission while leaving the accepted A and its reaction alone', async () => {
    const h = await open();
    await hold('hold-wait');
    expectAdds('om_a', 'om_b');
    await h.inject(message('om_a', { group: listed, mention: 'direct' }));
    await vi.waitFor(async () => expect((await row('om_a'))?.status).toBe('send_accepted'), poll);
    await h.inject(message('om_b', { text: 'tokB', group: listed, mention: 'direct' }));
    await vi.waitFor(() => expect(count('applied', 'om_b')).toBe(1), poll);
    await h.inject(stopMessage('om_stop_b', 'om_b', { group: listed, mention: 'direct' }, 'om_b'));
    await vi.waitFor(() => expect(replyText('om_stop_b')).toEqual([expect.stringContaining('已取消这条提问')]), poll);
    expect((await row('om_b'))?.terminalFailure).toMatchObject({ phase: 'send', reasonCode: 'stopped' });
    expect((await row('om_a'))?.stopRequestedBy).toBeUndefined();
    expect(count('delete', 'om_a')).toBe(0);
    await release('hold-wait');
    await vi.waitFor(() => expect(replyText('om_a')).toEqual(['ACK-A']), poll);
    expect(sentRequests()).toHaveLength(1);
    expect(replyText('om_b')).toEqual([]);
  });

  it('waits for A in a shared turn without sending a runtime command or treating a command with arguments as a stop', async () => {
    const h = await open();
    await hold('hold-wait');
    expectAdds('om_a', 'om_b');
    await h.inject(message('om_a'));
    await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
    const commandLike = stopMessage('om_args', 'om_a');
    commandLike.message.content = JSON.stringify({ text: '/stop now' });
    await h.inject(commandLike);
    expect((await row('om_args'))?.stopCommand).toBeUndefined();
    expect((await row('om_a'))?.stopRequestedBy).toBeUndefined();
    await h.inject(message('om_b', { text: 'tokB' }));
    await h.inject(stopMessage('om_stop_shared', 'om_a'));
    await vi.waitFor(() => expect(replyText('om_stop_shared')).toEqual([expect.stringContaining('Orca 运行取消未获确认')]), poll);
    expect((await row('om_a'))?.stoppedTerminal).toBeUndefined();
    await hold('shared-wait');
    await release('hold-wait');
    await vi.waitFor(() => expect(count('cli-wait')).toBe(1), poll);
    await stop();
    expect((await row('om_a'))?.status).toBe('send_accepted');
    expect((await row('om_a'))?.stoppedTerminal).toBeUndefined();
    expect((await row('om_b'))?.status).toBe('received');
    expect((await row('om_args'))?.status).toBe('received');
    expect(service.events().filter(e => e.op.startsWith('cli-')).map(e => e.op)).toEqual(['cli-read', 'cli-send', 'cli-wait']);
    expect(replyText('om_a')).toEqual([]);
    expect(replyText('om_args')).toEqual([]);
  });

  it('holds Home on lost admission evidence across restart without a second send or a false cancellation ack', async () => {
    let h = await open();
    scenario('send_unknown');
    await hold('hold-send');
    expectAdds('om_a', 'om_b');
    await h.inject(message('om_a'));
    await vi.waitFor(() => expect(count('cli-send')).toBe(1), poll);
    await vi.waitFor(() => expect(count('applied', 'om_a')).toBe(1), poll);
    await h.inject(message('om_b', { text: 'tokB' }));
    await vi.waitFor(() => expect(count('applied', 'om_b')).toBe(1), poll);
    const command = stopMessage('om_stop_unknown', 'om_a');
    await h.inject(command);
    await vi.waitFor(() => expect(replyText('om_stop_unknown')).toEqual([expect.stringContaining('是否送达 Orca 尚未确认')]), poll);
    await release('hold-send');
    await vi.waitFor(async () => expect((await row('om_a'))?.uncertainty?.reasonCode).toBe('admission_unknown'), poll);
    await stop();
    h = await open();
    await h.inject(command);
    await h.inject(message('om_a'));
    expect((await row('om_b'))?.status).toBe('received');
    expect((await row('om_a'))?.prepared).toBeDefined();
    expect((await row('om_a'))?.accepted).toBeUndefined();
    expect(sentRequests()).toHaveLength(1);
    expect(service.events('reply').map(entry => entry.id)).toEqual(['om_stop_unknown']);
  });

  it.each([true, false])('reports only committed delivery evidence after a competing outbound claim (lost HTTP receipt=%s)', async lost => {
    let h = await open();
    expectAdds('om_a');
    const gate = barrier();
    service.replyGates.set('om_a', gate);
    if (lost) service.lostReplyReceipts.add('om_a');
    await h.inject(message('om_a'));
    await vi.waitFor(() => expect(count('reply', 'om_a')).toBe(1), poll);
    const priorClaim = (await row('om_a'))?.outboundClaim;
    const command = stopMessage('om_during_http', 'om_a');
    await h.inject(command);
    await vi.waitFor(() => expect(replyText('om_during_http')).toEqual([expect.stringContaining('送达尚未确认')]), poll);
    expect((await row('om_a'))?.outboundClaim).toEqual(priorClaim);
    gate.release();
    await vi.waitFor(async () => expect((await row('om_a'))?.status).toBe(lost ? 'uncertain' : 'outbound_sent'), poll);
    await stop();
    h = await open();
    await h.inject(command);
    await h.inject(stopMessage('om_after_http', 'om_a'));
    await vi.waitFor(() => expect(replyText('om_after_http')).toEqual([
      expect.stringContaining(lost ? '送达尚未确认' : '回复已发送'),
    ]), poll);
    expect(sentRequests()).toHaveLength(1);
    expect(service.events('reply').map(entry => entry.id)).toEqual(['om_a', 'om_during_http', 'om_after_http']);
    expect(count('reply-effect-without-receipt', 'om_a')).toBe(lost ? 1 : 0);
  });

  it('blocks a competing claim before HTTP and never repeats a stop ack with a lost receipt', async () => {
    const gate = barrier();
    const factory = ledgerModule.createOrcaMessageLedger;
    const mock = vi.spyOn(ledgerModule, 'createOrcaMessageLedger').mockImplementationOnce(options => {
      const store = factory(options);
      const claim = store.withOutboundClaim;
      store.withOutboundClaim = async (...args) => { await gate.promise; return claim(...args); };
      return store;
    });
    try {
      let h = await open();
      expectAdds('om_a');
      await h.inject(message('om_a'));
      await vi.waitFor(async () => expect((await row('om_a'))?.status).toBe('outbound_prepared'), poll);
      const command = stopMessage('om_lost_ack', 'om_a');
      service.lostReplyReceipts.add('om_lost_ack');
      await h.inject(command);
      await vi.waitFor(async () => expect((await row('om_lost_ack'))?.stopCommand?.ack?.state).toBe('unknown'), poll);
      gate.release();
      await stop();
      h = await open();
      await h.inject(command);
      await vi.waitFor(async () => expect((await row('om_a'))?.stopHomeSettled).toBe(true), poll);
      expect(service.events('reply').map(e => e.id)).toEqual(['om_lost_ack']);
      expect(count('reply-effect-without-receipt', 'om_lost_ack')).toBe(1);
      expect(sentRequests()).toHaveLength(1);
    } finally {
      gate.release();
      mock.mockRestore();
    }
  });

  it.each(['intent', 'terminal', 'terminal-proof', 'receipt', 'prepared', 'refusal'] as const)(
    'recovers exact Home work after SIGKILL at the %s checkpoint', async mode => {
      await seedQuestionPair();
      if (mode === 'terminal' || mode === 'terminal-proof' || mode === 'intent' || mode === 'receipt') await hold('hold-wait-tokA');
      if (mode === 'refusal') await hold('inject-refusal');
      const command = stopMessage('om_stop_crashed', 'om_a');
      const exited = crashWorker(mode);
      if (mode === 'terminal' || mode === 'terminal-proof' || mode === 'refusal') {
        if (mode === 'refusal') {
          await vi.waitFor(async () => expect(await readFile(marker('after-refusal-read'), 'utf8')).toBe('paused'), poll);
        } else {
          await vi.waitFor(async () => expect((await row('om_a'))?.accepted).toBeDefined(), poll);
        }
        // A stop can be committed by a replacement Feishu connection while
        // the outgoing process retains the original runtime lease.
        const { inject } = await open();
        await inject(command);
        await vi.waitFor(async () => expect((await row('om_stop_crashed'))?.stopCommand?.ack?.state).toBe('sent'), poll);
        await stop();
        if (mode === 'refusal') await hold('refusal-return');
        else await release('hold-wait-tokA');
      }
      expect(await exited).toMatchObject({ signal: 'SIGKILL', killed: false });
      const before = (await row('om_a'))!;
      if (mode === 'intent') {
        expect((await row('om_stop_crashed'))?.stopCommand?.ack).toBeUndefined();
        expect(before.accepted).toBeDefined();
      } else if (mode === 'terminal') {
        expect(before.stoppedTerminal?.requestId).toBe(before.accepted?.requestId);
        expect(before.status).toBe('send_accepted');
        const legacyDigest = createHash('sha256').update(canonicalizeJcs([before.accepted, before.stoppedTerminal])).digest('hex');
        await writeFile(join(await readlink(leaseLink()), 'stopped-terminal'), legacyDigest);
      } else if (mode === 'terminal-proof') {
        const a = before.accepted!;
        expect(before.stoppedTerminal).toBeUndefined();
        await overrideWait(a, 1, { status: 'unproven', reason: 'receipt_unreadable' });
        const home = await readlink(leaseLink());
        const markerPath = join(home, 'stopped-terminal');
        const receipt = await readFile(markerPath, 'utf8');
        const { generation, proof } = JSON.parse(receipt);
        const ownerPath = join(home, 'owner-' + generation);
        const pid = await readFile(ownerPath, 'utf8');
        await writeFile(ownerPath, pid + '0');
        expect(await recoverStoppedOrcaTerminal(a)).toBeUndefined();
        await writeFile(ownerPath, pid);
        expect(await recoverStoppedOrcaTerminal({ ...a, runtimeId: 'another-runtime' })).toBeUndefined();
        expect(await recoverStoppedOrcaTerminal(a)).toEqual(proof);
      } else if (mode === 'refusal') {
        await expect(readlink(leaseLink())).rejects.toMatchObject({ code: 'ENOENT' });
        expect(before).toMatchObject({ status: 'send_prepared', sendGate: 'started', sendNotAdmitted: true });
        expect(before.uncertainty).toBeUndefined();
        await release('inject-refusal');
      } else {
        expect(before.status).toBe('send_prepared');
        expect(before.sendGate).toBe(mode === 'prepared' ? 'prepared' : 'started');
        expect(before.accepted).toBeUndefined();
      }
      await hold('hold-wait-tokB');
      const requests = mode === 'prepared' ? 1 : 2;
      const waitsBefore = service.events('cli-wait').length;
      const h = await open();
      // In receipt mode the stopped run must recover the receipt from its
      // own lease. In prepared mode no CLI send was started for A.
      await h.inject(command);
      await release('hold-wait-tokA');
      await vi.waitFor(async () => expect((await row('om_b'))?.status).toBe('send_accepted'), poll);
      if (mode === 'terminal' || mode === 'terminal-proof') {
        const after = service.events('cli-wait').slice(waitsBefore);
        const requestB = (await row('om_b'))?.accepted?.requestId;
        expect(after.every(e => e.requestId === requestB)).toBe(true);
        if (mode === 'terminal-proof') {
          const nextLease = await readlink(leaseLink());
          const stopped = (await row('om_a'))!.stoppedTerminal!;
          expect(await releaseStoppedOrcaHome(before.accepted!, stopped)).toBe('absent');
          expect(await readlink(leaseLink())).toBe(nextLease);
        }
      }
      const sendA = sentRequests().find(call => call.prompt?.includes('tokA'));
      expect(Boolean(sendA)).toBe(mode !== 'prepared');
      await h.inject(command);
      await release('hold-wait-tokB');
      await vi.waitFor(() => expect(replyText('om_b')).toEqual(['ACK-B']), poll);
      expect(service.events('reply').map(e => e.id).sort()).toEqual(['om_b', 'om_stop_crashed']);
      expect(sentRequests()).toHaveLength(requests);
      expect((await row('om_a'))?.terminalFailure?.reasonCode).toBe('stopped');
    }, 16000);
});
function until(op: string, id?: string, timeout = poll.timeout) {
  return vi.waitFor(() => expect(count(op, id), op + ' ' + (id ?? '')).toBeGreaterThan(0), { ...poll, timeout });
}
function noDelete(id: string) { expect(service.events('delete', id), 'premature DELETE').toEqual([]); }
function sent(id: string, token = 'A', topic = false) {
  return vi.waitFor(async () => {
    expect((await row(id))?.sentReply?.feishuMessageId, 'durable body confirmation').toBe('om_out_' + id);
    expect(service.events('reply', id).map(e => e.request)).toEqual([{
      path: { message_id: id }, data: { uuid: expect.stringMatching(/^[\da-f-]{36}$/i), msg_type: 'post',
        ...(topic ? { reply_in_thread: true } : {}),
        content: expect.any(String) },
    }]);
    const body = JSON.parse(service.events('reply', id)[0]!.request!.data.content);
    expect(body).toEqual({ zh_cn: { title: '', content: [[{ tag: 'md', text: 'ACK-' + token }]] } });
  }, poll);
}
function own(id: string) {
  return service.visible(id).filter(r => r.operator.operator_type === 'app' && r.operator.operator_id === appId &&
    r.reaction_type.emoji_type === 'Typing');
}
function visible(id: string) {
  return vi.waitFor(() => expect(own(id), 'visible own Typing on ' + id).toHaveLength(1), poll);
}
async function cleaned(id: string, { reply = true, receipt = true, retry = false } = {}) {
  await until('removed', id, 10000);
  const applied = service.events('applied', id);
  expect(applied).toHaveLength(1);
  const rid = applied[0]!.rid;
  const deletes = service.events('delete', id);
  if (!retry) expect(deletes).toHaveLength(1);
  for (const deletion of deletes) expect(deletion.rid).toBe(rid);
  if (receipt) expect(service.events('add-receipt', id).map(e => e.rid)).toEqual([rid]);
  expect(service.events('removed', id).map(e => e.rid)).toEqual([rid]);
  if (reply) {
    const sequence = service.events(undefined, id).map(e => e.op);
    expect(sequence.indexOf('reply-receipt')).toBeGreaterThanOrEqual(0);
    expect(sequence.indexOf('delete')).toBeGreaterThan(sequence.indexOf('reply-receipt'));
  }
  expect(own(id)).toEqual([]);
}
function checkBodies(...ids: string[]) {
  expect(service.events('reply').map(e => e.id).sort(), 'all reply paths and count').toEqual(ids.sort());
}
function checkSends(...tokens: string[]) {
  const sends = service.events('cli-send');
  expect(sends).toHaveLength(tokens.length);
  for (const token of new Set(tokens)) {
    expect(sends.filter(s => s.prompt?.includes(token))).toHaveLength(tokens.filter(t => t === token).length);
  }
}

describe('Gate 6B source-message Typing', { timeout: 40000 }, () => {
  it.each([
    ['01 allowed DM', {}], ['02 listed group @', { sender: other, group: listed, mention: 'direct' }],
    ['03 nested topic @', { sender: other, group: listed, mention: 'direct', topic: true }],
  ] as const)('%s appears before acceptance and survives pending reply receipt', async (_name, options) => {
    const h = await open(), id = 'om_trigger';
    expectAdds(id);
    const foreign = service.seed(id);
    service.replyGate = barrier();
    await hold('hold-send');
    await h.inject(message(id, options));
    await until('cli-send');
    expect((await row(id))?.accepted).toBeUndefined();
    // The upstream CLI cannot accept until this test releases hold-send.
    await visible(id);
    noDelete(id);
    await release('hold-send');
    await until('reply', id);
    expect(count('reply-receipt', id)).toBe(0);
    expect(own(id)).toHaveLength(1);
    noDelete(id);
    service.replyGate.release();
    await sent(id, 'A', 'topic' in options);
    await cleaned(id);
    expect(service.visible(id)).toEqual(foreign);
    checkBodies(id); checkSends('tokA');
  });

  it('04 queued B is visible during A timed_out and both scopes keep their source/body', async () => {
    scenario('timeout_until_resume');
    const h = await open(1800), a = 'om_queue_a', b = 'om_queue_b';
    expectAdds(a, b);
    await h.inject(message(a));
    await vi.waitFor(() => expect(calls().some(c => c.verb === 'wait' && c.timedOut)).toBe(true), poll);
    // Capture the next wait process, after an actual timed_out response.
    await hold('hold-wait');
    await h.inject(message(b, { group: listed, topic: true, mention: 'direct', text: 'tokB' }));
    expect((await row(b))?.source.messageId).toBe(b);
    await Promise.all([visible(a), visible(b)]);
    noDelete(a); noDelete(b); checkSends('tokA'); checkBodies();
    await hold('resume');
    await release('hold-wait');
    await sent(a); await cleaned(a);
    await sent(b, 'B', true); await cleaned(b);
    const log = service.events();
    expect(log.findIndex(e => e.op === 'cli-send' && e.prompt?.includes('tokB'))).toBeGreaterThan(
      log.findIndex(e => e.op === 'removed' && e.id === a));
    checkSends('tokA', 'tokB'); checkBodies(a, b);
  });

  it.each([
    ['05 outsider DM', { sender: other }],
    ['06 owner in unlisted group', { sender: owner, group: unlisted, mention: 'direct' }],
    ['07 admin in unlisted group', { sender: admin, group: unlisted, mention: 'direct' }],
    ['08 ordinary sender in unlisted group', { sender: other, group: unlisted, mention: 'direct' }],
    ['09 no @', { group: listed }], ['10 literal @', { group: listed, mention: 'literal' }],
    ['11 @all', { group: listed, mention: 'all' }], ['12 @other bot', { group: listed, mention: 'other' }],
    ['13 bot sender', { group: listed, sender: 'ou_foreign_bot', senderType: 'bot', mention: 'direct' }],
    ['14 app sender', { group: listed, sender: 'cli_foreign', senderType: 'app', mention: 'direct' }],
  ] as const)('%s produces zero reaction, Orca and reply calls', async (_name, options) => {
    const h = await open(), id = 'om_denied';
    await h.inject(message(id, options));
    if ('mention' in options && options.mention === 'all') {
      expect(service.events('reject', id)).toMatchObject([{ reason: 'mention_all_blocked' }]);
    }
    expect(await row(id)).toBeUndefined();
    await stop(); // intake and dispatcher are drained, no timing grace or fixed sleep
    expect(service.events().filter(e => e.op !== 'intake' && e.op !== 'reject')).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('15 refused pre-admission send retains Typing through retry; one successful reply cleans it', async () => {
    scenario('send_refused');
    const h = await open(), id = 'om_retry';
    expectAdds(id);
    await h.inject(message(id));
    await vi.waitFor(async () => expect((await row(id))?.lastOutcome?.kind).toBe('proven_not_sent'), poll);
    await hold('hold-send');
    await visible(id);
    noDelete(id); checkBodies();
    scenario('normal');
    await release('hold-send');
    await sent(id); await cleaned(id);
    expect(calls().filter(c => c.verb === 'send').length).toBeGreaterThanOrEqual(2);
    checkBodies(id);
  });

  it.each(['16 unconfirmed send result', '17 send timeout', '18 accepted turn refused'] as const)(
    '%s cleans only own Typing without replying', async name => {
      if (name.startsWith('16')) scenario('send_unknown');
      if (name.startsWith('17')) await hold('hold-send');
      if (name.startsWith('18')) await hold('refuse-wait');
      const h = await open(name.startsWith('17') ? 1500 : 12000), id = 'om_terminal';
      expectAdds(id);
      const foreign = service.seed(id);
      await h.inject(message(id));
      await vi.waitFor(async () => expect((await row(id))?.status)
        .toBe(name.startsWith('18') ? 'failed_terminal' : 'uncertain'), poll);
      if (name.startsWith('18')) expect((await row(id))?.bodylessTerminal).toMatchObject({
        status: 'refused', reason: 'rejected_before_turn',
      });
      await cleaned(id, { reply: false });
      await h.inject(message(id));
      await stop();
      expect(service.visible(id)).toEqual(foreign);
      checkSends('tokA'); checkBodies();
    });

  it('19 revoke an accepted DM; old Typing is cleaned and fresh denied DM stays silent', async () => {
    await hold('hold-wait');
    const h = await open(), id = 'om_revoke', denied = 'om_revoked_new';
    expectAdds(id);
    const foreign = service.seed(id);
    await h.inject(message(id));
    await until('cli-wait'); await visible(id);
    h.cfg.access.allowedUsers = [];
    await h.inject(message(denied, { text: 'tokB' }));
    expect(await row(denied)).toBeUndefined();
    await release('hold-wait');
    await cleaned(id, { reply: false });
    await stop();
    await open(12000, []); await stop();
    expect(service.visible(id)).toEqual(foreign);
    checkSends('tokA'); checkBodies();
  });

  it('20 redelivery and restart resume one accepted request and clean its original ID once', async () => {
    await hold('hold-wait');
    const h = await open(), id = 'om_restart', raw = message(id);
    expectAdds(id);
    const foreign = service.seed(id);
    await h.inject(raw);
    await until('cli-wait');
    await h.inject(raw);
    await visible(id); noDelete(id);
    await stop();
    expect(own(id)).toHaveLength(1);
    const next = await open();
    await next.inject(raw);
    await release('hold-wait');
    await sent(id); await cleaned(id);
    await next.inject(raw); await stop();
    expect(service.visible(id)).toEqual(foreign);
    checkSends('tokA'); checkBodies(id);
  });

  it('21 simultaneous deliveries to DM and topic keep distinct IDs and answer texts', async () => {
    const h = await open(), a = 'om_concurrent_a', b = 'om_concurrent_b';
    expectAdds(a, b);
    await hold('hold-send');
    await Promise.all([h.inject(message(a)), h.inject(message(b, { group: listed, mention: 'direct', topic: true, text: 'tokB' }))]);
    await Promise.all([visible(a), visible(b)]);
    expect(own(a)[0]!.reaction_id).not.toBe(own(b)[0]!.reaction_id);
    await release('hold-send');
    await sent(a); await sent(b, 'B', true);
    await Promise.all([cleaned(a), cleaned(b)]);
    checkSends('tokA', 'tokB'); checkBodies(a, b);
  });

  it.each(['hold-effect', 'hold-receipt'] as const)('22 delayed add (%s) never blocks or repeats the body', async mode => {
    const h = await open(), id = 'om_late_add', raw = message(id);
    expectAdds(id);
    service.addMode = mode;
    service.listMode = 'denied'; // only the late create receipt can establish the ID
    const foreign = service.seed(id);
    const intake = h.inject(raw);
    await sent(id);
    await until('add', id);
    expect(count('add-receipt', id)).toBe(0);
    if (mode === 'hold-effect') expect(own(id)).toEqual([]);
    service.addGate.release();
    await intake;
    await cleaned(id);
    await h.inject(raw); await stop();
    expect(service.visible(id)).toEqual(foreign);
    checkSends('tokA'); checkBodies(id);
  });

  it.each(['reject', 'bad-envelope'] as const)('23 failed create (%s) preserves body; unconfirmed ID is never deleted', async mode => {
    const h = await open(), id = 'om_failed_add', raw = message(id);
    expectAdds(id);
    service.addMode = mode;
    const foreign = service.seed(id);
    await h.inject(raw); await sent(id);
    await until('add', id); await h.inject(raw); await stop();
    const next = await open(); await next.inject(raw); await stop();
    expect(service.visible(id)).toEqual(foreign);
    noDelete(id); checkSends('tokA'); checkBodies(id);
  });

  it.each(['denied', 'page-error', 'malformed', 'ambiguous'] as const)(
    '24 unknown create and %s list evidence stay unresolved until a fresh bridge can prove ownership', async mode => {
      const id = 'om_unknown_add', raw = message(id);
      expectAdds(id);
      service.addMode = 'lose-receipt';
      service.listMode = mode;
      const foreign = service.seed(id);
      const h = await open();
      await h.inject(raw); await sent(id);
      await until('applied', id);
      await vi.waitFor(() => {
        const rejected = mode === 'ambiguous' ? service.events('list', id).some(e => e.resultIds?.includes('second-apparent-owner'))
          : count(mode === 'malformed' ? 'list-malformed' : 'list-error', id) > 0;
        expect(rejected, 'exercised unsuccessful/incomplete ownership lookup').toBe(true);
      }, { ...poll, timeout: 10000 });
      await h.inject(raw); await stop();
      expect(own(id)).toHaveLength(1); noDelete(id);
      service.listMode = 'ok';
      service.log({ op: 'restart' });
      await open(); // no redelivery/synthetic wake for terminal-body reconciliation
      await cleaned(id, { receipt: false });
      const seq = service.events();
      const pages = seq.slice(seq.findIndex(e => e.op === 'restart') + 1, seq.findIndex(e => e.op === 'delete')).filter(e => e.op === 'list');
      expect(pages.length).toBeGreaterThanOrEqual(2);
      expect(pages[0]).toMatchObject({ id, page: '', resultIds: foreign.slice(0, 2).map(r => r.reaction_id) });
      const ownRid = service.events('applied', id)[0]!.rid!;
      expect(pages.some(p => p.page === pages[0]!.next && p.resultIds?.includes(ownRid) && p.next === '')).toBe(true);
      await stop();
      expect(service.visible(id)).toEqual(foreign);
      checkSends('tokA'); checkBodies(id);
    });

  it('25 complete empty list cannot retire unknown create that applies after restart', async () => {
    const id = 'om_late_server', h = await open();
    expectAdds(id);
    service.addMode = 'late-after-loss';
    await h.inject(message(id)); await sent(id);
    await until('list', id, 10000);
    expect(service.events('list', id)).toContainEqual(expect.objectContaining({ page: '', next: '', resultIds: [] }));
    noDelete(id); await stop();
    service.addGate.release(); await until('applied', id);
    await open();
    await cleaned(id, { receipt: false });
    await stop();
    checkSends('tokA'); checkBodies(id);
  });

  it.each(['lose-receipt', 'throw-before-apply', 'bad-envelope'] as const)(
    '26 unknown delete (%s) is checked against remote state; the reply survives restart', async mode => {
      const h = await open(), id = 'om_delete', raw = message(id);
      expectAdds(id);
      service.deleteMode = mode;
      service.listMode = 'denied';
      const foreign = service.seed(id);
      await h.inject(raw); await sent(id);
      await until('delete', id);
      await stop();
      expect(own(id)).toHaveLength(mode === 'lose-receipt' ? 0 : 1);
      expect(count('delete-receipt', id)).toBe(0);
      service.listMode = 'ok';
      service.deleteMode = 'ok';
      const next = await open();
      if (mode === 'lose-receipt') {
        await vi.waitFor(() => expect(service.events('list', id).some(e => e.next === '')).toBe(true), { ...poll, timeout: 10000 });
        expect(service.events('delete', id)).toHaveLength(1);
      }
      await cleaned(id, { retry: true });
      await next.inject(raw); await stop();
      expect(service.visible(id)).toEqual(foreign);
      checkSends('tokA'); checkBodies(id);
    });

  it('27 failed admission causes zero reactions, Orca calls or replies', async () => {
    const h = await open(), id = 'om_storage_failure';
    const parent = dirname(ledger.filePath);
    // An ordinary file in place of the temp inbox directory forces ENOTDIR.
    await mkdir(dirname(parent), { recursive: true });
    await writeFile(parent, 'synthetic storage failure');
    try {
      await expect(h.inject(message(id))).rejects.toThrow();
    } finally {
      await rm(parent);
    }
    await stop();
    expect(await row(id)).toBeUndefined();
    expect(service.events().map(e => e.op)).toEqual(['intake']);
    expect(calls()).toEqual([]);
  });

  it('28 success envelope without create ID needs independent ownership evidence', async () => {
    const h = await open(), id = 'om_missing_id';
    expectAdds(id);
    const foreign = service.seed(id);
    service.addMode = 'missing-id';
    service.listMode = 'denied';
    await h.inject(message(id)); await sent(id);
    await visible(id);
    await until('list-error', id, 10000); await stop();
    noDelete(id);
    service.listMode = 'ok';
    await open();
    await cleaned(id, { receipt: false }); await stop();
    expect(service.visible(id)).toEqual(foreign);
    checkSends('tokA'); checkBodies(id);
  });

  it('29 delayed delete receipt cannot block a committed reply or replay it on redelivery', async () => {
    const h = await open(), id = 'om_delayed_delete', raw = message(id);
    expectAdds(id);
    const foreign = service.seed(id);
    service.deleteMode = 'hold-receipt';
    await h.inject(raw); await sent(id); await until('removed', id);
    await h.inject(raw);
    expect(count('delete-receipt', id)).toBe(0);
    checkBodies(id);
    service.deleteGate.release(); await until('delete-receipt', id);
    await cleaned(id); await stop();
    expect(service.visible(id)).toEqual(foreign);
    checkSends('tokA'); checkBodies(id);
  });

  it('30 revoke a queued group while another scope holds Home; restart only delivers the allowed DM', async () => {
    const a = 'om_allowed_dm', b = 'om_revoked_queue', denied = 'om_group_after_revoke';
    expectAdds(a, b);
    const foreign = service.seed(b);
    await hold('hold-wait');
    const h = await open();
    await h.inject(message(a)); await until('cli-wait');
    const group = { group: listed, mention: 'direct', text: 'tokB' } as const;
    await h.inject(message(b, group));
    await visible(b); checkSends('tokA');
    h.cfg.orca!.mentionGroups = [];
    await h.inject(message(denied, group));
    expect(await row(denied)).toBeUndefined();
    await release('hold-wait'); await sent(a); await cleaned(a);
    await stop();
    await open(12000, [allowed], []);
    await cleaned(b, { reply: false }); await stop();
    expect(service.visible(b)).toEqual(foreign);
    checkSends('tokA'); checkBodies(a);
  });
});
