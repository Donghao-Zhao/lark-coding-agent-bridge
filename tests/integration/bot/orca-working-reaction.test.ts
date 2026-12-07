import type { LarkChannelOptions } from '@larksuite/channel';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startChannel, type BridgeChannel } from '../../../src/bot/channel';
import { createOrcaMessageLedger, orcaLedgerKey } from '../../../src/bot/orca-ledger';
import type { Controls } from '../../../src/commands';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { admin, allowed, appId, barrier, FeishuService, listed, message, offlineChannel, other, owner,
  readLines, unlisted } from '../../fixtures/cp4-working-reaction-channel';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { createTmpProfile } from '../../helpers/tmp-profile';

const { createLarkChannel } = vi.hoisted(() => ({ createLarkChannel: vi.fn() }));
vi.mock('@larksuite/channel', async original => ({
  ...await original<typeof import('@larksuite/channel')>(), createLarkChannel,
}));

const checkout = process.cwd();
const cliWrapper = fileURLToPath(new URL('../../fixtures/cp4-working-reaction-cli.cjs', import.meta.url));
const session = 'orca_session_id:gate6b_synthetic';
const poll = { timeout: 4500, interval: 20 };
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
let bridge: BridgeChannel | undefined;
let ledger: ReturnType<typeof createOrcaMessageLedger>;
let service: FeishuService;
let expectedAdds: string[];

function marker(name: string) { return join(tmp.profile, name); }
function hold(name: string) { return writeFile(marker(name), ''); }
function release(name: string) { return rm(marker(name), { force: true }); }
function calls() {
  return readLines<{ verb: string; timedOut?: boolean; invalid?: boolean; prompt?: string; session?: string }>(marker('calls.jsonl'));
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
    await Promise.all([release('hold-send'), release('hold-wait'), hold('resume')]);
    await stop();
    const events = service.events();
    console.info('GATE6B ' + JSON.stringify({ test: context.task.name, events,
      cli: calls().map(({ verb, timedOut, invalid }) => ({ verb, timedOut, invalid })) }));
    // Whole-channel assertions catch extra writes to a root, another scope,
    // foreign reactions, a fallback API, or a duplicate after the main check.
    expect.soft(events.filter(e => e.op === 'add').map(e => e.id).sort(), 'source Typing POSTs').toEqual(expectedAdds.sort());
    for (const entry of events.filter(e => e.op === 'add')) {
      expect.soft(entry.emoji).toBe('Typing');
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

async function open(timeoutMs = 12000, allowedUsers = [allowed], mentionGroups = [listed]) {
  const cfg = createDefaultProfileConfig({
    agentKind: 'orca', mode: 'personal', orca: { session, timeoutMs, mentionGroups },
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
  bridge = await startChannel({ cfg, controls, appPaths: paths, agent: createRuntimeAgent(cfg, paths),
    sessions: new SessionStore(paths.sessionsFile), workspaces: new WorkspaceStore(paths.workspacesFile) });
  expect(controls.ownerRefreshState).toBe('ok');
  return { inject: transport.inject, cfg };
}

function expectAdds(...ids: string[]) { expectedAdds.push(...ids); }
function count(op: string, id?: string) { return service.events(op, id).length; }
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
      await vi.waitFor(async () => expect((await row(id))?.status).toBe(name.startsWith('18') ? 'failed_terminal' : 'uncertain'), poll);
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
