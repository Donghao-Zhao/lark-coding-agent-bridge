import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { build } from 'tsup';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { resolveAppPaths } from '../../src/config/app-paths';
import { createDefaultProfileConfig } from '../../src/config/profile-schema';
import { createRootConfig, markPermissionDefaultsMigration, saveRootConfig } from '../../src/config/profile-store';
import { checkRuntimeLock } from '../../src/runtime/locks';
import { readAndPrune } from '../../src/runtime/registry';
import { createTmpProfile } from '../helpers/tmp-profile';

const codexApp = 'cli_synthetic_codex';
const orcaApp = 'cli_synthetic_orca';
const session = 'orca_session_id:synthetic_home';
let out: string;
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
const children: ChildProcess[] = [];

beforeAll(async () => {
  out = await mkdtemp(join(process.cwd(), 'node_modules', '.supervisor-process-'));
  await build({ entry: { bridge: 'tests/fixtures/supervisor-process.ts' }, config: false, outDir: out,
    format: ['esm'], outExtension: () => ({ js: '.mjs' }), silent: true, noExternal: ['@larksuite/channel'],
    esbuildOptions(options) {
      options.alias = { '@larksuite/channel': resolve('tests/fixtures/supervisor-sdk.ts') };
      options.loader = { ...options.loader, '.html': 'text' };
    },
  });
});
afterAll(async () => { if (out) await rm(out, { recursive: true, force: true }); });

beforeEach(async () => {
  tmp = await createTmpProfile('supervisor-process-');
  // process.execPath runs the first argument as a script on Windows and POSIX.
  // Codex uses "exec" in the workspace. Orca uses "agent" in the bridge cwd.
  await Promise.all([
    copyFile('tests/fixtures/coexistence-codex.cjs', join(tmp.workspace, 'exec')),
    writeFile(join(tmp.root, 'agent'), "process.argv.splice(2, 0, 'agent'); require(" +
      JSON.stringify(resolve('tests/fixtures/cp4-acceptance-orca.cjs')) + ");"),
    writeFile(join(tmp.root, 'scenario.json'), JSON.stringify({ session, scenario: 'success' })),
    writeFile(join(tmp.root, 'history.json'), JSON.stringify([{ kind: 'message', role: 'assistant', text: 'ready' }])),
    writeFile(join(tmp.root, 'receipts.json'), '{}'),
    ...['outbox.jsonl', 'calls.jsonl', 'codex.jsonl'].map(name => writeFile(join(tmp.root, name), '')),
  ]);
});
afterEach(async () => {
  // Only the child handles created by this test, including on assertion failure.
  await Promise.all(children.splice(0).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    child.kill('SIGKILL');
    await exit;
  }));
  await tmp.cleanup();
});

async function configure(secondApp: string) {
  const account = (id: string) => ({ app: { id, secret: '${SYNTHETIC_SECRET}', tenant: 'feishu' as const } });
  const access = { allowedUsers: ['ou_selected'] };
  const codex = createDefaultProfileConfig({ agentKind: 'codex', accounts: account(codexApp), access,
    preferences: { messageReply: 'text', cotMessages: 'off' },
    codex: { binaryPath: process.execPath, inheritCodexHome: false } });
  const orca = createDefaultProfileConfig({ agentKind: 'orca', accounts: account(secondApp), access,
    orca: { session, dmOnly: true } });
  codex.workspaces.default = orca.workspaces.default = tmp.workspace;
  const config = createRootConfig('codex', codex);
  config.profiles.orca = orca;
  await saveRootConfig(markPermissionDefaultsMigration(config, 'orca'), join(tmp.profile, 'config.json'));
}

function launch(observeRegistry = false) {
  const execArgv = observeRegistry ? ['--require', resolve('tests/fixtures/observe-registry-lock.cjs')] : [];
  const child = fork(join(out, 'bridge.mjs'), [], { cwd: tmp.root, execArgv, env: {
    HOME: tmp.root, USERPROFILE: tmp.root, LARK_CHANNEL_HOME: tmp.profile, SYNTHETIC_SECRET: 'fixture',
    PATH: dirname(process.execPath), SystemRoot: process.env.SystemRoot, ORCA_CLI_COMMAND: process.execPath,
    CP4_FAKE_ORCA_DIR: tmp.root,
  } });
  children.push(child);
  return child;
}

// Commands on a single child's IPC channel are issued one at a time.
async function call(child: ChildProcess, op: string, target = '', marker = '') {
  const response = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
  child.send({ op, target, marker });
  const [result] = await response;
  if (result.error) throw Error(result.error);
  trace({ pid: child.pid, op, target, marker, result });
  return result;
}

function trace(event: unknown) {
  if (process.env.CP5A_TRACE) console.log(JSON.stringify(event));
}

async function shutdown(child: ChildProcess) {
  const [exit] = await Promise.all([
    once(child, 'exit', { signal: AbortSignal.timeout(10_000) }),
    call(child, 'shutdown'),
  ]);
  expect(exit).toEqual([0, null]);
  trace({ exited: child.pid, code: child.exitCode });
}

function paths(profile: string) { return resolveAppPaths({ rootDir: tmp.profile, profile }); }

async function expectHolder(profile: string, appId: string, pid: number) {
  const p = paths(profile);
  const matches = readAndPrune(p.userRegistryFile).filter(e => e.profileName === profile);
  expect(matches).toHaveLength(1);
  const entry = matches[0];
  const [profileLock, appLock] = await Promise.all([checkRuntimeLock(p.profileLockFile), checkRuntimeLock(p.appLockFile(appId))]);
  expect(entry).toMatchObject({ profileName: profile, agentKind: profile, pid, appId, botName: 'bot-' + appId });
  expect(profileLock).toMatchObject({ locked: true, meta: { kind: 'profile', profile, agentKind: profile, pid } });
  expect(appLock).toMatchObject({ locked: true, meta: { kind: 'app', profile, agentKind: profile, pid, appId } });
  const holder = { registry: entry, profileLock: profileLock.meta, appLock: appLock.meta };
  trace(holder);
  return holder;
}

async function lines<T>(name: string): Promise<T[]> {
  const file = await readFile(join(tmp.root, name), 'utf8');
  return file.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

interface Receipt { pid: number; appId: string; replyTo: string; text: string; messageId: string }
async function exchange(child: ChildProcess, appId: string, marker: string, text: string) {
  await call(child, 'message', appId, marker);
  const replyTo = 'om_' + marker;
  const expected = { pid: child.pid, appId, replyTo, text, messageId: 'receipt_' + replyTo };
  await expect.poll(async () => (await lines<Receipt>('outbox.jsonl')).filter(r => r.replyTo === replyTo),
    { timeout: 10_000 }).toEqual([expected]);
  trace({ marker, receipt: expected });
  return expected;
}

it('rolls back an app conflict while the losing process stays alive', async () => {
  await configure(codexApp);
  const holder = launch(), contender = launch(), third = launch();
  expect(new Set([holder.pid, contender.pid, third.pid]).size).toBe(3);
  await call(holder, 'start', 'codex');
  const original = await expectHolder('codex', codexApp, holder.pid!);
  const first = await call(contender, 'start', 'orca');
  const ownRetry = await call(contender, 'start', 'orca');
  const independentRetry = await call(third, 'start', 'orca');
  const lockAfterConflict = await checkRuntimeLock(paths('orca').profileLockFile);
  trace({ lockAfterConflict });
  const appConflict = { kind: 'app', holder: { profile: 'codex', pid: holder.pid, appId: codexApp } };
  expect(first).toMatchObject(appConflict);
  expect(ownRetry).toMatchObject(appConflict);
  expect(independentRetry).toMatchObject(appConflict);
  expect(lockAfterConflict).toEqual({ locked: false });
  expect(await expectHolder('codex', codexApp, holder.pid!)).toEqual(original);

  // Repair only the configuration. The original contender can start in place.
  await configure(orcaApp);
  await call(contender, 'start', 'orca');
  const recovered = await expectHolder('orca', orcaApp, contender.pid!);
  expect(await call(third, 'start', 'orca')).toMatchObject({
    kind: 'profile', holder: { profile: 'orca', pid: contender.pid },
  });
  expect(await expectHolder('orca', orcaApp, contender.pid!)).toEqual(recovered);
  expect(await expectHolder('codex', codexApp, holder.pid!)).toEqual(original);
  await Promise.all([exchange(holder, codexApp, 'cp5-holder', 'codex:cp5-holder'),
    exchange(contender, orcaApp, 'cp5-contender', 'ACK-A')]);
  await shutdown(contender);
  await call(third, 'start', 'orca');
  await expectHolder('orca', orcaApp, third.pid!);
  await shutdown(third);
  await shutdown(holder);
}, 40_000);

it('routes only to the bound backend through isolated process restarts', async () => {
  await configure(orcaApp);
  const codex = launch(true), orca = launch(true);
  expect(codex.pid).not.toBe(orca.pid);
  const p = paths('codex');
  await mkdir(p.registryDir, { recursive: true });
  await writeFile(join(tmp.root, 'registry-contention'), '');
  const release = await lockfile.lock(p.userRegistryFile, { realpath: false });
  const starts = Promise.allSettled([call(codex, 'start', 'codex'), call(orca, 'start', 'orca')]);
  try {
    await expect.poll(() => lines<number>('registry-contention').then(pids => [...new Set(pids)].sort()),
      { interval: 10, timeout: 5000 }).toEqual([codex.pid, orca.pid].sort());
    trace({ registryContention: [codex.pid, orca.pid] });
  } finally {
    await release();
  }
  for (const start of await starts) {
    if (start.status === 'rejected') throw start.reason;
    expect(start.value.online).toHaveLength(1);
  }
  const codexHolder = await expectHolder('codex', codexApp, codex.pid!);
  await expectHolder('orca', orcaApp, orca.pid!);
  const receipts = await Promise.all([
    exchange(codex, codexApp, 'cp5-first', 'codex:cp5-first'), exchange(orca, orcaApp, 'cp5-tokA', 'ACK-A'),
  ]);

  await shutdown(orca);
  await expectOffline('orca', orcaApp);
  expect(await expectHolder('codex', codexApp, codex.pid!)).toEqual(codexHolder);
  receipts.push(await exchange(codex, codexApp, 'cp5-gap', 'codex:cp5-gap'));
  const nextOrca = launch();
  expect(nextOrca.pid).not.toBe(orca.pid);
  await call(nextOrca, 'start', 'orca');
  const orcaHolder = await expectHolder('orca', orcaApp, nextOrca.pid!);
  receipts.push(await exchange(nextOrca, orcaApp, 'cp5-tokB', 'ACK-B'));
  receipts.push(await exchange(codex, codexApp, 'cp5-after', 'codex:cp5-after'));
  await shutdown(codex);
  await expectOffline('codex', codexApp);
  expect(await expectHolder('orca', orcaApp, nextOrca.pid!)).toEqual(orcaHolder);
  receipts.push(await exchange(nextOrca, orcaApp, 'cp5-reverse-gap', 'ACK-A'));
  const nextCodex = launch();
  expect(nextCodex.pid).not.toBe(codex.pid);
  await call(nextCodex, 'start', 'codex');
  await expectHolder('codex', codexApp, nextCodex.pid!);
  receipts.push(await exchange(nextCodex, codexApp, 'cp5-restored', 'codex:cp5-restored'));
  await shutdown(nextCodex);
  await shutdown(nextOrca);
  await expectOffline('codex', codexApp);
  await expectOffline('orca', orcaApp);

  const codexRuns = await lines<{ marker: string; profile: string }>('codex.jsonl');
  const orcaCalls = await lines<{ verb: string; session: string; prompt: string }>('calls.jsonl');
  const orcaInputs = orcaCalls.filter(c => c.verb === 'send').map(c => ({
    session: c.session, marker: c.prompt.match(/Question:\n([^\n]+)\nEnd of question\./)?.[1],
  }));
  expect(codexRuns.map(c => [c.profile, c.marker])).toEqual(
    ['cp5-first', 'cp5-gap', 'cp5-after', 'cp5-restored'].map(m => ['codex', m]));
  expect(orcaInputs).toEqual(['cp5-tokA', 'cp5-tokB', 'cp5-reverse-gap'].map(marker => ({ session, marker })));
  const outbox = await lines<Receipt>('outbox.jsonl');
  expect(outbox).toHaveLength(receipts.length);
  expect(outbox).toEqual(expect.arrayContaining(receipts));
  trace({ codexRuns, orcaInputs, outbox });
}, 60_000);

async function expectOffline(profile: string, appId: string) {
  const p = paths(profile);
  expect(readAndPrune(p.userRegistryFile).map(e => e.profileName)).not.toContain(profile);
  expect(await checkRuntimeLock(p.profileLockFile)).toEqual({ locked: false });
  expect(await checkRuntimeLock(p.appLockFile(appId))).toEqual({ locked: false });
}
