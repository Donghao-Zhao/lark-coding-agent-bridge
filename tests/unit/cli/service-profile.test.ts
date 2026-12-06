import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceAdapter } from '../../../src/daemon/service-adapter';
import type { ProcessEntry } from '../../../src/runtime/registry';

const mocks = vi.hoisted(() => ({
  adapter: undefined as unknown as ServiceAdapter,
  getServiceAdapter: vi.fn(),
  preFlightChecks: vi.fn(),
  materializeEnvSecretForService: vi.fn(),
  resolveProfileRuntime: vi.fn(),
  readAndPrune: vi.fn(),
  checkRuntimeLock: vi.fn(),
  stopProcessEntry: vi.fn(),
  readActiveProfile: vi.fn(),
  loadRootConfig: vi.fn(),
}));

vi.mock('../../../src/daemon/service-adapter', () => ({
  getServiceAdapter: mocks.getServiceAdapter,
}));

vi.mock('../../../src/runtime/profile-runtime', () => ({
  materializeEnvSecretForService: mocks.materializeEnvSecretForService,
  resolveProfileRuntime: mocks.resolveProfileRuntime,
}));

vi.mock('../../../src/runtime/registry', () => ({
  readAndPrune: mocks.readAndPrune,
}));

vi.mock('../../../src/runtime/locks', () => ({
  checkRuntimeLock: mocks.checkRuntimeLock,
}));

vi.mock('../../../src/cli/commands/ps', () => ({
  stopProcessEntry: mocks.stopProcessEntry,
}));

vi.mock('../../../src/config/profile-store', () => ({
  readActiveProfile: mocks.readActiveProfile,
  loadRootConfig: mocks.loadRootConfig,
}));

vi.mock('../../../src/config/paths', () => ({
  paths: {
    rootDir: '/tmp/lark-channel-home',
    configFile: '/tmp/lark-channel-home/config.json',
    profile: 'claude',
  },
}));

vi.mock('../../../src/daemon/paths', () => ({
  daemonStdoutPath: (profile: string) => `/tmp/lark-channel-home/profiles/${profile}/logs/daemon/stdout.log`,
  daemonStderrPath: (profile: string) => `/tmp/lark-channel-home/profiles/${profile}/logs/daemon/stderr.log`,
  SUPERVISOR_SERVICE_ID: 'supervisor',
}));

vi.mock('../../../src/cli/preflight', () => ({
  preFlightChecks: mocks.preFlightChecks,
}));

const { runServiceRestart, runServiceStart, runServiceStatus, runServiceStop, runServiceUnregister } = await import('../../../src/cli/commands/service');

describe('profile-aware service commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter = {
      platformName: 'mock',
      fileExists: vi.fn(() => true),
      isRunning: vi.fn(() => false),
      servicePath: vi.fn(() => '/tmp/service'),
      install: vi.fn(async () => {}),
      start: vi.fn(() => {
        vi.mocked(mocks.adapter.isRunning).mockReturnValue(true);
        return { ok: true, stderr: '' };
      }),
      stop: vi.fn(() => ({ ok: true, stderr: '' })),
      stopAndDisableAutostart: vi.fn(() => ({ ok: true, stderr: '' })),
      disableAutostart: vi.fn(() => ({ ok: true, stderr: '' })),
      restart: vi.fn(() => ({ ok: true, stderr: '' })),
      waitUntilStopped: vi.fn(async () => true),
      deleteFile: vi.fn(async () => {}),
      describeStatus: vi.fn(() => ''),
      parseStatus: vi.fn(() => ({})),
    };
    mocks.getServiceAdapter.mockReturnValue(mocks.adapter);
    mocks.materializeEnvSecretForService.mockResolvedValue(false);
    mocks.stopProcessEntry.mockResolvedValue('terminated');
    mocks.resolveProfileRuntime.mockResolvedValue({
      profile: 'codex-dev',
      profileConfig: { agentKind: 'codex' },
      configPath: '/tmp/lark-channel-home/config.json',
      appPaths: {
        profile: 'codex-dev',
        rootDir: '/tmp/lark-channel-home',
        larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
        larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
        profileLockFile: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
        appLockFile: (appId: string) => `/tmp/lark-channel-home/registry/locks/app/${appId}.lock`,
      },
      cfg: {
        accounts: {
          app: {
            id: 'cli_codex',
            secret: '${APP_SECRET}',
            tenant: 'feishu',
          },
        },
        agentKind: 'codex',
      },
    });
    mocks.checkRuntimeLock.mockResolvedValue({ locked: false });
    mocks.readActiveProfile.mockResolvedValue('codex-dev');
    mocks.loadRootConfig.mockResolvedValue({
      profiles: {
        'codex-dev': {},
      },
    });
  });

  it('starts the OS service for the requested profile and reports the real agent', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    mocks.readAndPrune
      .mockReturnValueOnce([])
      .mockReturnValue([
        processEntry({
          id: 'p1',
          pid: 12345,
          appId: 'cli_codex',
          profileName: 'codex-dev',
          agentKind: 'codex',
          botName: 'Codex Bot',
        }),
      ]);

    await runServiceStart({ profile: 'codex-dev', skipCheckLarkCli: true });

    // Classic per-profile service pins `run --profile <profile>`.
    expect(mocks.getServiceAdapter).toHaveBeenCalledWith('codex-dev', ['run', '--profile', 'codex-dev']);
    expect(mocks.resolveProfileRuntime).toHaveBeenNthCalledWith(1, expect.objectContaining({
      profile: 'codex-dev',
      agent: undefined,
      workspace: undefined,
      appId: undefined,
      appSecret: undefined,
      tenant: undefined,
      allowBootstrap: true,
      handleActiveBridgeMigrationConflict: expect.any(Function),
    }));
    expect(mocks.resolveProfileRuntime).toHaveBeenNthCalledWith(2, {
      profile: 'codex-dev',
      allowBootstrap: false,
    });
    expect(mocks.materializeEnvSecretForService).toHaveBeenCalledWith({ profile: 'codex-dev' });
    expect(mocks.preFlightChecks).toHaveBeenCalledWith({
      skipCheckLarkCli: true,
      profileConfig: { agentKind: 'codex' },
      bridgeConfig: expect.objectContaining({
        accounts: {
          app: {
            id: 'cli_codex',
            secret: '${APP_SECRET}',
            tenant: 'feishu',
          },
        },
        agentKind: 'codex',
      }),
      appPaths: expect.objectContaining({
        profile: 'codex-dev',
        rootDir: '/tmp/lark-channel-home',
        larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
        larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
      }),
      larkChannel: {
        profile: 'codex-dev',
        rootDir: '/tmp/lark-channel-home',
        configPath: '/tmp/lark-channel-home/config.json',
        larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
        larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
      },
    });
    expect(mocks.adapter.install).toHaveBeenCalled();
    expect(mocks.adapter.start).toHaveBeenCalled();
    expect(lines).toContain(
      '✓ 已启动  bot: Codex Bot (cli_codex)  agent: Codex CLI (codex)  进程: p1',
    );
  });

  it('uses materialized config for service preflight after env secret materialization', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const materializedCfg = {
      accounts: {
        app: {
          id: 'cli_codex',
          secret: {
            source: 'exec',
            provider: 'bridge',
            id: 'app-cli_codex',
          },
          tenant: 'feishu',
        },
      },
      agentKind: 'codex',
      secrets: {
        providers: {
          bridge: {
            source: 'exec',
            command: '/tmp/lark-channel-home/secrets-getter',
            args: [],
          },
        },
      },
    };
    mocks.materializeEnvSecretForService.mockResolvedValue(true);
    mocks.resolveProfileRuntime
      .mockResolvedValueOnce({
        profile: 'codex-dev',
        profileConfig: { agentKind: 'codex' },
        configPath: '/tmp/lark-channel-home/config.json',
        appPaths: {
          profile: 'codex-dev',
          rootDir: '/tmp/lark-channel-home',
          larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
          larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
          profileLockFile: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
          appLockFile: (appId: string) => `/tmp/lark-channel-home/registry/locks/app/${appId}.lock`,
        },
        cfg: {
          accounts: {
            app: {
              id: 'cli_codex',
              secret: '${APP_SECRET}',
              tenant: 'feishu',
            },
          },
          agentKind: 'codex',
        },
      })
      .mockResolvedValueOnce({
        profile: 'codex-dev',
        profileConfig: { agentKind: 'codex' },
        configPath: '/tmp/lark-channel-home/config.json',
        appPaths: {
          profile: 'codex-dev',
          rootDir: '/tmp/lark-channel-home',
          larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
          larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
          profileLockFile: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
          appLockFile: (appId: string) => `/tmp/lark-channel-home/registry/locks/app/${appId}.lock`,
        },
        cfg: materializedCfg,
      })
      .mockResolvedValueOnce({
        profile: 'codex-dev',
        profileConfig: { agentKind: 'codex' },
        configPath: '/tmp/lark-channel-home/config.json',
        appPaths: {
          profile: 'codex-dev',
          rootDir: '/tmp/lark-channel-home',
          larkCliConfigDir: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli',
          larkCliSourceConfigFile: '/tmp/lark-channel-home/profiles/codex-dev/lark-cli-source/config.json',
          profileLockFile: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
          appLockFile: (appId: string) => `/tmp/lark-channel-home/registry/locks/app/${appId}.lock`,
        },
        cfg: materializedCfg,
      });
    mocks.readAndPrune
      .mockReturnValueOnce([])
      .mockReturnValue([
        processEntry({
          id: 'p1',
          pid: 12345,
          appId: 'cli_codex',
          profileName: 'codex-dev',
          agentKind: 'codex',
          botName: 'Codex Bot',
        }),
      ]);

    await runServiceStart({ profile: 'codex-dev', skipCheckLarkCli: false });

    expect(mocks.resolveProfileRuntime).toHaveBeenNthCalledWith(2, {
      profile: 'codex-dev',
      allowBootstrap: false,
    });
    expect(mocks.preFlightChecks).toHaveBeenCalledWith(expect.objectContaining({
      bridgeConfig: materializedCfg,
    }));
    expect(mocks.preFlightChecks).not.toHaveBeenCalledWith(expect.objectContaining({
      bridgeConfig: expect.objectContaining({
        accounts: {
          app: {
            id: 'cli_codex',
            secret: '${APP_SECRET}',
            tenant: 'feishu',
          },
        },
      }),
    }));
  });

  it('rejects start when the requested profile is already held by a foreground run', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    mocks.checkRuntimeLock.mockResolvedValue({
      locked: true,
      meta: {
        kind: 'profile',
        target: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
        profile: 'codex-dev',
        agentKind: 'codex',
        pid: 2468,
        startedAt: '2026-05-26T10:50:33.082Z',
      },
    });
    mocks.readAndPrune
      .mockReturnValueOnce([])
      .mockReturnValue([
        processEntry({
          id: 'p1',
          pid: 12345,
          appId: 'cli_codex',
          profileName: 'codex-dev',
          agentKind: 'codex',
          botName: 'Codex Bot',
        }),
      ]);

    await expect(runServiceStart({ profile: 'codex-dev', skipCheckLarkCli: true })).rejects.toThrow(
      'exit:1',
    );

    expect(mocks.adapter.install).not.toHaveBeenCalled();
    expect(mocks.adapter.start).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('当前 profile 已有 bridge 进程占用');
    expect(errors.join('\n')).toContain('pid=2468');

    exit.mockRestore();
  });

  it('stops a foreground lock holder and continues service start after interactive confirmation', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    const holder = {
      kind: 'profile' as const,
      target: '/tmp/lark-channel-home/registry/locks/profile/codex-dev.lock',
      profile: 'codex-dev',
      agentKind: 'codex' as const,
      pid: 2468,
      startedAt: '2026-05-26T10:50:33.082Z',
    };
    mocks.checkRuntimeLock
      .mockResolvedValueOnce({ locked: true, meta: holder })
      .mockResolvedValueOnce({ locked: false })
      .mockResolvedValueOnce({ locked: false });
    mocks.readAndPrune
      .mockReturnValueOnce([])
      .mockReturnValue([
        processEntry({
          id: 'p1',
          pid: 12345,
          appId: 'cli_codex',
          profileName: 'codex-dev',
          agentKind: 'codex',
          botName: 'Codex Bot',
        }),
      ]);

    await runServiceStart({
      profile: 'codex-dev',
      skipCheckLarkCli: true,
      confirmStopRuntimeLockProcess: async () => true,
    });

    expect(mocks.stopProcessEntry).toHaveBeenCalledWith({ pid: 2468 });
    expect(mocks.adapter.install).toHaveBeenCalled();
    expect(mocks.adapter.start).toHaveBeenCalled();
    expect(lines).toContain('✓ 已停止 pid 2468');
  });

  it('rejects start when another profile already holds the same app lock', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
      throw new Error(`exit:${code}`);
    });
    mocks.checkRuntimeLock
      .mockResolvedValueOnce({ locked: false })
      .mockResolvedValueOnce({
        locked: true,
        meta: {
          kind: 'app',
          target: '/tmp/lark-channel-home/registry/locks/app/cli_codex.lock',
          profile: 'codex-dev',
          agentKind: 'codex',
          appId: 'cli_codex',
          pid: 2468,
          startedAt: '2026-05-26T10:50:33.085Z',
        },
      });

    await expect(runServiceStart({ profile: 'codex-dev', skipCheckLarkCli: true })).rejects.toThrow(
      'exit:1',
    );

    expect(mocks.adapter.install).not.toHaveBeenCalled();
    expect(mocks.adapter.start).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('当前 app 已有 bridge 进程占用');
    expect(errors.join('\n')).toContain('app=cli_codex');

    exit.mockRestore();
  });

  it('lets start perform first-run bootstrap without requiring a profile concept', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.resolveProfileRuntime.mockResolvedValue({
      profile: 'claude',
      profileConfig: { agentKind: 'claude' },
      configPath: '/tmp/lark-channel-home/config.json',
      appPaths: {
        profileLockFile: '/tmp/lark-channel-home/registry/locks/profile/claude.lock',
        appLockFile: (appId: string) => `/tmp/lark-channel-home/registry/locks/app/${appId}.lock`,
      },
      cfg: {
        accounts: {
          app: {
            id: 'cli_claude',
            secret: '${APP_SECRET}',
            tenant: 'feishu',
          },
        },
        agentKind: 'claude',
      },
    });
    mocks.readAndPrune
      .mockReturnValueOnce([])
      .mockReturnValue([
        processEntry({
          id: 'p2',
          pid: 12346,
          appId: 'cli_claude',
          profileName: 'claude',
          agentKind: 'claude',
          botName: 'Claude Bot',
        }),
      ]);

    await runServiceStart({
      agent: 'claude',
      workspace: '/repo',
      appId: 'cli_claude',
      appSecret: 'manual-secret',
      tenant: 'feishu',
      skipCheckLarkCli: true,
    });

    expect(mocks.resolveProfileRuntime).toHaveBeenNthCalledWith(1, expect.objectContaining({
      profile: undefined,
      agent: 'claude',
      workspace: '/repo',
      appId: 'cli_claude',
      appSecret: 'manual-secret',
      tenant: 'feishu',
      allowBootstrap: true,
      handleActiveBridgeMigrationConflict: expect.any(Function),
    }));
    expect(mocks.resolveProfileRuntime).toHaveBeenNthCalledWith(2, {
      profile: 'claude',
      allowBootstrap: false,
    });
    expect(mocks.getServiceAdapter).toHaveBeenCalledWith('claude', ['run', '--profile', 'claude']);
    expect(mocks.materializeEnvSecretForService).toHaveBeenCalledWith({ profile: 'claude' });
    expect(mocks.adapter.install).toHaveBeenCalled();
    expect(mocks.adapter.start).toHaveBeenCalled();
  });

  describe('service-manager identity', () => {
    const profile = 'codex-dev';
    const connected = processEntry({
      id: 'service-entry', pid: 12345, profileName: profile, appId: 'cli_codex',
      agentKind: 'codex', botName: 'Service Bot',
    });
    const mismatches: Array<[string, Partial<ProcessEntry>]> = [
      ['foreground PID', { pid: 23456 }],
      ['config root', { configPath: '/tmp/other-root/config.json' }],
      ['agent kind', { agentKind: 'orca' }],
      ['app ID', { appId: 'cli_other' }],
      ['profile name', { profileName: 'other' }],
      ['missing bot name', { botName: '' }],
    ];

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mocks.adapter = { ...mocks.adapter, platformName: 'launchd (macOS)' };
      mocks.getServiceAdapter.mockReturnValue(mocks.adapter);
      vi.mocked(mocks.adapter.parseStatus).mockReturnValue({ pid: String(connected.pid) });
      mocks.readAndPrune.mockReturnValue([]);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it.each(mismatches)('rejects a mismatched row on start (%s)', async (_label, changes) => {
      mocks.readAndPrune.mockReturnValueOnce([]).mockReturnValue([{ ...connected, ...changes }]);
      const result = Promise.allSettled([runServiceStart({ profile })]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject([{
        status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('30 秒') }),
      }]);
      expect(mocks.adapter.start).toHaveBeenCalledOnce();
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('✓ 已启动'));
    });

    it('rejects an accepted start with no connected row and gives the daemon log path', async () => {
      const result = Promise.allSettled([runServiceStart({ profile })]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await result).toMatchObject([{
        status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('/logs/daemon/stderr.log') }),
      }]);
      expect(mocks.adapter.start).toHaveBeenCalledOnce();
    });

    it('waits for launchd to publish a PID and reports its exact row', async () => {
      vi.mocked(mocks.adapter.parseStatus).mockReturnValueOnce({});
      mocks.readAndPrune.mockReturnValueOnce([]).mockReturnValue([
        { ...connected, pid: 23456, id: 'foreground-entry' }, connected,
      ]);
      const started = runServiceStart({ profile });
      await vi.advanceTimersByTimeAsync(500);
      await started;
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('进程: service-entry'));
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('foreground-entry'));
    });

    it.each([true, false])('lets launchd restart through a PID gap (old row already registered: %s)', async registered => {
      const old = { ...connected, pid: 10001, id: 'old-entry', botName: 'Old Bot' };
      const foreground = { ...connected, pid: 23456, id: 'foreground-entry', botName: 'Foreground Bot' };
      vi.mocked(mocks.adapter.isRunning).mockReturnValue(true);
      let managerPid: number | undefined = old.pid;
      vi.mocked(mocks.adapter.parseStatus).mockImplementation(() => ({ pid: managerPid?.toString() }));
      mocks.readAndPrune.mockReturnValue(registered ? [old] : []);
      vi.mocked(mocks.adapter.restart).mockImplementation(() => {
        mocks.readAndPrune.mockReturnValue([old, foreground]);
        return { ok: true, stderr: '' };
      });

      const result = Promise.allSettled([runServiceRestart({ profile })]);
      await vi.advanceTimersByTimeAsync(0);
      managerPid = undefined;
      await vi.advanceTimersByTimeAsync(500);
      managerPid = connected.pid;
      await vi.advanceTimersByTimeAsync(500);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('✓ 已重启'));
      mocks.readAndPrune.mockReturnValue([old, foreground, connected]);
      await vi.advanceTimersByTimeAsync(500);

      expect(await result).toEqual([{ status: 'fulfilled', value: undefined }]);
      expect(console.log).toHaveBeenCalledWith('✓ 已重启  bot: Service Bot (cli_codex)  agent: Codex CLI (codex)  进程: service-entry');
      expect(mocks.adapter.restart).toHaveBeenCalledOnce();
    });

    it.each(['no new PID', 'stopped service', 'optional PID lost'])('waits for the restart deadline before rejecting (%s)', async cause => {
      const old = { ...connected, pid: 10001 };
      const foreground = { ...connected, pid: 23456 };
      vi.mocked(mocks.adapter.isRunning).mockReturnValue(true);
      if (cause === 'optional PID lost') {
        mocks.adapter = { ...mocks.adapter, platformName: 'Task Scheduler (Windows)' };
        mocks.getServiceAdapter.mockReturnValue(mocks.adapter);
      }
      const status = vi.mocked(mocks.adapter.parseStatus);
      status.mockReturnValue(cause === 'optional PID lost' ? {} : { pid: String(old.pid) });
      vi.mocked(mocks.adapter.restart).mockImplementation(() => {
        status.mockReturnValueOnce({ pid: String(cause === 'no new PID' ? old.pid : connected.pid) })
          .mockReturnValue({});
        return { ok: true, stderr: '' };
      });
      if (cause === 'stopped service') {
        vi.mocked(mocks.adapter.isRunning).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
      }
      mocks.readAndPrune.mockReturnValueOnce([old]).mockReturnValue([old, foreground]);
      const settled = vi.fn();
      const result = Promise.allSettled([runServiceRestart({ profile })]);
      void result.then(settled);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject([{
        status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('30 秒') }),
      }]);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('✓ 已重启'));
      expect(mocks.adapter.restart).toHaveBeenCalledOnce();
    });

    it.each(mismatches)('rejects a mismatched row on status (%s)', async (_label, changes) => {
      vi.mocked(mocks.adapter.isRunning).mockReturnValue(true);
      mocks.readAndPrune.mockReturnValue([{ ...connected, ...changes }]);
      await expect(runServiceStatus({ profile })).rejects.toThrow(/连接记录/);
      expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('正在后台运行'));
    });

    it('requires a main PID for a loaded launchd service and reports the exact connected bot', async () => {
      vi.mocked(mocks.adapter.isRunning).mockReturnValue(true);
      vi.mocked(mocks.adapter.parseStatus).mockReturnValueOnce({});
      mocks.readAndPrune.mockReturnValue([connected]);
      await expect(runServiceStatus({ profile })).rejects.toThrow(/连接记录/);
      await runServiceStatus({ profile });
      expect(console.log).toHaveBeenCalledWith('✓ bot Service Bot (cli_codex) 正在后台运行');
    });

    it('keeps the PID-less service fallback and its warning-only timeout', async () => {
      mocks.adapter = { ...mocks.adapter, platformName: 'Task Scheduler (Windows)' };
      mocks.getServiceAdapter.mockReturnValue(mocks.adapter);
      vi.mocked(mocks.adapter.parseStatus).mockReturnValue({});
      const started = runServiceStart({ profile });
      await vi.advanceTimersByTimeAsync(30_000);
      await started;
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('30 秒'));
      await runServiceStatus({ profile });
      expect(console.log).toHaveBeenCalledWith('✓ bot 正在后台运行');
    });

    it('uses the active profile connection for web-ui health independently of the supervisor PID', async () => {
      mocks.readAndPrune.mockReturnValueOnce([]).mockReturnValue([{ ...connected, pid: 23456 }]);
      await runServiceStart({ webUi: true });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('✓ 已启动'));
      await runServiceStatus({ webUi: true });
      expect(console.log).toHaveBeenCalledWith('✓ 控制面 supervisor 正在后台运行');
      expect(console.log).toHaveBeenCalledWith('  在线 bot: Service Bot');
    });
  });

  it('uses the active profile when --profile is omitted and fails if none exists', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    (mocks.adapter.fileExists as ReturnType<typeof vi.fn>).mockReturnValue(false);

    await runServiceStatus();
    // Lifecycle commands (status/stop/restart/unregister) don't install, so
    // they pass no runArgs.
    expect(mocks.getServiceAdapter).toHaveBeenCalledWith('codex-dev', undefined);

    mocks.readActiveProfile.mockResolvedValue(undefined);
    mocks.loadRootConfig.mockResolvedValue(undefined);
    await expect(runServiceStatus()).rejects.toThrow('active profile is required');
  });

  it('falls back to the supervisor service when the active profile has no service of its own', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    // Machine installed via `start --web-ui`: only the supervisor service
    // exists on disk, and it is the process hosting profile codex-dev.
    const supervisor = { ...mocks.adapter, isRunning: vi.fn(() => true) } as ServiceAdapter;
    mocks.getServiceAdapter.mockImplementation((serviceId: string) =>
      serviceId === 'supervisor'
        ? supervisor
        : { ...mocks.adapter, fileExists: vi.fn(() => false) },
    );
    mocks.readAndPrune.mockReturnValue([]);

    await runServiceStop();

    // Must act on the supervisor service, not silently no-op on a
    // per-profile service that was never installed.
    expect(supervisor.stopAndDisableAutostart).toHaveBeenCalled();
    expect(lines.join('\n')).toContain('已指向控制面 supervisor 服务');
    expect(lines).toContain('✓ 控制面 supervisor 已停止运行');
  });

  it('turns off autostart when stopping a registered-but-not-running service', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });

    // fileExists=true, isRunning=false — nothing to kill, but the login-time
    // autostart is still armed and would bring the daemon back by itself.
    await runServiceStop({ profile: 'codex-dev' });

    expect(mocks.adapter.disableAutostart).toHaveBeenCalled();
    expect(mocks.adapter.stopAndDisableAutostart).not.toHaveBeenCalled();
    expect(lines).toContain('  已关闭开机自启。');
  });

  it('leaves an explicit --profile target alone even when a supervisor service exists', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    const supervisor = { ...mocks.adapter, isRunning: vi.fn(() => true) } as ServiceAdapter;
    const classic = { ...mocks.adapter, fileExists: vi.fn(() => false) } as ServiceAdapter;
    mocks.getServiceAdapter.mockImplementation((serviceId: string) =>
      serviceId === 'supervisor' ? supervisor : classic,
    );

    await runServiceStop({ profile: 'codex-dev' });

    expect(supervisor.stopAndDisableAutostart).not.toHaveBeenCalled();
    expect(classic.stopAndDisableAutostart).not.toHaveBeenCalled();
    expect(lines).toContain('bot 还没在后台运行过,无需停止。');
  });

  it('allows cleanup of an explicitly named service after its profile was removed', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    mocks.loadRootConfig.mockResolvedValue({
      profiles: {
        claude: {},
      },
    });

    await runServiceStatus({ profile: 'codex-dev' });
    await runServiceUnregister({ profile: 'codex-dev' });

    expect(mocks.getServiceAdapter).toHaveBeenCalledWith('codex-dev', undefined);
    expect(mocks.adapter.deleteFile).toHaveBeenCalled();
    expect(lines).toContain('✓ 已清除后台运行注册');
    expect(lines).toContain('  (配置 / 日志 / 会话保留在 /tmp/lark-channel-home)');
  });
});

function processEntry(overrides: Partial<ProcessEntry>): ProcessEntry {
  return {
    id: 'id',
    pid: process.pid,
    appId: 'cli_test',
    tenant: 'feishu',
    profileName: 'claude',
    agentKind: 'claude',
    configPath: '/tmp/lark-channel-home/config.json',
    startedAt: new Date().toISOString(),
    version: '0.1.32',
    ...overrides,
  };
}
