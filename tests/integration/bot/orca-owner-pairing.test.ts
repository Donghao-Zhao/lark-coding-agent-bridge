import type { LarkChannelOptions } from '@larksuite/channel';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProfileCreate } from '../../../src/cli/commands/profile';
import { confirmOrcaOwnerPairing } from '../../../src/config/orca-owner-binding';
import { withConfigFileLock } from '../../../src/config/profile-store';
import type { RootConfig } from '../../../src/config/profile-schema';
import { configureLogger } from '../../../src/core/logger';
import * as atomic from '../../../src/platform/atomic-write';
import * as profileRuntime from '../../../src/runtime/profile-runtime';
import { Supervisor } from '../../../src/runtime/supervisor';
import { admin, allowed, appId, barrier, botId, FeishuService, listed, message, offlineChannel, other, owner,
  readLines, type Reply } from '../../fixtures/cp4-working-reaction-channel';
import { writeCp4OrcaAgent } from '../../helpers/cp4-orca-cli';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile';

const sdkFactory = vi.hoisted(() => vi.fn());
vi.mock('@larksuite/channel', async original => ({
  ...await original<typeof import('@larksuite/channel')>(), createLarkChannel: sdkFactory,
}));
vi.mock('../../../src/utils/feishu-auth', () => ({
  validateAppCredentials: async () => ({ ok: true, botName: 'Synthetic App' }),
}));

const name = 'owner-pairing';
const session = 'orca_session_id:synthetic-owner-home';
const checkout = process.cwd();
const cliWrapper = fileURLToPath(new URL('../../fixtures/cp4-working-reaction-cli.cjs', import.meta.url));
const pairCommand = '/pair-owner';
const replyPoll = { timeout: 5000, interval: 25 };
const secrets: string[] = [];
const terminal = { buffer: '', nextAnswer: '' };
let cli: Command;
let tmp: TmpProfile;
let config: string;
let root: string;
let supervisor: Supervisor;
let transport: ReturnType<typeof offlineChannel>;
let feishu: FeishuService;

async function readConfig(): Promise<RootConfig> {
  return JSON.parse(await readFile(config, 'utf8'));
}

async function edit(change: (draft: RootConfig) => void) {
  await withConfigFileLock(config, async () => {
    const draft = await readConfig();
    change(draft);
    await atomic.writeFileAtomic(config, JSON.stringify(draft));
  });
}

const calls = () => readLines<{ verb: string; prompt: string; session: string }>(join(tmp.profile, 'calls.jsonl'));
const saved = async () => (await readConfig()).profiles[name]!;
const phase = async () => (await saved()).orca?.ownerBinding?.phase;
const command = (subcommand: string, scope = [name, '--app-id', appId, '--orca-session', session]) =>
  cli.parseAsync(['profile', subcommand, ...scope], { from: 'user' });

function fakeTty() {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120 });
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin);
  vi.spyOn(process, 'stderr', 'get').mockReturnValue(output as unknown as typeof process.stderr);
  output.on('data', chunk => {
    terminal.buffer += chunk.toString();
    if (terminal.nextAnswer && terminal.buffer.includes('type yes to approve')) {
      const response = terminal.nextAnswer;
      terminal.nextAnswer = '';
      queueMicrotask(() => input.write(response + '\n'));
    }
  });
}

async function begin() {
  terminal.buffer = '';
  await command('pair-owner');
  const code = terminal.buffer.match(/LCOP-[a-f0-9]{32}/u)?.[0];
  terminal.buffer = '';
  if (!code) throw new Error('The local TTY did not show a code.');
  secrets.push(code);
  return code;
}

function claimEvent(id: string, code: string, options: Omit<NonNullable<Parameters<typeof message>[1]>, 'text'> = {}) {
  return message(id, { ...options, text: `${pairCommand} ${code}` });
}

const verifyClaim = (id: string, code: string, sender = allowed) => transport.invokeRaw(claimEvent(id, code, { sender }));
const sendOrdinary = (id: string, opts?: Parameters<typeof message>[1]) => transport.inject(message(id, opts));
async function approve(answer = 'yes') {
  terminal.buffer = '';
  terminal.nextAnswer = answer;
  try { return await command('pair-owner-confirm'); }
  finally { terminal.nextAnswer = ''; }
}

async function assertQuarantine() {
  expect(calls(), 'Home commands').toEqual([]);
  expect(feishu.events('reply'), 'Feishu replies').toEqual([]);
  expect(feishu.events('add'), 'Typing reactions').toEqual([]);
  expect((await saved()).access.allowedUsers, 'persisted DM grant').toEqual([]);
}

async function containsCode(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && await containsCode(path)) return true;
    if (entry.isFile()) {
      const bytes = await readFile(path);
      if (secrets.some(code => bytes.includes(code))) return true;
    }
  }
  return false;
}

beforeEach(async () => {
  tmp = await createTmpProfile('orca-owner-pairing-');
  for (const key of ['HOME', 'USERPROFILE']) vi.stubEnv(key, tmp.root);
  root = join(tmp.root, 'bridge');
  config = join(root, 'config.json');
  vi.stubEnv('LARK_CHANNEL_HOME', root);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  vi.stubEnv('CP4_FAKE_ORCA_DIR', tmp.profile);
  await writeCp4OrcaAgent(tmp.root);
  await rename(join(tmp.root, 'agent'), join(tmp.root, 'cp4-agent.cjs'));
  await writeFile(join(tmp.root, 'agent'), await readFile(cliWrapper));
  await writeFile(join(tmp.profile, 'scenario.json'), JSON.stringify({ session, scenario: 'normal' }));
  await writeFile(join(tmp.profile, 'receipts.json'), '{}');
  await writeFile(join(tmp.profile, 'history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }]));
  configureLogger({ logsDir: join(tmp.root, 'logs') });
  feishu = new FeishuService(tmp.profile, async () => true);
  sdkFactory.mockImplementation((opts: LarkChannelOptions) => {
    transport = offlineChannel(opts, feishu, true);
    return transport.pairingChannel;
  });
  if (!cli) {
    const parse = vi.spyOn(Command.prototype, 'parseAsync').mockImplementationOnce(async function (this: Command) {
      cli = this.exitOverride();
      return this;
    });
    await import('../../../src/cli/index');
    parse.mockRestore();
  }
  await runProfileCreate(name, { rootDir: root, agent: 'orca', orcaSession: session, pairOwner: true,
    appId, appSecret: 'synthetic-fixture', workspace: tmp.workspace });
  // The test runner's argv[1] is vitest's worker entry. Use the supported
  // env provider for this synthetic service instead of executing that wrapper.
  vi.stubEnv('GATE6E_TEST_APP_SECRET', 'synthetic-fixture');
  await edit(draft => { draft.profiles[name]!.accounts.app.secret = '${GATE6E_TEST_APP_SECRET}'; });
  process.chdir(tmp.root);
  fakeTty();
  supervisor = new Supervisor({ rootDir: root, configPath: config, runPreflight: false });
  await supervisor.startProfile(name);
});

afterEach(async () => {
  try {
    await supervisor?.stopProfile(name);
    configureLogger({ logsDir: undefined });
    expect(await containsCode(tmp.root), 'raw code leaked into scratch files').toBe(false);
    expect(secrets.some(code => terminal.buffer.includes(code)), 'raw code leaked into subsequent CLI output').toBe(false);
    expect(feishu.events().filter(e => e.op.startsWith('fallback-') || e.op === 'unexpected-http')).toEqual([]);
  } finally {
    terminal.buffer = terminal.nextAnswer = '';
    secrets.length = 0;
    process.chdir(checkout);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    sdkFactory.mockReset();
    await tmp.cleanup();
  }
});

describe('local Orca owner binding', () => {
  it('quarantines the claim before normalization and grants only the confirmed raw human after restart', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect((await saved()).orca).toMatchObject({ dmOnly: true, ownerBinding: { phase: 'ready' } });
    for (const sender of [allowed, owner, admin, other]) await sendOrdinary('om_before_' + sender, { sender });
    await assertQuarantine();
    const code = await begin();
    const wrong = claimEvent('om_wrong', code.replace(/.$/u, code.endsWith('0') ? '1' : '0'));
    const wrongAppHeader = Object.assign(claimEvent('om_wrong_app', code), { app_id: appId });
    const noOpenId = claimEvent('om_fallback', code);
    noOpenId.sender.sender_id = { user_id: allowed, union_id: allowed };
    const unionOnly = claimEvent('om_union_only', code);
    unionOnly.sender.sender_id = { union_id: allowed };
    const invalidOpenId = claimEvent('om_invalid_open', code, { sender: 'invalid' });
    await Promise.all([
      transport.invokeRaw(wrong),
      transport.invokeRaw(wrongAppHeader, 'cli_foreign'),
      transport.invokeRaw(claimEvent('om_unverified', code), appId, true),
      transport.invokeRaw(claimEvent('om_group', code, { group: listed })),
      transport.invokeRaw(claimEvent('om_robot', code, { senderType: 'bot' })),
      transport.invokeRaw(claimEvent('om_self', code, { sender: botId })),
      transport.invokeRaw(noOpenId),
      transport.invokeRaw(unionOnly),
      transport.invokeRaw(invalidOpenId),
    ]);
    expect(await phase()).toBe('pending');
    await assertQuarantine();
    expect(feishu.events('intake').map(e => e.id)).toEqual([allowed, owner, admin, other].map(id => 'om_before_' + id));

    const original = claimEvent('om_actual_claim', code);
    await transport.invokeRaw(original);
    await transport.invokeRaw(original);
    await verifyClaim('om_later_claim', code, other);
    await command('pair-owner-status');
    expect(log.mock.calls.some(args => String(args[0]).includes('Candidate: ' + allowed))).toBe(true);
    expect(log.mock.calls.some(args => args.some(value => typeof value === 'string' && value.includes(code)))).toBe(false);
    await sendOrdinary('om_before_confirm');
    await approve('no');
    await assertQuarantine();

    // Recover and approve after the profile has been stopped and loaded again.
    await supervisor.stopProfile(name);
    await supervisor.startProfile(name);
    await sendOrdinary('om_still_pending');
    await assertQuarantine();
    await approve();
    expect((await saved()).access.allowedUsers).toEqual([allowed]);
    expect((await saved()).orca?.ownerBinding).toMatchObject({ phase: 'bound', openId: allowed });
    expect(/verifier|candidate/u.test(JSON.stringify((await saved()).orca?.ownerBinding))).toBe(false);
    await sendOrdinary('om_saved_but_not_loaded');
    expect(calls()).toEqual([]);
    await supervisor.stopProfile(name);
    await supervisor.startProfile(name);

    await transport.invokeRaw(original);
    await transport.invokeRaw(message('om_embedded', { text: 'pasted ' + code }));
    await transport.invokeRaw(Object.assign(message('om_foreign_app_user'), { app_id: appId }), 'cli_foreign');
    await sendOrdinary('om_wrong_user', { sender: other });
    await sendOrdinary('om_owner_without_grant', { sender: owner });
    await sendOrdinary('om_admin_without_grant', { sender: admin });
    await sendOrdinary('om_same_id_nonhuman', { sender: allowed, senderType: 'bot' });
    const fallback = message('om_no_provenance');
    fallback.sender.sender_id = { union_id: allowed };
    await transport.inject(fallback);
    await sendOrdinary('om_but_group', { group: listed });
    expect(calls()).toEqual([]);
    expect(feishu.events('reply')).toEqual([]);
    await sendOrdinary('om_authorized_source');
    await vi.waitFor(() => expect(feishu.events('reply-receipt').map(r => r.id)).toEqual(['om_authorized_source']), replyPoll);
    expect(calls().filter(call => call.verb === 'send').map(call => call.session)).toEqual([session]);
    expect(feishu.events('add').map(e => e.id)).toEqual(['om_authorized_source']);
    await expect(command('pair-owner')).rejects.toThrow('already has');
    await expect(command('pair-owner-cancel')).rejects.toThrow('already has');
    await expect(command('pair-owner-confirm')).rejects.toThrow('bound');

    // Stale in-process authorization fails closed after a persisted Home change.
    await edit(draft => { draft.profiles[name]!.orca!.session = 'orca_session_id:replacement-home'; });
    await sendOrdinary('om_stale_connection');
    expect(calls().filter(call => call.verb === 'send')).toHaveLength(1);
    expect(feishu.events('reply').map(e => e.id)).toEqual(['om_authorized_source']);
  }, 16000);

  it('delivers a live card plus a formal reply after pairing without admitting another sender', async () => {
    const mounts: Reply[] = [];
    const create = vi.fn(async () => ({ code: 0, data: { card_id: 'card_paired' } }));
    const update = vi.fn(async () => ({ code: 0 }));
    await verifyClaim('om_split_pair', await begin());
    expect(await phase()).toBe('claimed');
    await approve();
    expect(await phase()).toBe('bound');
    await supervisor.stopProfile(name);
    await edit(draft => {
      const orca = draft.profiles[name]!.orca!;
      orca.dmLiveCard = true;
      orca.dmSplitAnswer = true;
    });
    sdkFactory.mockImplementationOnce((opts: LarkChannelOptions) => {
      transport = offlineChannel(opts, feishu, true);
      const client = transport.channel.rawClient;
      Object.assign(client, { cardkit: { v1: { card: { create, update } } } });
      client.im.v1.message.reply = async req => {
        if (req.data.msg_type !== 'interactive') return feishu.reply(req);
        mounts.push(req);
        return { code: 0, data: { message_id: 'om_exec_paired' } };
      };
      return transport.pairingChannel;
    });
    await supervisor.startProfile(name);
    await sendOrdinary('om_split_refused', { sender: other });
    expect(calls()).toEqual([]);
    expect(create).not.toHaveBeenCalled();
    await sendOrdinary('om_split_allowed');
    await vi.waitFor(() => expect(feishu.events('reply-receipt').map(e => e.id)).toEqual(['om_split_allowed']), replyPoll);
    expect(mounts.map(req => req.path.message_id)).toEqual(['om_split_allowed']);
    expect(feishu.events('reply').map(e => e.request?.data.msg_type)).toEqual(['post']);
    expect(calls().filter(call => call.verb === 'send').map(call => call.session)).toEqual([session]);
  }, 16000);

  it('expires and cancels attempts, and matches the selected App, profile and Home under lock', async () => {
    const code = await begin();
    await expect(command('pair-owner-status', [name, '--app-id', 'cli_different', '--orca-session', session])).rejects.toThrow('differs');
    await expect(command('pair-owner-status', ['wrong-profile', '--app-id', appId, '--orca-session', session])).rejects.toThrow('not found');
    await expect(command('pair-owner-status', [name, '--app-id', appId, '--orca-session', 'orca_session_id:different-home'])).rejects.toThrow('differs');
    const attempt = (await saved()).orca?.ownerBinding;
    if (attempt?.phase !== 'pending') throw new Error('Expected a pending pairing attempt.');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(attempt.expiresAt);
    try {
      await verifyClaim('om_expired', code);
      await expect(approve()).rejects.toThrow('expired');
    } finally {
      clock.mockRestore();
    }
    await command('pair-owner-cancel');
    await verifyClaim('om_cancelled', code);
    expect(await phase()).toBe('cancelled');
    const nextCode = await begin();
    await verifyClaim('om_replayed', code);
    expect(await phase()).toBe('pending');
    await edit(draft => { draft.profiles[name]!.accounts.app.id = 'cli_replacement'; });
    await verifyClaim('om_wrong_saved_app', nextCode);
    expect(await phase()).toBe('pending');
    await edit(draft => {
      const target = draft.profiles[name]!;
      target.accounts.app.id = appId;
      target.orca!.session = 'orca_session_id:another-home';
    });
    await verifyClaim('om_wrong_saved_home', nextCode);
    await edit(draft => { draft.profiles[name]!.orca!.session = session; });
    await command('pair-owner-cancel');
    const recoveredCode = await begin();
    await verifyClaim('om_old_code_after_recovery', nextCode);
    const candidate = claimEvent('om_valid_after_recovery', recoveredCode);
    await edit(draft => {
      draft.profiles.sibling = structuredClone(draft.profiles[name]!);
      draft.profiles.sibling.orca!.session = 'orca_session_id:sibling-home';
    });
    await transport.invokeRaw(candidate);
    expect(await phase()).toBe('pending');
    await edit(draft => { delete draft.profiles.sibling; });
    await transport.invokeRaw(candidate);
    expect(await phase()).toBe('claimed');
    await assertQuarantine();
  });

  it('serializes competing claims and approvals and preserves concurrent writes and existing grants', async () => {
    const code = await begin();
    const before = barrier();
    const holding = withConfigFileLock(config, async () => {
      const draft = await readConfig();
      draft.profiles[name]!.preferences.messageReply = 'text';
      await before.promise;
      await atomic.writeFileAtomic(config, JSON.stringify(draft));
    });
    const claims = [verifyClaim('om_race_one', code), verifyClaim('om_race_two', code, other)];
    before.release();
    await Promise.all([holding, ...claims]);
    const claimed = (await saved()).orca?.ownerBinding;
    if (claimed?.phase !== 'claimed') throw new Error('Expected a single stored candidate.');
    expect([allowed, other]).toContain(claimed.candidate.openId);
    expect((await saved()).preferences.messageReply).toBe('text');
    await assertQuarantine();

    await edit(draft => { draft.profiles[name]!.access.allowedUsers = [owner]; });
    await expect(approve()).rejects.toThrow('existing access grants');
    expect((await saved()).access.allowedUsers).toEqual([owner]);
    await sendOrdinary('om_manual_access_before_binding', { sender: owner });
    expect(calls()).toEqual([]);
    await edit(draft => { draft.profiles[name]!.access.allowedUsers = []; });

    // Keep the CLI candidate visible while another local operation cancels.
    terminal.buffer = '';
    const approval = command('pair-owner-confirm');
    await vi.waitFor(() => expect(terminal.buffer.includes('type yes to approve')).toBe(true));
    await command('pair-owner-cancel');
    (process.stdin as unknown as PassThrough).write('yes\n');
    await expect(approval).rejects.toThrow('no longer available');
    expect(await phase()).toBe('cancelled');
    await assertQuarantine();

    const retryCode = await begin();
    await verifyClaim('om_confirm_race', retryCode);
    const retry = (await saved()).orca?.ownerBinding;
    if (retry?.phase !== 'claimed') throw new Error('Expected a candidate before the confirmation race.');
    const selected = { configPath: config, profile: name, appId, session };
    const statuses = await Promise.allSettled([
      confirmOrcaOwnerPairing(selected, retry.attempt), confirmOrcaOwnerPairing(selected, retry.attempt),
    ]);
    expect(statuses.filter(status => status.status === 'fulfilled')).toHaveLength(1);
    expect((await saved()).access.allowedUsers).toEqual([allowed]);
    await sendOrdinary('om_confirm_race_before_reload');
    expect(calls()).toEqual([]);
  });

  it('keeps the uncommitted attempt and denies all Home access when atomic rename fails', async () => {
    const code = await begin();
    await verifyClaim('om_claim_before_fault', code);
    const before = await saved();
    const originalWrite = atomic.writeFileAtomic;
    const rename = vi.spyOn(atomic, 'writeFileAtomic').mockImplementation((path, contents, options) =>
      originalWrite(path, contents, { ...options, async rename() { throw new Error('synthetic pre-rename failure'); } }));
    try {
      await expect(approve()).rejects.toThrow('synthetic pre-rename failure');
    } finally {
      rename.mockRestore();
    }
    expect(await saved()).toEqual(before);
    await supervisor.stopProfile(name);
    await supervisor.startProfile(name);
    await sendOrdinary('om_after_write_failure');
    await assertQuarantine();
    await approve();
    expect(await phase()).toBe('bound');
  });

  it('blocks service reload while the new allowlist is renamed but the writer has not committed under the lock', async () => {
    const code = await begin();
    await verifyClaim('om_before_publication', code);
    const renamed = barrier();
    const finish = barrier();
    const originalWrite = atomic.writeFileAtomic;
    const rename = vi.spyOn(atomic, 'writeFileAtomic').mockImplementation((path, contents, options) =>
      originalWrite(path, contents, { ...options, async rename(from, to, fallback) {
        await fallback(from, to);
        renamed.release();
        await finish.promise;
      } }));
    const approval = approve();
    let reload: Promise<void> | undefined;
    try {
      await renamed.promise;
      expect(await phase()).toBe('bound');
      await sendOrdinary('om_during_commit');
      expect(calls()).toEqual([]);
      const appCount = sdkFactory.mock.calls.length;
      const queued = barrier();
      const resolve = profileRuntime.resolveProfileRuntime;
      const starting = vi.spyOn(profileRuntime, 'resolveProfileRuntime').mockImplementationOnce(options => {
        queued.release();
        return resolve(options);
      });
      reload = supervisor.restartProfile(name);
      try {
        await queued.promise;
        expect(sdkFactory.mock.calls).toHaveLength(appCount);
        expect(calls()).toEqual([]);
      } finally { starting.mockRestore(); }
    } finally {
      finish.release();
      rename.mockRestore();
      await Promise.all([approval, reload]);
    }
    await sendOrdinary('om_after_commit_and_reload');
    await vi.waitFor(() => expect(feishu.events('reply-receipt').map(e => e.id)).toEqual(['om_after_commit_and_reload']), replyPoll);
  }, 12000);
});
