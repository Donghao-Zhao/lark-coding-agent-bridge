import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runProfileCreate } from '../../../src/cli/commands/profile';
import * as atomic from '../../../src/platform/atomic-write';
import type { LarkChannel } from '@larksuite/channel';
import { preFlightChecks } from '../../../src/cli/preflight';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { startQrRegistration, finishQrRegistration, qrStatus } from '../../../src/ui/qr-register';
import { onboardCreate } from '../../../src/ui/onboard';
import { Supervisor } from '../../../src/runtime/supervisor';
import { readAndPrune } from '../../../src/runtime/registry';
import { resolveProfileRuntime } from '../../../src/runtime/profile-runtime';
import { createRuntimeAgent } from '../../../src/runtime/agent-runtime';
import { acquireProfileRuntimeLock, checkRuntimeLock } from '../../../src/runtime/locks';
import { normalizeProfileConfig } from '../../../src/config/profile-schema';
import { supportedModels } from '../../../src/agent/models';
import { validateAppCredentials } from '../../../src/utils/feishu-auth';

vi.mock('@larksuite/channel', async importOriginal => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  registerApp: async (options: { onQRCodeReady(info: { url: string; expireIn: number }): void }) => {
    options.onQRCodeReady({ url: 'https://example.invalid/fixture', expireIn: 60 });
    return { client_id: 'cli_fixture_qr', client_secret: 'synthetic' };
  },
}));
vi.mock('../../../src/utils/feishu-auth', () => ({ validateAppCredentials: vi.fn(async () => ({ ok: true })) }));
let dir: string;
let root: string;
const account = { appId: 'cli_fixture', appSecret: 'synthetic', tenant: 'feishu' };
const session = 'orca_session_id:' + randomUUID();
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'orca-profile-')); root = join(dir, 'bridge'); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllEnvs(); });

it('bootstraps through profile create, reloads the real adapter and reads its live runtime lock', async () => {
  await runProfileCreate('test', { ...account, agent: 'orca', orcaSession: session, rootDir: root });
  const config = join(root, 'config.json');
  expect(JSON.parse(await readFile(config, 'utf8')).profiles.test.orca).toEqual({ session });
  const existing = await resolveProfileRuntime({ config, profile: 'test', allowBootstrap: false });
  expect(createRuntimeAgent(existing.profileConfig, existing.appPaths).id).toBe('orca');
  const lock = await acquireProfileRuntimeLock(existing.appPaths, 'orca');
  try { expect(await checkRuntimeLock(existing.appPaths.profileLockFile)).toMatchObject({ locked: true, meta: { agentKind: 'orca' } }); }
  finally { await lock.release(); }
  await expect(resolveProfileRuntime({ config, profile: 'test', orcaSession: 'orca_session_id:' + randomUUID() })).rejects.toThrow(/session/i);
});

it('restores the saved active Orca profile before detecting newly installed agent binaries', async () => {
  await runProfileCreate('saved', { ...account, agent: 'orca', orcaSession: session, rootDir: root });
  await rm(join(root, 'active-profile'));
  vi.stubEnv('PATH', '');
  const runtime = await resolveProfileRuntime({ config: join(root, 'config.json'), allowBootstrap: true });
  expect(createRuntimeAgent(runtime.profileConfig, runtime.appPaths).id).toBe('orca');
});
it('skips per-agent lark-cli credential projection for an existing Orca Home', async () => {
  await runProfileCreate('saved', { ...account, agent: 'orca', orcaSession: session, rootDir: root });
  const rt = await resolveProfileRuntime({ config: join(root, 'config.json'), profile: 'saved' });
  vi.stubEnv('PATH', '');
  await preFlightChecks({ profileConfig: rt.profileConfig, appPaths: rt.appPaths, bridgeConfig: rt.cfg,
    larkChannel: { profile: 'saved', rootDir: root, configPath: rt.configPath } });
  await expect(access(rt.appPaths.larkCliSourceConfigFile)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('uses the configured adapter and registry on supervisor start and reconnect with a fake channel', async () => {
  await onboardCreate({ profile: 'web', ...account, agentKind: 'orca', orcaSession: session }, root);
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath); // local --version only
  const seen: string[] = [];
  const sup = new Supervisor({ configPath: join(root, 'config.json'), rootDir: root, runPreflight: false,
    async startChannelFn(deps) {
      seen.push(deps.agent.id);
      return { channel: {} as LarkChannel, disconnect: async () => {} };
    } });
  try {
    await sup.startProfile('web');
    expect(readAndPrune(resolveAppPaths({ rootDir: root }).userRegistryFile)).toMatchObject([{ agentKind: 'orca' }]);
    await sup.controlsFor('web')!.restart();
    expect(seen).toEqual(['orca', 'orca']);
  } finally { await sup.shutdown(); }
});
it('binds the same Home when the operator finishes a fake QR registration', async () => {
  const qr = await startQrRegistration(root);
  await expect.poll(() => qrStatus(qr.sessionId).status).toBe('scanned');
  await finishQrRegistration({ profile: 'qr', sessionId: qr.sessionId, agentKind: 'orca', orcaSession: session }, root);
  const runtime = await resolveProfileRuntime({ config: join(root, 'config.json'), profile: 'qr' });
  expect(runtime.profileConfig.orca).toEqual({ session });
  expect(createRuntimeAgent(runtime.profileConfig, runtime.appPaths).id).toBe('orca');
});
it('migrates a legacy config to the explicitly requested Home', async () => {
  await mkdir(root, { recursive: true });
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({ app: { id: account.appId, secret: account.appSecret, tenant: 'feishu' } }));
  const runtime = await resolveProfileRuntime({ config, agent: 'orca', orcaSession: session, allowBootstrap: true });
  expect(runtime.profileConfig.orca).toEqual({ session });
  expect(createRuntimeAgent(runtime.profileConfig, runtime.appPaths).id).toBe('orca');
});
it('adds an Orca profile alongside a previous agent', async () => {
  await runProfileCreate('previous', { ...account, agent: 'claude', rootDir: root });
  const config = join(root, 'config.json');
  await runProfileCreate('new', { ...account, agent: 'orca', orcaSession: session, rootDir: root });
  expect((await resolveProfileRuntime({ config, profile: 'new' })).profileConfig.orca).toEqual({ session });
  expect((await resolveProfileRuntime({ config, profile: 'previous' })).profileConfig.agentKind).toBe('claude');
});

it.each([
  { state: 'fresh', users: ['ou_second', 'ou_first', 'ou_second'], expected: ['ou_second', 'ou_first'] },
  { state: 'initialized', users: undefined, expected: [] },
  { state: 'legacy', users: undefined, expected: [] },
  { state: 'legacy', users: ['ou_selected'], expected: ['ou_selected'] },
])('persists the requested DM policy from the first write ($state, $expected)', async ({ state, users, expected }) => {
  const config = join(root, 'config.json');
  if (state === 'initialized') {
    await runProfileCreate('existing', { ...account, agent: 'claude', rootDir: root });
  }
  if (state === 'legacy') {
    await mkdir(root, { recursive: true });
    await writeFile(config, JSON.stringify({
      app: { id: account.appId, secret: account.appSecret, tenant: account.tenant },
      preferences: { access: { allowedUsers: ['ou_legacy'] } },
    }));
  }
  const writes = vi.spyOn(atomic, 'writeFileAtomic');
  const log = vi.spyOn(console, 'log');
  await runProfileCreate('private', {
    ...account, rootDir: root, agent: 'orca', orcaSession: session, dmOnly: true, allowUser: users,
  });
  const versions = writes.mock.calls.filter(([path]) => path === config).map(([, body]) => body);
  expect(versions.length).toBeGreaterThan(0);
  for (const body of [...versions, await readFile(config, 'utf8')]) {
    const profile = JSON.parse(body.toString()).profiles.private;
    expect(profile.mode).toBe('personal');
    expect(profile.orca).toEqual({ session, dmOnly: true });
    expect(profile.access.allowedUsers).toEqual(expected);
  }
  expect(log).toHaveBeenCalledWith(`仅允许名单内用户私聊（${expected.length} 人），应用 owner 也须在名单内。`);
});

it('writes the requested group list and an empty DM allowlist on every write during legacy bootstrap', async () => {
  await mkdir(root, { recursive: true });
  const config = join(root, 'config.json');
  await writeFile(config, JSON.stringify({
    app: { id: account.appId, secret: account.appSecret, tenant: account.tenant },
    preferences: { access: { allowedUsers: ['ou_legacy'] } },
  }));
  const writes = vi.spyOn(atomic, 'writeFileAtomic');
  await runProfileCreate('office', {
    ...account, rootDir: root, agent: 'orca', orcaSession: session, mentionGroup: ['oc_engineering'],
  });
  const versions = writes.mock.calls.filter(([path]) => path === config).map(([, body]) => body);
  expect(versions.length).toBeGreaterThan(0);
  for (const body of versions) {
    const saved = JSON.parse(body.toString()).profiles.office;
    expect(saved.orca).toEqual({ session, mentionGroups: ['oc_engineering'] });
    expect(saved.access.allowedUsers).toEqual([]);
  }
});

it('allows an explicit Orca user list without enabling DM-only mode', async () => {
  await runProfileCreate('listed', {
    ...account, rootDir: root, agent: 'orca', orcaSession: session, allowUser: ['ou_listed'],
  });
  const profile = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')).profiles.listed;
  expect(profile.orca).toEqual({ session });
  expect(profile.access.allowedUsers).toEqual(['ou_listed']);
});

it('identifies Orca by name in the create confirmation', async () => {
  const log = vi.spyOn(console, 'log');
  await runProfileCreate('personal', { ...account, agent: 'orca', orcaSession: session, rootDir: root });
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/已创建 profile: personal.*Orca/));
});

it.each([
  { agent: 'claude', dmOnly: true }, { agent: 'codex', dmOnly: true }, { dmOnly: true },
  { agent: 'claude', allowUser: ['ou_test'] }, { agent: 'codex', allowUser: ['ou_test'] }, { allowUser: ['ou_test'] },
])('requires an explicit Orca agent for the new flags (%j)', async opts => {
  await expect(runProfileCreate('new', { ...account, ...opts, rootDir: root })).rejects.toThrow(/requires --agent orca/);
  await expect(readFile(join(root, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(validateAppCredentials).not.toHaveBeenCalled();
});

it('rejects invalid create options without rewriting an initialized config', async () => {
  await runProfileCreate('saved', { ...account, agent: 'claude', rootDir: root });
  vi.mocked(validateAppCredentials).mockClear();
  const config = join(root, 'config.json');
  const before = await readFile(config);
  const writes = vi.spyOn(atomic, 'writeFileAtomic');
  for (const [options, error] of [
    [{ agent: 'orka', dmOnly: true }, /unsupported agent: orka/],
    [{ agent: 'claude', orcaSession: session }, /--orca-session requires --agent orca/],
    [{ agent: 'orca', orcaSession: 'invalid', dmOnly: true }, /session/i],
    [{ agent: 'orca', orcaSession: session, allowUser: ['ou_valid', '--dm-only'] }, /--allow-user/],
  ] as const) {
    await expect(runProfileCreate('new', { ...account, ...options, rootDir: root })).rejects.toThrow(error);
  }
  await expect(runProfileCreate('saved', {
    ...account, rootDir: root, agent: 'orca', orcaSession: session, dmOnly: true,
  })).rejects.toThrow(/already exists with agentKind claude.*requested --agent orca/);
  expect(writes.mock.calls.filter(([path]) => path === config)).toHaveLength(0);
  expect(await readFile(config)).toEqual(before);
  expect(validateAppCredentials).not.toHaveBeenCalled();
});

it('rejects a mismatched legacy app before migrating its config', async () => {
  await mkdir(root, { recursive: true });
  const config = join(root, 'config.json');
  const before = JSON.stringify({ app: { id: 'cli_old', secret: 'fixture', tenant: 'feishu' } });
  await writeFile(config, before);
  const writes = vi.spyOn(atomic, 'writeFileAtomic');
  await expect(runProfileCreate('private', {
    ...account, rootDir: root, agent: 'orca', orcaSession: session, dmOnly: true,
  })).rejects.toThrow(/uses app cli_old/);
  expect(writes.mock.calls.filter(([path]) => path === config)).toHaveLength(0);
  expect(await readFile(config, 'utf8')).toBe(before);
});

it('requires an explicit safe Home before checking credentials or creating a profile', async () => {
  for (const orcaSession of [undefined, 'orca_session_id:bot-group-fixture', 'orca_session_id:term_synthetic']) {
    await expect(runProfileCreate('new', { ...account, agent: 'orca', orcaSession, rootDir: root })).rejects.toThrow(/session/i);
  }
  expect(validateAppCredentials).not.toHaveBeenCalled();
});

it('rejects a malformed timeout and exposes only the fixed Home model', () => {
  const profile = { schemaVersion: 2, agentKind: 'orca',
    accounts: { app: { id: 'cli_fixture', secret: 'synthetic', tenant: 'feishu' } } };
  for (const timeoutMs of [0, 1.5, NaN, '5000']) {
    expect(() => normalizeProfileConfig({ ...profile, orca: { session, timeoutMs } })).toThrow(/timeout/i);
  }
  expect(supportedModels('orca').map(x => x.value)).toEqual(['default']);
});
