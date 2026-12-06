import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsup';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sendOrcaText } from '../../src/agent/orca/send';

const id = '3540ecf3-47c3-4876-b825-81bf5d6b3595';
const session = `orca_session_id:${id}`;
const requestId = 'c0dedbad-3e64-4c6b-b701-fa9ae409263a';
const receipt = { kind: 'chat', orcaSessionId: id, requestId, delivery: 'admitted_queued' };
const accepted = { ok: true, result: { status: 'accepted', receipt } };
const privateText = 'private message contents';
const privateDiagnostic = 'sensitive child diagnostic';
const cwd = process.cwd();
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bridge-orca-send-'));
  // Node runs the fixture named "agent" as the first argument of the fake Orca CLI.
  vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
  process.chdir(dir);
  await writeFile('calls.jsonl', '');
});

afterEach(async () => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function fakeCli(stdout: string, exitCode = 0, hang = false) {
  await writeFile('agent', `
    const fs = require('node:fs');
    fs.appendFileSync('calls.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
    process.stdout.write(${JSON.stringify(stdout)});
    process.stderr.write(${JSON.stringify(privateDiagnostic)});
    process.exitCode = ${exitCode};
    ${hang ? 'setInterval(() => {}, 1000);' : ''}
  `);
}

async function calls(): Promise<string[][]> {
  const log = await readFile(join(dir, 'calls.jsonl'), 'utf8');
  return log.trimEnd().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

it.each(['admitted_queued', 'admitted_submitted'])('returns the %s admission receipt', async delivery => {
  const expected = { status: 'accepted', receipt: { ...receipt, delivery } };
  await fakeCli(JSON.stringify({ id: 'rpc-id', ok: true, result: expected }));
  const text = '--now --environment=elsewhere --id=other\n中文 " ; $(echo shell) | &  ';
  await expect(sendOrcaText(session, text)).resolves.toEqual(expected);
  expect(await calls()).toEqual([['send', `--id=${session}`, `--text=${text}`, '--environment=local', '--json']]);
});

it('uses orca on PATH when no CLI is bound', async () => {
  await fakeCli(JSON.stringify(accepted));
  if (process.platform === 'win32') await copyFile(process.execPath, join(dir, 'orca.exe'));
  else await symlink(process.execPath, join(dir, 'orca'));
  vi.stubEnv('ORCA_CLI_COMMAND', undefined);
  vi.stubEnv('PATH', dir);
  await expect(sendOrcaText(session, 'hello')).resolves.toEqual(accepted.result);
  expect(await calls()).toHaveLength(1);
});

it('passes global-looking text through the compiled Commander entry', async () => {
  await fakeCli(JSON.stringify(accepted));
  process.chdir(cwd);
  // Build in isolation so a clean checkout and a stale dist/ exercise the same entry.
  const outDir = await mkdtemp(join(cwd, 'node_modules', '.bridge-orca-cli-'));
  try {
    await build({
      entry: { bridge: 'src/cli/index.ts' },
      config: false,
      outDir,
      format: ['esm'],
      outExtension: () => ({ js: '.mjs' }),
      loader: { '.html': 'text' },
      silent: true,
    });
    const run = (args: string[]) =>
      spawnSync(process.execPath, [join(outDir, 'bridge.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
    const texts = ['--version', '--help', '--environment=remote\n  --id=other  '];
    for (const text of texts) {
      const child = run(['orca-send', '--session', session, '--text', text]);
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual(accepted.result);
    }
    const invalid = run(['orca-send', '--text', privateText, `--unknown=${privateDiagnostic}`]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).not.toContain(privateText);
    expect(invalid.stderr).not.toContain(privateDiagnostic);
    expect(run(['unknown-command']).stderr).toMatch(/unknown command 'unknown-command'/);
    expect((await calls()).map(argv => argv[2])).toEqual(texts.map(text => `--text=${text}`));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}, process.platform === 'win32' ? 20_000 : undefined); // Includes a clean build and five CLI startups.

it.each([
  ['nonzero with accepted output', JSON.stringify(accepted), 1],
  ['host refusal', JSON.stringify({ ok: false, error: { code: 'agent_unknown', message: privateText } }), 1],
  ['false ok with receipt', JSON.stringify({ ...accepted, ok: false }), 0],
  ['wrong status', JSON.stringify({ ok: true, result: { status: 'done', receipt } }), 0],
  ['lost receipt', '', 0],
  ['invalid JSON', privateText, 0],
  ['missing receipt', '{"ok":true,"result":{"status":"accepted"}}', 0],
] as const)('fails once on %s without exposing child output', async (_label, stdout, code) => {
  await fakeCli(stdout, code);
  const sending = sendOrcaText(session, privateText);
  await expect(sending).rejects.toThrow(/Orca/);
  await expect(sending).rejects.not.toThrow(privateText);
  await expect(sending).rejects.not.toThrow(privateDiagnostic);
  expect(await calls()).toHaveLength(1);
});

it.each([
  { orcaSessionId: 'de096fb1-e159-4c70-93e4-2d1361b3efb1' },
  { kind: 'terminal' }, { delivery: 'done' }, { requestId: '' }, { requestId: 'invalid' }, { requestId: undefined },
])('rejects an invalid receipt even with an outer RPC ID', async overrides => {
  const result = { status: 'accepted', receipt: { ...receipt, ...overrides } };
  await fakeCli(JSON.stringify({ id: requestId, ok: true, result }));
  await expect(sendOrcaText(session, privateText)).rejects.toThrow(/receipt/i);
  expect(await calls()).toHaveLength(1);
});

it.each([undefined, privateText])('discards an invalid recovery ID and the outer RPC ID', async invalidId => {
  const error = { code: 'operation_unknown', message: privateText, data: { orchestrationRequestId: invalidId } };
  await fakeCli(JSON.stringify({ id: requestId, ok: false, error }), 1);
  const sending = sendOrcaText(session, privateText);
  await expect(sending).rejects.toThrow(/outcome unknown/i);
  await expect(sending).rejects.not.toThrow(requestId);
  await expect(sending).rejects.not.toThrow(privateText);
  expect(await calls()).toHaveLength(1);
});

it.each(['runtime_timeout', 'runtime_unavailable', 'operation_unknown'])('keeps only the request UUID on %s', async code => {
  const error = { code, message: privateText, data: { orchestrationRequestId: requestId } };
  await fakeCli(JSON.stringify({ ok: false, error }), 1);
  const sending = sendOrcaText(session, privateText);
  await expect(sending).rejects.toThrow(new RegExp(`unknown.*${requestId}`, 'i'));
  await expect(sending).rejects.not.toThrow(privateText);
  expect(await calls()).toHaveLength(1);
});

it('times out once even if the child already wrote an accepted receipt', async () => {
  await fakeCli(JSON.stringify(accepted), 0, true);
  await expect(sendOrcaText(session, privateText, 750)).rejects.toThrow(/timed out/i);
  expect(await calls()).toHaveLength(1);
});

it.each([
  '', id, 'active', 'Home', 'orca_session_id:', 'orca_session_id:with spaces',
  `orca_session_id:bot-group-member-${id}`, `orca_session_id:bot-group-thread-${id}`,
  `orca_session_id:term_${id}`, `orca_session_id:structworker_${id}`,
])('rejects target %j before spawning', async invalidSession => {
  await fakeCli(JSON.stringify(accepted));
  await expect(sendOrcaText(invalidSession, privateText)).rejects.toThrow(/session/i);
  expect(await calls()).toEqual([]);
});

it.each(['', 'a\0b'])('rejects unsendable text before spawning', async invalidText => {
  await fakeCli(JSON.stringify(accepted));
  await expect(sendOrcaText(session, invalidText)).rejects.toThrow(/text/i);
  expect(await calls()).toEqual([]);
});
