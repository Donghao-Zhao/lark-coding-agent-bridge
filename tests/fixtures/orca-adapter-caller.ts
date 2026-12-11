import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { access, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileAtomic } from '../../src/platform/atomic-write';
import { createDefaultProfileConfig } from '../../src/config/profile-schema';
import { createRuntimeAgent } from '../../src/runtime/agent-runtime';
import { releaseVerifiedOrcaHome } from '../../src/agent/orca/checkpoint';
import type { OrcaAccepted, OrcaPrepared, OrcaRunCheckpoint, OrcaTerminal, OrcaVerified } from '../../src/agent/orca/checkpoint';

const [mode, phase, target] = process.argv.slice(2);
if (mode === 'cleanup') {
  const accepted = JSON.parse(await readFile('accepted.json', 'utf8'));
  const verified = await readFile('verified.json', 'utf8').then(JSON.parse, () => undefined);
  if (phase === 'observe-hold') {
    // Pause one cleaner AFTER its OS readlink observed A, until the other
    // cleaner removes A and a new writer is actively holding B's lease.
    const original = fs.readlink.bind(fs);
    let observed = false;
    fs.readlink = (async (...args: Parameters<typeof fs.readlink>) => {
      const result = await original(...args);
      if (!observed) {
        observed = true;
        await writeFile('cleanup-observed', '');
        while (!await access('continue-cleanup').then(() => true, () => false)) await delay(10);
      }
      return result;
    }) as typeof fs.readlink;
    syncBuiltinESMExports();
  }
  console.log(JSON.stringify(await releaseVerifiedOrcaHome(accepted, verified)));
  process.exit(0);
}
const config = createDefaultProfileConfig({ agentKind: 'orca',
  orca: { session: target!, timeoutMs: phase === 'deadline' ? 800 : phase === 'read-deadline' ? 1800 : 15_000 },
  accounts: { app: { id: 'fixture-app', secret: 'synthetic', tenant: 'feishu' } } });
const agent = createRuntimeAgent(config, { profileDir: process.env.LARK_CHANNEL_HOME! });
if (agent.id !== 'orca') throw new Error('wrong adapter');
const dispatchToken = 'fixture-inbound-A';
const prompt = '--id=another-home\nsynthetic question';
async function checkpoint(name: string, data: OrcaPrepared | OrcaAccepted | OrcaVerified | OrcaTerminal) {
  if (phase === name + '-before-crash') process.exit(44);
  if (phase === name + '-fail') throw new Error('private ledger contents');
  await writeFileAtomic(name + '.json', JSON.stringify(data), { mode: 0o600 });
  if (phase === name + '-crash') process.exit(44);
  if (phase === name + '-hold') {
    while (!await access('callback-release').then(() => true, () => false)) await delay(10);
  }
}
const control = new AbortController();
async function onVerified(answer: OrcaVerified) { await checkpoint('verified', answer); }
async function onAnswerUnverifiable(proof: OrcaTerminal, persistHomeProof: () => Promise<void>) {
  await writeFile('answer-terminal.json', JSON.stringify(proof));
  if (phase === 'answer-terminal-before-home-crash') process.exit(44);
  await persistHomeProof();
  await writeFile('answer-home-proof.json', 'persisted');
  if (phase === 'answer-terminal-after-home-crash') process.exit(44);
  return true;
}
const ctx: OrcaRunCheckpoint = mode === 'new'
  ? { mode, dispatchToken, onVerified, onAnswerUnverifiable,
    beforeSend: p => checkpoint('prepared', p), onAccepted: a => checkpoint('accepted', a) }
  : { mode: 'resume', dispatchToken, onVerified, onAnswerUnverifiable,
    accepted: JSON.parse(await readFile('accepted.json', 'utf8')) };
if (phase === 'preabort') control.abort();
const run = agent.run({ runId: 'fixture-run', prompt, orcaCheckpoint: ctx,
  signal: control.signal, model: 'untrusted-model', sessionId: 'untrusted-target' });
let timer: ReturnType<typeof setInterval> | undefined;
if (phase === 'stop' || phase === 'abort' || phase === 'verified-hold') {
  timer = setInterval(async () => {
    if (await access('stop').then(() => true, () => false)) {
      if (phase === 'stop') await run.stop();
      else control.abort();
    }
  }, 15);
}
try {
  for await (const e of run.events) {
    await writeFile('emitted-' + phase, e.type);
    console.log(JSON.stringify(e));
  }
} finally {
  clearInterval(timer);
}
