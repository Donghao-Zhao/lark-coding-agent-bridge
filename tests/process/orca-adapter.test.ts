import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'tsup';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

let out: string;
let dir: string;
let session: string;
const content = '  final\nanswer ';
beforeAll(async () => {
  out = await mkdtemp(join(process.cwd(), 'node_modules', '.orca-adapter-test-'));
  await build({ entry: { caller: 'tests/fixtures/orca-adapter-caller.ts' }, config: false,
    outDir: out, format: ['esm'], outExtension: () => ({ js: '.mjs' }), silent: true });
});
afterAll(() => rm(out, { recursive: true, force: true }));
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orca-adapter-'));
  session = 'orca_session_id:' + randomUUID();
  await copyFile('tests/fixtures/orca-ask-agent.cjs', join(dir, 'history.cjs'));
  await copyFile('tests/fixtures/orca-adapter-agent.cjs', join(dir, 'agent'));
  await writeFile(join(dir, 'calls.jsonl'), '');
  await scenario('normal');
});
afterEach(() => rm(dir, { recursive: true, force: true }));
async function scenario(name: string) {
  await writeFile(join(dir, 'case.json'), JSON.stringify({ scenario: name, session, answer: content,
    history: [{ kind: 'message', role: 'assistant', text: 'prior turn' }] }));
}
async function file(name: string) { return JSON.parse(await readFile(join(dir, name), 'utf8')); }
async function calls() {
  return (await readFile(join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as { verb: string; args: string[] });
}
function run(mode = 'new', phase = '', target = session) {
  return new Promise<{ code: number | string | undefined; events: any[]; stderr: string }>(resolve => {
    execFile(process.execPath, [join(out, 'caller.mjs'), mode, phase, target],
      { cwd: dir, timeout: 10_000, env: { ...process.env, HOME: dir, USERPROFILE: dir,
        LARK_CHANNEL_HOME: join(dir, randomUUID()), ORCA_CLI_COMMAND: process.execPath } },
      (err, stdout, stderr) => resolve({ code: err ? err.code ?? undefined : 0, stderr,
        events: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }));
  });
}
const success = [{ type: 'final_text', content }, { type: 'done', terminationReason: 'normal' }];
const error = (disposition: string, reason = 'failed') =>
  [expect.objectContaining({ type: 'error', terminationReason: reason, orcaDisposition: disposition })];
async function untilExists(name: string) {
  await expect.poll(() => access(join(dir, name)).then(() => true, () => false),
    { timeout: 3_000 }).toBe(true);
}
it.each(['prepared', 'accepted'])('awaits durable %s before the next external call', async name => {
  const first = run('new', name + '-hold');
  try {
    await untilExists(name + '.json');
    expect((await calls()).map(x => x.verb)).toEqual(name === 'prepared' ? ['read'] : ['read', 'send']);
    const prepared = await file('prepared.json');
    expect(prepared).toMatchObject({ version: 1, session, runtimeId: 'fixture-local-runtime',
      dispatchToken: 'fixture-inbound-A', baseline: { entries: [{ text: 'prior turn' }], limited: false } });
  } finally { await writeFile(join(dir, 'callback-release'), ''); }
  expect((await first).events).toEqual(success);
  const accepted = await file('accepted.json');
  expect(accepted.prompt).toBe((await file('receipt.json')).text);
  expect(accepted.requestId).toBe((await file('receipt.json')).requestId);
});
it.each(['prepared', 'accepted'])('fails closed on %s persistence error', async name => {
  const result = await run('new', name + '-fail');
  expect(result.events).toEqual(error(name === 'prepared' ? 'not_sent' : 'reconcile'));
  expect(JSON.stringify(result)).not.toContain('private ledger contents');
  expect((await calls()).map(x => x.verb)).toEqual(name === 'prepared' ? ['read'] : ['read', 'send']);
  if (name === 'accepted') expect((await run()).events).toEqual(error('reconcile'));
});
it.each(['new', 'resume'])('awaits verified confirmation in %s mode before releasing Home or yielding text', async mode => {
  if (mode === 'resume') expect((await run('new', 'accepted-crash')).code).toBe(44);
  let settled = false;
  const first = run(mode, 'verified-hold').then(r => { settled = true; return r; });
  try {
    await untilExists('verified.json');
    const accepted = await file('accepted.json');
    expect(await file('verified.json')).toEqual({ text: content, requestId: accepted.requestId,
      orcaSessionId: accepted.orcaSessionId });
    expect((await run()).events).toEqual(error('target_busy'));
    expect(settled).toBe(false);
    await expect(access(join(dir, 'emitted-verified-hold'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await calls()).filter(c => c.verb === 'send')).toHaveLength(1);
  } finally { await writeFile(join(dir, 'callback-release'), ''); }
  expect((await first).events).toEqual(success);
});
it('waits for pending confirmation on abort, fences concurrent B and suppresses late success', async () => {
  let settled = false;
  const first = run('new', 'verified-hold').then(r => { settled = true; return r; });
  try {
    await untilExists('verified.json');
    await writeFile(join(dir, 'stop'), '');
    expect((await run()).events).toEqual(error('target_busy'));
    expect(settled).toBe(false);
    await expect(access(join(dir, 'emitted-verified-hold'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await writeFile(join(dir, 'callback-release'), ''); }
  expect((await first).events).toEqual(error('resume_wait', 'interrupted'));
});
it.each(['verified-fail', 'verified-before-crash', 'verified-crash'])(
  'fences fresh work across %s and never resends', async phase => {
    const result = await run('new', phase);
    if (phase.endsWith('crash')) expect(result.code).toBe(44);
    else expect(result.events).toEqual(error('resume_wait'));
    const accepted = await file('accepted.json');
    expect((await run()).events).toEqual(error('reconcile'));
    if (phase === 'verified-crash') {
      expect(await file('verified.json')).toEqual({ text: content, requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId });
    } else {
      // The CP3 fake appends a tail each time it reads; restore its original
      // stored history so the repeated read observes the SAME unchanged turn.
      await rm(join(dir, 'history.json'));
      expect((await run('resume')).events).toEqual(success);
    }
    expect((await calls()).filter(c => c.verb === 'send')).toHaveLength(1);
  });
it('keeps a prepared-only message fenced after an actual send and crash before receipt persistence', async () => {
  expect((await run('new', 'accepted-before-crash')).code).toBe(44);
  expect((await file('prepared.json')).nonce).toBeTruthy();
  await expect(file('accepted.json')).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await run()).events).toEqual(error('reconcile'));
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send']);
});
it('clears only the matching committed answer of a dead Home owner and admits B', async () => {
  expect((await run('new', 'verified-crash')).code).toBe(44);
  const before = await calls();
  const verified = await file('verified.json');
  const accepted = await file('accepted.json');
  await writeFile(join(dir, 'verified.json'), JSON.stringify({ ...verified, text: 'different' }));
  expect((await run('cleanup')).events).toEqual(['unmatched']);
  await writeFile(join(dir, 'verified.json'), JSON.stringify(verified));
  await writeFile(join(dir, 'accepted.json'), JSON.stringify({ ...accepted, dispatchToken: 'other' }));
  expect((await run('cleanup')).events).toEqual(['unmatched']);
  await writeFile(join(dir, 'accepted.json'), JSON.stringify(accepted));
  expect((await run('cleanup')).events).toEqual(['cleared']);
  expect((await run('cleanup')).events).toEqual(['absent']);
  expect(await calls()).toEqual(before);
  expect((await run()).events).toEqual(success);
});
it('clears the dead owner from a reopened ledger answer carrying verifiedAt before B runs', async () => {
  expect((await run('new', 'verified-crash')).code).toBe(44);
  const before = await calls();
  expect(before.map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read']);
  const answer = { ...await file('verified.json'), verifiedAt: Date.now() };
  await writeFile(join(dir, 'verified.json'), JSON.stringify({ ...answer, requestId: randomUUID() }));
  expect((await run('cleanup')).events).toEqual(['unmatched']);
  await writeFile(join(dir, 'verified.json'), JSON.stringify({ ...answer, orcaSessionId: 'different-home' }));
  expect((await run('cleanup')).events).toEqual(['unmatched']);
  await writeFile(join(dir, 'verified.json'), JSON.stringify(answer));
  expect((await run('cleanup')).events).toEqual(['cleared']);
  expect(await calls()).toEqual(before);
  expect((await run()).events).toEqual(success);
  expect((await calls()).slice(before.length).map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read']);
});
it('never lets a delayed competing cleaner remove a replacement Home lease', async () => {
  expect((await run('new', 'verified-crash')).code).toBe(44);
  const delayed = run('cleanup', 'observe-hold');
  await untilExists('cleanup-observed');
  expect((await run('cleanup')).events).toEqual(['cleared']);
  await rm(join(dir, 'accepted.json'));
  const newer = run('new', 'accepted-hold');
  try {
    await untilExists('accepted.json');
    await writeFile(join(dir, 'continue-cleanup'), '');
    expect((await delayed).events).toEqual(['unmatched']);
    expect((await run()).events).toEqual(error('target_busy'));
  } finally { await writeFile(join(dir, 'callback-release'), ''); }
  expect((await newer).events).toEqual(success);
});
it('cannot clear an accepted-only fence or a live owner waiting for verification', async () => {
  expect((await run('new', 'verified-before-crash')).code).toBe(44);
  expect((await run('cleanup')).events).toEqual(['unmatched']);
  await rm(join(dir, 'history.json'));
  const recovery = run('resume', 'verified-hold');
  try {
    await untilExists('verified.json');
    expect((await run('cleanup')).events).toEqual(['busy']);
    expect((await run()).events).toEqual(error('target_busy'));
  } finally { await writeFile(join(dir, 'callback-release'), ''); }
  expect((await recovery).events).toEqual(success);
});
it('quarantines an unresolved ownerless CP3 lock without mutating it', async () => {
  const parent = join(dir, '.lark-channel', 'registry', 'locks', 'orca-ask');
  const lock = join(parent, session.slice('orca_session_id:'.length) + '.lock');
  await mkdir(lock, { recursive: true });
  expect((await run()).events).toEqual(error('reconcile'));
  await access(lock);
  expect(await calls()).toEqual([]);
});
it('grants only one live wait to simultaneous contenders for a dead owner', async () => {
  expect((await run('new', 'accepted-crash')).code).toBe(44);
  await scenario('hold');
  const attempts = [run('resume'), run('resume')];
  try {
    const loser = await Promise.race(attempts);
    expect(loser.events).toEqual(error('target_busy'));
    await untilExists('waiting');
  } finally { await writeFile(join(dir, 'resume'), ''); }
  expect((await Promise.all(attempts)).filter(r => r.events[0]?.type === 'final_text')).toHaveLength(1);
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send', 'wait', 'read']);
});
it('holds exclusion during a delayed final read and suppresses a cancelled answer', async () => {
  await scenario('hold read');
  const first = run('new', 'abort');
  await untilExists('reading');
  expect((await run()).events).toEqual(error('target_busy'));
  await writeFile(join(dir, 'stop'), '');
  expect((await first).events).toEqual(error('resume_wait', 'interrupted'));
  expect((await calls()).filter(x => x.verb === 'send')).toHaveLength(1);
});
it.each(['malformed', 'contradictory'])('rejects a %s nested Orca receipt before waiting', async condition => {
  await scenario('chat ' + condition);
  expect((await run()).events).toEqual(error('reconcile'));
  await expect(file('accepted.json')).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await calls()).map(x => x.verb)).toEqual(['read', 'send']);
});
it.each(['missing close', 'empty after history', 'limited after history'])(
  'records definitive success but fails terminally after bounded %s answer reads', async historyScenario => {
    await scenario(historyScenario);
    expect((await run('new')).events).toEqual(error('terminal'));
    const accepted = await file('accepted.json');
    expect(await file('answer-terminal.json')).toMatchObject({ status: 'done', turn: 'own', outcome: 'success',
      requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId, runtimeId: accepted.runtimeId });
    expect(await readFile(join(dir, 'answer-home-proof.json'), 'utf8')).toBe('persisted');
    const before = await calls();
    expect(before.map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read', 'read', 'read']);
    expect(before.filter(c => c.verb === 'send')).toHaveLength(1);
    expect((await run('resume')).events).toEqual(error('resume_wait'));
    expect(await calls()).toEqual(before);
  });

it('keeps the proven own-success terminal when the local deadline expires on answer reads', async () => {
  await scenario('read deadline');
  expect((await run('new', 'read-deadline')).events).toEqual(error('terminal'));
  const accepted = await file('accepted.json');
  expect(await file('answer-terminal.json')).toMatchObject({ status: 'done', turn: 'own', outcome: 'success',
    requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId, runtimeId: accepted.runtimeId });
  expect(await readFile(join(dir, 'answer-home-proof.json'), 'utf8')).toBe('persisted');
  const log = await calls();
  expect(log.map(c => c.verb)).toEqual(['read', 'send', 'wait', 'read', 'read', 'read']);
  expect(log.filter(c => c.verb === 'wait').map(c => c.args[0])).toEqual([accepted.requestId]);
  expect(log.filter(c => c.verb === 'send')).toHaveLength(1);
});

it.each(['answer-terminal-before-home-crash', 'answer-terminal-after-home-crash'] as const)(
  'recovers the exact accepted Home after process death at %s', async phase => {
    await scenario('missing close');
    expect((await run('new', phase)).code).toBe(44);
    const accepted = await file('accepted.json');
    const before = await calls();
    expect(before.filter(c => c.verb === 'send')).toHaveLength(1);
    expect(before.filter(c => c.verb === 'wait').map(c => c.args[0])).toEqual([accepted.requestId]);
    if (phase.endsWith('after-home-crash')) await readFile(join(dir, 'answer-home-proof.json'), 'utf8');
    else await expect(access(join(dir, 'answer-home-proof.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await run('resume')).events).toEqual(error('terminal'));
    const after = await calls();
    expect(after.filter(c => c.verb === 'send')).toHaveLength(1);
    expect(after.filter(c => c.verb === 'wait').map(c => c.args[0])).toEqual([accepted.requestId, accepted.requestId]);
    expect(after.filter(c => c.verb === 'read')).toHaveLength(7);
    await readFile(join(dir, 'answer-home-proof.json'), 'utf8');
  });
it('persists the authentic optional nested ownership evidence through restart', async () => {
  await scenario('chat genuine');
  expect((await run('new', 'accepted-crash')).code).toBe(44);
  expect((await file('accepted.json')).chat).toEqual({ sessionId: 'fixture-internal-home', operationId: 'fixture-op',
    fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), commandFingerprint: 'fixture-command', epoch: 'fixture-epoch', fence: 1 });
  expect((await run('resume')).events).toEqual(success);
});
it('fences a process crash in the pre-send interval', async () => {
  expect((await run('new', 'prepared-crash')).code).toBe(44);
  expect((await run()).events).toEqual(error('reconcile'));
  expect((await calls()).map(x => x.verb)).toEqual(['read']);
});
it('resumes on a new process only after acceptance and excludes competing recovery', async () => {
  expect((await run('new', 'accepted-crash')).code).toBe(44);
  const accepted = await file('accepted.json');
  await scenario('hold');
  const first = run('resume');
  try {
    await untilExists('waiting');
    expect((await run('resume')).events).toEqual(error('target_busy'));
    expect((await run()).events).toEqual(error('target_busy'));
  } finally { await writeFile(join(dir, 'resume'), ''); }
  expect((await first).events).toEqual(success);
  const log = await calls();
  expect(log.map(x => x.verb)).toEqual(['read', 'send', 'wait', 'read']);
  expect(log[2]!.args[0]).toBe(accepted.requestId);
});
it('does not reopen a retired Home for a stale accepted snapshot', async () => {
  expect((await run()).events).toEqual(success);
  const before = await calls();
  const lease = join(dir, '.lark-channel', 'registry', 'locks', 'orca-ask', session.slice('orca_session_id:'.length) + '.lock');
  await expect(lstat(lease)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await run('resume')).events).toEqual(error('resume_wait'));
  await expect(lstat(lease)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await calls()).toEqual(before);
});
it.each(['requestId', 'runtimeId', 'prompt', 'nonce', 'dispatchToken', 'baseline', 'chat', 'session'])(
  'refuses contradictory stored %s before touching the original request', async field => {
    expect((await run('new', 'accepted-crash')).code).toBe(44);
    const accepted = await file('accepted.json');
    accepted[field] = field === 'requestId' || field === 'nonce' ? randomUUID() : 'other';
    await writeFile(join(dir, 'accepted.json'), JSON.stringify(accepted));
    expect((await run('resume')).events).toEqual(error('reconcile'));
    expect((await calls()).map(x => x.verb)).toEqual(['read', 'send']);
  });
it.each(['stop', 'abort'])('%s interrupts local wait, fences new sends and allows the original wait', async method => {
  await scenario('hold');
  const first = run('new', method);
  await untilExists('waiting');
  await writeFile(join(dir, 'stop'), '');
  expect((await first).events).toEqual(error('resume_wait', 'interrupted'));
  expect((await run()).events).toEqual(error('reconcile'));
  await scenario('normal');
  expect((await run('resume')).events).toEqual(success);
  expect((await calls()).filter(c => c.verb === 'send')).toHaveLength(1);
});
it('reports pre-send abort and accepted wait timeout truthfully', async () => {
  expect((await run('new', 'preabort')).events).toEqual(error('not_sent', 'interrupted'));
  expect(await calls()).toEqual([]);
  await scenario('hold');
  expect((await run('new', 'deadline')).events).toEqual(error('resume_wait', 'timeout'));
});
