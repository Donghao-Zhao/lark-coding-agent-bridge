import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProfileCreate, runProfileMentionGroups } from '../../../src/cli/commands/profile';
import { resolveAppPaths } from '../../../src/config/app-paths';
import {
  createDefaultProfileConfig,
  type AgentKind,
  type RootConfig,
} from '../../../src/config/profile-schema';
import { loadRootConfig } from '../../../src/config/profile-store';
import { getSecret } from '../../../src/config/keystore';
import { secretKeyForApp } from '../../../src/config/schema';
import { writeVersionExecutable } from '../../helpers/fake-executable';

const auth = vi.hoisted(() => ({
  validateAppCredentials: vi.fn(async () => ({ ok: true, botName: 'Claude Regression' })),
}));

vi.mock('../../../src/utils/feishu-auth', () => ({
  validateAppCredentials: auth.validateAppCredentials,
}));
vi.mock('../../../src/cli/commands/start', () => ({ runStart: vi.fn() }));

const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('profile create command', () => {
  it('enables direct group mentions without changing DM grants or the existing sibling profile', async () => {
    const root = await makeRoot();
    await writeProfiles(root, 'codex', ['codex']);
    const config = join(root, 'config.json');
    await runProfileCreate('office', { rootDir: root, agent: 'orca', orcaSession: 'orca_session_id:office-home',
      dmOnly: true, allowUser: ['ou_operator'], appId: 'cli_fixture', appSecret: 'fixture', workspace: root });
    const before = JSON.parse(await readFile(config, 'utf8'));
    const afterUpdate = async (...chats: string[]) => {
      await runProfileMentionGroups('office', chats, { rootDir: root });
      return JSON.parse(await readFile(config, 'utf8'));
    };
    const saved = await afterUpdate('oc_collective', 'oc_collective', 'oc_ops');
    expect(saved.profiles.office.orca).toEqual({ session: 'orca_session_id:office-home', mentionGroups: ['oc_collective', 'oc_ops'] });
    expect(saved.profiles.office.access).toEqual(before.profiles.office.access);
    expect(saved.profiles.codex).toEqual(before.profiles.codex);
    expect(saved.activeProfile).toBe('codex');
    const validBytes = await readFile(config);
    await expect(afterUpdate('ou_wrong_type')).rejects.toThrow();
    await expect(runProfileMentionGroups('codex', ['oc_collective'], { rootDir: root })).rejects.toThrow();
    expect(await readFile(config)).toEqual(validBytes);
    await runProfileMentionGroups('office', [], { rootDir: root, clear: true });
    expect((await loadRootConfig(config))?.profiles.office?.orca?.mentionGroups).toEqual([]);
  });

  it('keeps a sibling provider when adding a profile with an encrypted app secret', async () => {
    const root = await makeRoot();
    await writeProfiles(root, 'existing', ['existing']);
    const path = join(root, 'config.json');
    const original = JSON.parse(await readFile(path, 'utf8')) as RootConfig;
    original.secrets = { providers: { bridge: { source: 'file', path: '/configured/provider' } } };
    await writeJson(path, original);
    await runProfileCreate('second', { rootDir: root, agent: 'claude', workspace: root,
      appId: 'cli_second', appSecret: 'synthetic', tenant: 'feishu' });
    const saved = (await loadRootConfig(path))!;
    expect(saved.secrets).toEqual(original.secrets);
    expect(saved.profiles.second?.secrets?.providers?.bridge?.source).toBe('exec');
  });

  it('creates a DM-only profile from repeated --allow-user arguments', async () => {
    const root = await makeRoot();
    let program!: Command;
    const parse = vi.spyOn(Command.prototype, 'parseAsync').mockImplementationOnce(async function (this: Command) {
      program = this;
      return this;
    });
    await import('../../../src/cli/index');
    parse.mockRestore();
    const create = program.commands.find(command => command.name() === 'profile')!
      .commands.find(command => command.name() === 'create')!;
    create.exitOverride().setOptionValue('rootDir', root);
    const session = 'orca_session_id:fixture-private';
    await program.parseAsync([
      'profile', 'create', 'private', '--agent', 'orca', '--orca-session', session,
      '--dm-only', '--allow-user', 'ou_first', '--allow-user', 'ou_second',
      '--app-id', 'cli_fixture', '--app-secret', 'synthetic', '--workspace', root,
    ], { from: 'user' });
    const saved = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as RootConfig;
    expect(saved.profiles.private?.orca).toEqual({ session, dmOnly: true });
    expect(saved.profiles.private?.access.allowedUsers).toEqual(['ou_first', 'ou_second']);
  });

  it('creates a named profile from existing app credentials in an initialized root', async () => {
    const root = await makeRoot();
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    await writeProfiles(root, 'codex-dev', ['codex-dev']);

    await runProfileCreate('claude-regression', {
      rootDir: root,
      agent: 'claude',
      workspace,
      appId: 'cli_claude_regression',
      appSecret: 'manual-secret',
      tenant: 'feishu',
    });

    const savedText = await readFile(join(root, 'config.json'), 'utf8');
    const saved = JSON.parse(savedText) as RootConfig;
    const appPaths = resolveAppPaths({ rootDir: root, profile: 'claude-regression' });
    const secret = await getSecret(secretKeyForApp('cli_claude_regression'), appPaths);
    const workspaceRealpath = await realpath(workspace);

    expect(auth.validateAppCredentials).toHaveBeenCalledWith(
      'cli_claude_regression',
      'manual-secret',
      'feishu',
    );
    expect(saved.activeProfile).toBe('codex-dev');
    await expect(readFile(join(root, 'active-profile'), 'utf8')).resolves.toBe('codex-dev\n');
    expect(saved.profiles['codex-dev']?.agentKind).toBe('codex');
    expect(saved.profiles['claude-regression']?.agentKind).toBe('claude');
    expect(saved.profiles['claude-regression']?.workspaces.default).toBe(workspaceRealpath);
    expect(savedText).not.toContain('manual-secret');
    expect(secret).toBe('manual-secret');
  });

  it('creates a named Codex profile that can write inside the default workspace by default', async () => {
    const root = await makeRoot();
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    await writeProfiles(root, 'claude', ['claude']);
    const codex = await writeVersionExecutable(root, 'codex', 'codex 1.2.3');
    const oldCodexBin = process.env.LARK_CHANNEL_CODEX_BIN;
    process.env.LARK_CHANNEL_CODEX_BIN = codex;

    try {
      await runProfileCreate('codex-dev', {
        rootDir: root,
        agent: 'codex',
        workspace,
        appId: 'cli_codex_dev',
        appSecret: 'manual-secret',
        tenant: 'feishu',
      });
    } finally {
      if (oldCodexBin === undefined) {
        delete process.env.LARK_CHANNEL_CODEX_BIN;
      } else {
        process.env.LARK_CHANNEL_CODEX_BIN = oldCodexBin;
      }
    }

    const configPath = join(root, 'config.json');
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.profiles['codex-dev']?.agentKind).toBe('codex');
    expect(saved.profiles['codex-dev']).not.toHaveProperty('sandbox');

    const loaded = await loadRootConfig(configPath);
    expect(loaded?.profiles['codex-dev']?.sandbox).toMatchObject({
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
  });

  it('refuses to overwrite an existing profile', async () => {
    const root = await makeRoot();
    await writeProfiles(root, 'claude', ['claude']);

    await expect(
      runProfileCreate('claude', {
        rootDir: root,
        agent: 'claude',
        appId: 'cli_other',
        appSecret: 'manual-secret',
      }),
    ).rejects.toThrow(/profile already exists/);
  });

  it('explains how to recover when an existing profile has the wrong agent', async () => {
    const root = await makeRoot();
    await writeProfiles(root, 'codex', ['codex']);
    const saved = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as RootConfig;
    saved.profiles.codex = createDefaultProfileConfig({
      agentKind: 'claude',
      accounts: {
        app: {
          id: 'cli_codex',
          secret: '${APP_SECRET}',
          tenant: 'feishu',
        },
      },
    });
    await writeFile(join(root, 'config.json'), `${JSON.stringify(saved, null, 2)}\n`, 'utf8');

    let error: Error | undefined;
    try {
      await runProfileCreate('codex', {
        rootDir: root,
        agent: 'codex',
        appId: 'cli_codex_new',
        appSecret: 'manual-secret',
      });
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      error = err;
    }

    expect(error).toBeDefined();
    const message = error?.message ?? '';
    expect(message).toContain('profile codex already exists with agentKind claude');
    expect(message).toContain('profile create requested --agent codex');
    expect(message).toContain('Profile names are labels');
    expect(message).toContain('choose another name');
    expect(message).toContain('remove profile codex');
  });

  it('creates a named profile without requiring a user workspace', async () => {
    const root = await makeRoot();
    await writeProfiles(root, 'codex-dev', ['codex-dev']);

    await runProfileCreate('claude-managed', {
      rootDir: root,
      agent: 'claude',
      appId: 'cli_claude_managed',
      appSecret: 'manual-secret',
      tenant: 'feishu',
    });

    const saved = JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as RootConfig;
    const managed = await realpath(resolveAppPaths({ rootDir: root, profile: 'claude-managed' }).defaultWorkspaceDir);
    expect(saved.profiles['claude-managed']?.workspaces.default).toBe(managed);
  });
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-profile-create-'));
  roots.push(root);
  return root;
}

async function writeProfiles(root: string, activeProfile: string, names: string[]): Promise<void> {
  const profiles: RootConfig['profiles'] = {};
  for (const name of names) {
    const agentKind: AgentKind = name.startsWith('codex') ? 'codex' : 'claude';
    profiles[name] = createDefaultProfileConfig({
      agentKind,
      accounts: {
        app: {
          id: `cli_${name.replace(/[^A-Za-z0-9]/g, '_')}`,
          secret: '${APP_SECRET}',
          tenant: 'feishu',
        },
      },
      ...(agentKind === 'codex' ? { codex: { binaryPath: 'codex' } } : {}),
    });
    await mkdir(join(root, 'profiles', name), { recursive: true });
  }
  const config: RootConfig = {
    schemaVersion: 2,
    activeProfile,
    preferences: {},
    profiles,
  };
  await writeJson(join(root, 'config.json'), config);
  await writeFile(join(root, 'active-profile'), `${activeProfile}\n`, 'utf8');
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}
