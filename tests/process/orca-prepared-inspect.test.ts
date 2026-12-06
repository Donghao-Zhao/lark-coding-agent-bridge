import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, lstat, mkdtemp, mkdir, readFile, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { build } from 'tsup';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { writeFileAtomic } from '../../src/platform/atomic-write';
import type { OrcaPrepared } from '../../src/agent/orca/checkpoint';

let out: string;
let dir: string;
let prepared: OrcaPrepared;
let lock: string;
const probes = new Set<ChildProcess>();
beforeAll(async () => {
  out = await mkdtemp(join(process.cwd(), 'node_modules', '.orca-prepared-inspect-'));
  await build({ entry: { probe: 'tests/fixtures/orca-prepared-inspect.ts' }, config: false,
    outDir: out, format: ['esm'], outExtension: () => ({ js: '.mjs' }), silent: true });
});
afterAll(() => rm(out, { recursive: true, force: true }));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orca-prepared-inspect-'));
  const id = randomUUID();
  const nonce = randomUUID();
  prepared = { version: 1, session: 'orca_session_id:' + id, nonce, dispatchToken: 'synthetic-message', runtimeId: 'synthetic-runtime',
    prompt: ['Answer the question below. In your final reply put these exact markers on the first and last lines.',
      'Put only your answer between the markers. Use no outer code fence or tools.', '[bridge-reply ' + nonce + ']',
      '[/bridge-reply ' + nonce + ']', 'Question:', 'fixture', 'End of question.'].join('\n'),
    baseline: { entries: [{ kind: 'message', role: 'assistant', text: 'prior' }], limited: false } };
  lock = join(dir, '.lark-channel', 'registry', 'locks', 'orca-ask', id + '.lock');
  await writeFile(join(dir, 'prepared.json'), JSON.stringify(prepared));
  // A real attempt to use the configured fake executable would add an entry.
  await writeFile(join(dir, 'agent'), "require('node:fs').appendFileSync('orca-calls', 'called\\n');process.exit(9)");
  await writeFile(join(dir, 'orca-calls'), '');
});
afterEach(async () => {
  // A failed assertion can leave an owner or barrier probe holding this cwd.
  await Promise.all([...probes].map(async proc => {
    const closed = once(proc, 'close');
    proc.kill('SIGKILL');
    await closed;
  }));
  try { expect(await readFile(join(dir, 'orca-calls'), 'utf8')).toBe(''); }
  finally { await rm(dir, { recursive: true, force: true }); }
});
function child(mode: string, name = '') {
  return new Promise<{ code: number | string | undefined; value?: string; diagnostic: string }>(resolve => {
    const proc = execFile(process.execPath, [join(out, 'probe.mjs'), mode, name], { cwd: dir, timeout: 10_000,
      env: { ...process.env, HOME: dir, USERPROFILE: dir, LARK_CHANNEL_HOME: join(dir, 'profile'), ORCA_CLI_COMMAND: process.execPath } },
    (err, stdout, diagnostic) => resolve({ code: err ? err.code ?? undefined : 0, diagnostic,
      value: stdout.trim() ? JSON.parse(stdout) : undefined }));
    probes.add(proc);
    proc.once('close', () => probes.delete(proc));
  });
}
async function inspect(name = '') {
  const result = await child('inspect', name);
  expect(result.code, result.diagnostic).toBe(0);
  return result.value;
}
async function waitFile(name: string) {
  await expect.poll(() => access(join(dir, name)).then(() => true, () => false), { timeout: 3000 }).toBe(true);
}
function command(name: string, action: string) { return writeFileAtomic(join(dir, 'command-' + name), action); }

it('distinguishes a live owner process and its confirmed exit without changing its lease', async () => {
  const first = child('own', 'A');
  await waitFile('held-A');
  const lease = await readlink(lock);
  const signatures = () => Promise.all([lock, lease, join(lease, 'nonce'), join(lease, 'owner-0')].map(async path => {
    const s = await lstat(path, { bigint: true });
    return [s.ino, s.mode, s.size, s.ctimeNs, s.mtimeNs];
  }));
  const before = await signatures();
  try { expect(await inspect()).toBe('live'); }
  finally { await command('A', 'crash'); }
  expect((await first).code).toBe(44);
  expect(await inspect()).toBe('orphaned');
  expect(await readlink(lock)).toBe(lease);
  expect(await signatures()).toEqual(before);
  expect((await readdir(lease)).sort()).toEqual(['nonce', 'owner-0']);
});

it('recognizes explicit relinquishment by a still-live PID and follows its published successor', async () => {
  const first = child('seed-recovery', 'A');
  await waitFile('held-A');
  await command('A', 'relinquish');
  await waitFile('idle-A');
  try {
    expect(await inspect()).toBe('orphaned');
    const next = child('recover', 'B');
    await waitFile('held-B');
    try { expect(await inspect()).toBe('live'); }
    finally { await command('B', 'crash'); }
    expect((await next).code).toBe(44);
    expect(await inspect()).toBe('orphaned');
  } finally { await writeFile(join(dir, 'exit-A'), ''); await first; }
});

it('inspects and releases a lease whose junction target ends in a directory separator', async () => {
  const owner = child('own', 'A');
  await waitFile('held-A');
  const target = await readlink(lock);
  // Windows junctions already expose this spelling. Exercise it on POSIX too.
  if (!target.endsWith(sep)) {
    await unlink(lock);
    await symlink(target + sep, lock, 'junction');
  }
  const state = await inspect();
  await command('A', 'release');
  const released = await owner;
  expect({ state, exitCode: released.code }).toEqual({ state: 'live', exitCode: 0 });
  await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('returns unknown when a successor arrives during inspection of its dead predecessor', async () => {
  const first = child('seed-recovery', 'A');
  await waitFile('held-A');
  await command('A', 'crash');
  expect((await first).code).toBe(44);
  const probe = child('inspect', 'barrier');
  await waitFile('inspector-sampled');
  const next = child('recover', 'B');
  try {
    await waitFile('held-B');
    await writeFile(join(dir, 'inspector-continue'), '');
    expect((await probe).value).toBe('unknown');
    expect(await inspect()).toBe('live');
  } finally { await command('B', 'release'); await next; }
});

it('returns unknown on public lease replacement even with the same nonce', async () => {
  const first = child('own', 'A');
  await waitFile('held-A');
  const old = await readlink(lock);
  const probe = child('inspect', 'barrier');
  await waitFile('inspector-sampled');
  await command('A', 'release');
  expect((await first).code).toBe(0);
  const next = child('own', 'B');
  try {
    await waitFile('held-B');
    const replacement = await readlink(lock);
    expect(replacement).not.toBe(old);
    await writeFile(join(dir, 'inspector-continue'), '');
    expect((await probe).value).toBe('unknown');
    expect(await readlink(lock)).toBe(replacement);
  } finally { await command('B', 'release'); await next; }
});

it('returns unknown without creating state on a missing Home', async () => {
  const before = (await readdir(dir)).sort();
  expect(await inspect()).toBe('unknown');
  expect((await readdir(dir)).sort()).toEqual(before);
});

it('returns unknown for an inconclusive PID probe and malformed or wrong-Home preparations', async () => {
  const first = child('own', 'A');
  await waitFile('held-A');
  try {
    expect(await inspect('pid-denied')).toBe('unknown');
    for (const patch of [{ version: 2 }, { session: 'orca_session_id:' + randomUUID() }, { session: '../wrong' },
      { dispatchToken: '' }, { runtimeId: null }, { prompt: '[bridge-reply ' + prepared.nonce + ']' },
      { baseline: { entries: [null], limited: false } }]) {
      await writeFile(join(dir, 'prepared.json'), JSON.stringify({ ...prepared, ...patch }));
      expect(await inspect()).toBe('unknown');
    }
  } finally { await command('A', 'release'); await first; }
});

it('fails closed on mismatched nonce, malformed pointers, chain gaps and unexpected file types', async () => {
  const first = child('own', 'A');
  await waitFile('held-A');
  await command('A', 'crash');
  await first;
  const lease = await readlink(lock);
  const owner = join(lease, 'owner-0');
  const pid = await readFile(owner, 'utf8');
  await writeFile(join(lease, 'nonce'), randomUUID());
  expect(await inspect()).toBe('unknown');
  await writeFile(join(lease, 'nonce'), prepared.nonce);
  for (const [name, contents] of [['owner-2', pid], ['owner-0', '00'], ['idle-0', 'maybe'], ['idle-4', 'released'],
    ['owner-01', pid]] as const) {
    await writeFile(join(lease, name), contents);
    expect(await inspect()).toBe('unknown');
    if (name === 'owner-0') await writeFile(owner, pid);
    else await rm(join(lease, name));
  }
  await mkdir(join(lease, 'owner-1'));
  expect(await inspect()).toBe('unknown');
  await rm(join(lease, 'owner-1'), { recursive: true });
  await symlink(owner, join(lease, 'owner-1'));
  expect(await inspect()).toBe('unknown');
});
