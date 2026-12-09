import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'tsup';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

const cwd = process.cwd();
const business = '--environment=remote\n \t" `echo x` $(echo x) & | ;  ';
const answer = '  固态\n\n\t第二行\r\n   ';
const history = [{ kind: 'message', role: 'user', text: 'previous question' },
  { kind: 'message', role: 'assistant', text: 'previous answer' }];
let dir: string;
let out: string;
let id: string;
const session = () => 'orca_session_id:' + id;

beforeAll(async () => {
  out = await mkdtemp(join(cwd, 'node_modules', '.bridge-orca-ask-'));
  await build({ entry: { bridge: 'src/cli/index.ts', ask: 'src/agent/orca/ask.ts' }, config: false, outDir: out, format: ['esm'],
    outExtension: () => ({ js: '.mjs' }), loader: { '.html': 'text' }, silent: true });
});
afterAll(() => rm(out, { recursive: true, force: true }));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-orca-ask-'));
  id = randomUUID();
  await copyFile(join(cwd, 'tests/fixtures/orca-ask-agent.cjs'), join(dir, 'agent'));
  await writeFile(join(dir, 'calls.jsonl'), '');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function setup(scenario: string, entries: Record<string, unknown>[] = history) {
  await writeFile(join(dir, 'case.json'), JSON.stringify({ scenario, answer, history: entries, session: session() }));
}
function run(args = ['--session', session(), '--text', business], channelHome = 'bridge-state', cli = process.execPath) {
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LARK_CHANNEL_HOME: join(dir, channelHome),
    ORCA_CLI_COMMAND: cli, ORCA_ENVIRONMENT: 'other-host' };
  return new Promise<{ code: number | string | undefined; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [join(out, 'bridge.mjs'), 'orca-ask', ...args],
      { cwd: dir, env, encoding: 'utf8', timeout: 10_000 }, (error, stdout, stderr) => {
        resolve({ code: error ? error.code ?? undefined : 0, stdout, stderr });
      });
  });
}
async function calls(): Promise<{ verb: string; args: string[] }[]> {
  const log = await readFile(join(dir, 'calls.jsonl'), 'utf8');
  return log.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function expectRefusal(result: Awaited<ReturnType<typeof run>>) {
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).not.toContain(business);
  expect(result.stderr).not.toContain(answer);
  expect(result.stderr).not.toContain('synthetic private child diagnostic');
  expect(result.stdout + result.stderr).not.toContain('SYNTHETIC_TOOL_INPUT_SENTINEL');
  expect(result.stdout + result.stderr).not.toContain('SYNTHETIC_TOOL_OUTPUT_SENTINEL');
}

function homeLockExists() {
  return access(join(dir, '.lark-channel', 'registry', 'locks', 'orca-ask', id + '.lock'))
    .then(() => true, () => false);
}

async function runDirect() {
  const script = join(dir, 'ask-direct.mjs');
  await writeFile(script, [
    "import { pathToFileURL } from 'node:url';",
    'const { askOrcaText } = await import(pathToFileURL(process.env.ORCA_ASK_BUNDLE).href);',
    'const [session, text] = process.argv.slice(2);',
    "try { await askOrcaText(session, text); process.stdout.write(JSON.stringify({ disposition: 'answered' })); }",
    "catch (error) { process.stdout.write(JSON.stringify({ disposition: error?.disposition ?? 'unknown' })); process.exitCode = 1; }",
  ].join('\n'));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, LARK_CHANNEL_HOME: join(dir, 'bridge-state'),
    ORCA_CLI_COMMAND: process.execPath, ORCA_ENVIRONMENT: 'other-host', ORCA_ASK_BUNDLE: join(out, 'ask.mjs') };
  return new Promise<{ code: number | string | undefined; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [script, session(), business], { cwd: dir, env, encoding: 'utf8', timeout: 10_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code ?? undefined : 0, stdout, stderr }));
  });
}

it('returns the full answer twice for identical input, independently binding each send and its wait', async () => {
  await setup('normal');
  const nonces: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const result = await run();
    expect(result.code).toBe(0);
    const receipt = JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'));
    expect(JSON.parse(result.stdout)).toEqual({ answer, requestId: receipt.requestId, orcaSessionId: id });
    const last = (await calls()).slice(-4);
    expect(last.map(x => x.verb)).toEqual(['read', 'send', 'wait', 'read']);
    expect(last[2]?.args[0]).toBe(receipt.requestId);
    const textArg = last[1]?.args.find(arg => arg.startsWith('--text='));
    expect(textArg).toContain(business);
    const nonce = textArg?.match(/\[bridge-reply ([0-9a-f-]{36})\]/)?.[1];
    expect(nonce).toBeTruthy();
    nonces.push(nonce!);
    ids.push(receipt.requestId);
  }
  expect(new Set(nonces).size).toBe(2);
  expect(new Set(ids).size).toBe(2);
});

it('accepts the production-shaped 52-entry history with one completed shell tool in the same turn', async () => {
  const baseline = Array.from({ length: 52 }, (_, i) => ({
    kind: 'message', role: i % 2 === 0 ? 'user' : 'assistant', text: 'saved history ' + i,
  }));
  await setup('production shell tool', baseline);
  const result = await run();
  const receipt = JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'));
  const observed = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'));
  const nonce = receipt.text.match(/\[bridge-reply ([a-f0-9-]{36})\]/)?.[1];
  expect(baseline).toHaveLength(52);
  expect(observed).toHaveLength(55);
  expect(observed.slice(0, 52)).toEqual(baseline);
  expect(observed[52]).toEqual({ kind: 'message', role: 'user', text: receipt.text });
  expect(observed[53]).toEqual({ kind: 'tool', name: 'shell', state: 'completed' });
  expect(observed[54]).toEqual({ kind: 'message', role: 'assistant',
    text: '[bridge-reply ' + nonce + ']\n' + answer + '\n[/bridge-reply ' + nonce + ']' });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer + '\n\n工具 · shell 已完成（1 次）');
});

it('summarizes multiple completed tools in stable name order and counts repeats', async () => {
  await setup('multiple repeated tools');
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer + '\n\n工具 · apply\\_patch 已完成（1 次）；read 已完成（1 次）；shell 已完成（2 次）');
});

it('does not summarize or expose a completed tool from the immutable prior-turn baseline', async () => {
  const baseline = [history[0]!, { kind: 'tool', name: 'shell', state: 'completed',
    args: 'SYNTHETIC_OLD_COMMAND', result: 'SYNTHETIC_OLD_OUTPUT' }, history[1]!];
  await setup('normal', baseline);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer);
  expect(result.stdout).not.toContain('SYNTHETIC_OLD_');
});

it('preserves a 98-entry baseline at the exact 100-entry read limit when no tools ran', async () => {
  const baseline = Array.from({ length: 98 }, (_, i) => ({
    kind: 'message', role: i % 2 === 0 ? 'user' : 'assistant', text: 'full window ' + i,
  }));
  await setup('normal', baseline);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer);
  expect(JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'))).toHaveLength(100);
});

it('fails closed when a 98-entry baseline cannot survive the added tool in the full window', async () => {
  const baseline = Array.from({ length: 98 }, (_, i) => ({
    kind: 'message', role: i % 2 === 0 ? 'user' : 'assistant', text: 'full window ' + i,
  }));
  await setup('production shell tool', baseline);
  expectRefusal(await run());
  const observed = JSON.parse(await readFile(join(dir, 'history.json'), 'utf8'));
  expect(observed).toHaveLength(101);
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait', 'read']);
});

it('verifies the 97 retained baseline rows when a shell call fills the 100-entry read', async () => {
  const entries = Array.from({ length: 120 }, (_, i) => ({ ...history[i % 2]!, text: 'old ' + i }));
  await setup('production shell tool', entries);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer + '\n\n工具 · shell 已完成（1 次）');
});

it('rejects a changed retained baseline in the same full window', async () => {
  const entries = Array.from({ length: 120 }, (_, i) => ({ ...history[i % 2]!, text: 'old ' + i }));
  await setup('modified history with shell', entries);
  expectRefusal(await run());
});

it('uses the retained boundary even when read limited the old history', async () => {
  const entries = Array.from({ length: 120 }, (_, i) => ({ ...history[i % 2]!, text: 'old ' + i }));
  await setup('normal', entries);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer);
});

it('preserves the answer with explicit complete flags and a shortened entry confined to old history', async () => {
  await setup('valid false flags', [{ ...history[0]!, shortened: true }, history[1]!]);
  const result = await run();
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).answer).toBe(answer);
});

it.each(['late B', 'interposed', 'before own user', 'duplicate user', 'extra candidate', 'duplicate frame',
  'nested stale frame', 'wrong frame', 'trailing text', 'missing close', 'partial body', 'partial user',
  'edited user', 'no assistant', 'lost baseline', 'replaced baseline', 'replayed baseline', 'stale nonce',
  'pending approval', 'after working', 'read session', 'read runtime', 'absent meta', 'with tools', 'empty answer',
  'blank answer', 'pending tool', 'running tool', 'failed tool', 'unknown tool state', 'missing tool state',
  'malformed tool name', 'unsafe tool name', 'tool extra fields', 'tool input output', 'tool before user', 'tool after assistant',
  'too many tools', 'too many distinct tools',
])('withholds the answer on an ambiguous or incomplete read: %s', async scenario => {
  await setup(scenario);
  expectRefusal(await run());
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait', 'read']);
});

it.each(['terminal', 'wrong source', 'missing state', 'missing limited', 'invalid entries', 'invalid role'])(
  'rejects the %s baseline before sending', async scenario => {
    await setup(scenario);
    expectRefusal(await run());
    expect((await calls()).map(x => x.verb)).toEqual(['read']);
    await setup('normal');
    expect((await run()).code).toBe(0);
  });

it.each(['send runtime', 'send unknown', 'wait runtime', 'wait session', 'wait id',
  'fenced', 'unproven', 'permission', 'unknown outcome', 'unrecognized timeout', 'nonzero done'])(
  'requires a matching successful own wait: %s', async scenario => {
    await setup(scenario);
    expectRefusal(await run());
    const verbs = (await calls()).map(x => x.verb);
    expect(verbs).toEqual(scenario.startsWith('send ') ? ['read', 'send'] : ['read', 'send', 'wait']);
    expectRefusal(await run());
    expect((await calls()).map(x => x.verb)).toEqual(verbs);
  });

it.each(['shared'])(
  'withholds delivery and retains Home without exclusive own-success proof for %s', async scenario => {
    await setup(scenario);
    expectRefusal(await run());
    expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait']);
    await setup('normal');
    expectRefusal(await run());
    expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait']);
  });

it.each(['failure', 'cancellation', 'refused'])(
  'releases only this no-checkpoint ask Home with terminal disposition for %s', async scenario => {
    await setup(scenario);
    const result = await runDirect();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ disposition: 'terminal' });
    expect(result.stderr).toBe('');
    expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait']);
    expect(await homeLockExists()).toBe(false);
    expect((await calls()).filter(x => x.verb === 'send')).toHaveLength(1);
  });

it('releases the Home after a verified pre-admission Orca refusal', async () => {
  await setup('send refused');
  expectRefusal(await run());
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send']);
  await setup('normal');
  expect((await run()).code).toBe(0);
});

it.skipIf(process.platform === 'win32')('releases the Home if the send executable disappeared after read', async () => {
  await setup('missing CLI at send');
  const disposableCli = join(dir, 'orca');
  await symlink(process.execPath, disposableCli);
  expectRefusal(await run(undefined, undefined, disposableCli));
  expect((await calls()).map(x => x.verb)).toEqual(['read']);
  await setup('normal');
  expect((await run()).code).toBe(0);
});

it('continues a timed-out wait on its original request', async () => {
  await setup('timeout once');
  const result = await run();
  expect(result.code).toBe(0);
  const log = await calls();
  expect(log.map(x => x.verb)).toEqual(['read', 'send', 'wait', 'wait', 'read']);
  const { requestId } = JSON.parse(result.stdout);
  expect(log.filter(x => x.verb === 'wait').map(x => x.args[0])).toEqual([requestId, requestId]);
});

it('stops at the total deadline and fences even a fresh process from sending again', async () => {
  await setup('deadline');
  const result = await run(['--session', session(), '--text', business, '--timeout-ms', '1500']);
  expectRefusal(result);
  const log = await calls();
  const { requestId } = JSON.parse(await readFile(join(dir, 'receipt.json'), 'utf8'));
  expect(result.stderr).toContain(requestId);
  expect(log.filter(x => x.verb === 'wait').length).toBeGreaterThan(0);
  expect(log.filter(x => x.verb === 'wait').every(x => x.args[0] === requestId)).toBe(true);
  expect(log.filter(x => x.verb === 'send')).toHaveLength(1);
  expectRefusal(await run());
  expectRefusal(await run(['--session', session(), '--text', 'another question'], 'another-profile-root'));
  expect(await calls()).toEqual(log);
});

it('refuses a second CLI process while the first holds the same Home', async () => {
  await setup('hold');
  const first = run();
  try {
    await expect.poll(async () => access(join(dir, 'waiting')).then(() => true, () => false),
      { timeout: 2500 }).toBe(true);
    const second = await run(undefined, 'another-profile-root');
    expectRefusal(second);
    expect(second.stderr).toMatch(/busy|locked/i);
  } finally {
    await writeFile(join(dir, 'resume'), '');
    expect((await first).code).toBe(0);
  }
  expect((await calls()).filter(x => x.verb === 'send')).toHaveLength(1);
});

it('keeps global-looking text as data and parser errors private', async () => {
  await setup('normal');
  const result = await run(['--session', session(), '--text', '--version']);
  expect(JSON.parse(result.stdout).answer).toBe(answer);
  const invalid = await run(['--unknown=' + business, '--text', business]);
  expectRefusal(invalid);
  expect(invalid.stderr).not.toContain('--environment=remote');
  expectRefusal(await run(['--session', session(), '--text', business, '--timeout-ms=NaN']));
  expect((await calls()).filter(x => x.verb === 'send')).toHaveLength(1);
});
