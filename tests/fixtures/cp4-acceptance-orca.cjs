#!/usr/bin/env node
// One local CLI invocation per process. Only the synthetic scenario directory is shared.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const dir = process.env.CP4_FAKE_ORCA_DIR;
const file = name => path.join(dir, name);
const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
function write(name, value) {
  const temp = file(name + '.' + process.pid);
  fs.writeFileSync(temp, JSON.stringify(value));
  fs.renameSync(temp, file(name));
}
const settings = read('scenario.json');
const scenario = process.env.CP4_FAKE_ORCA_SCENARIO || settings.scenario;
const runtimeId = settings.runtimeId || 'cp4-local-runtime';
const [command, verb, ...args] = process.argv.slice(2);
const flag = name => args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
const session = settings.session;
const orcaSessionId = session.slice('orca_session_id:'.length);

let recorded = false;
function record(details) {
  fs.appendFileSync(file('calls.jsonl'), JSON.stringify({ verb, ...details }) + '\n');
  recorded = true;
}
function emit(envelope, exitCode = 0, responseRuntimeId = runtimeId) {
  console.log(JSON.stringify({ ...envelope, _meta: { runtimeId: responseRuntimeId } }));
  process.exitCode = exitCode;
}
const ok = (result, code, responseRuntimeId) => emit({ ok: true, result }, code, responseRuntimeId);

async function main() {
  if (command !== 'agent' || !args.includes('--environment=local') || !args.includes('--json')) {
    throw Error('expected a JSON local agent command');
  }
  if (verb === 'read' && args[0] === session) {
    const entries = read('history.json');
    const limit = Number(flag('limit'));
    const calls = fs.existsSync(file('calls.jsonl')) ? fs.readFileSync(file('calls.jsonl'), 'utf8').trimEnd().split('\n')
      .filter(Boolean).map(line => JSON.parse(line)) : [];
    const afterWait = calls.some(call => call.verb === 'wait');
    record({ session, entries: entries.length, limit });
    const readRuntimeId = afterWait && scenario === 'post_wait_wrong_runtime' ? 'other-runtime' : runtimeId;
    const readHome = afterWait && scenario === 'post_wait_wrong_home' ? 'other-home' : orcaSessionId;
    const interrupted = fs.existsSync(file('interrupted-cli-read')) && entries.at(-1)?.role !== 'assistant';
    return ok({ kind: 'chat', source: 'chat', orcaSessionId: readHome, ...(!interrupted && { state: 'done' }),
      limited: entries.length > limit || entries.some(entry => entry.shortened === true), entries: entries.slice(-limit) },
    undefined, readRuntimeId);
  }
  if (verb === 'send' && flag('id') === session && flag('text')) {
    const requestId = randomUUID();
    const prompt = flag('text');
    record({ session, requestId, prompt });
    const receipts = read('receipts.json');
    receipts[requestId] = { requestId, prompt };
    write('receipts.json', receipts);
    if (scenario === 'send_unknown' || scenario === 'send_refused') {
      return emit({ ok: false, error: {
        code: scenario === 'send_refused' ? 'agent_unknown' : 'operation_unknown',
        message: 'synthetic send error',
      } }, 1);
    }
    let chat;
    if (scenario === 'thought_answer') {
      const sessionId = 'synthetic-structured-home';
      const payload = JSON.stringify({ fields: { body: { blocks: [{ text: prompt, type: 'text' }], kind: 'message', role: 'user' } },
        method: 'agentSession.send', sessionId });
      chat = { sessionId, operationId: 'agent-send-' + requestId, epoch: 'synthetic-epoch', fence: 2,
        fingerprint: createHash('sha256').update(payload).digest('hex'), commandFingerprint: 'a'.repeat(64) };
    }
    return ok({ status: 'accepted', receipt: { kind: 'chat', requestId, orcaSessionId,
      delivery: 'admitted_submitted', ...(chat && { chat }) } });
  }
  if (verb === 'wait') {
    const requestId = args[0];
    const receipt = read('receipts.json')[requestId];
    if (!receipt) throw Error('wait for an unrecognized request');
    const { prompt } = receipt;
    const previousWaits = fs.readFileSync(file('calls.jsonl'), 'utf8').trimEnd().split('\n')
      .map(line => JSON.parse(line)).filter(call => call.verb === 'wait' && call.requestId === requestId);
    if (scenario === 'display_window' && prompt.includes('tokA')) {
      // Advance the synthetic host clock by each requested wait slice. The
      // stage at its deadline is the only intermediate RPC result.
      const window = read('display-window.json');
      const startedAt = previousWaits.at(-1)?.sourceClockMs ?? 0;
      const timeoutSeconds = Number(flag('timeout'));
      const until = startedAt + timeoutSeconds * 1000;
      if (until < window.completedAt) {
        const stage = until < window.submittedAt ? 'queued' : until < window.runningAt ? 'submitted' : 'turn_running';
        record({ requestId, timedOut: true, stage, timeoutSeconds, sourceClockMs: until });
        if (window.holdAt.includes(stage)) fs.writeFileSync(file('hold-wait-tokA'), '');
        return ok({ requestId, orcaSessionId, status: 'timed_out', stage }, 2);
      }
      record({ requestId, timedOut: false, timeoutSeconds, sourceClockMs: window.completedAt });
    }
    const timedOut = (scenario === 'timeout_twice' && previousWaits.length < 2)
      || (scenario === 'timeout_until_resume' && !fs.existsSync(file('resume')));
    if (!recorded) record({ requestId, timedOut });
    if (settings.waitDelayMs) await delay(settings.waitDelayMs);
    if (timedOut) return ok({ requestId, orcaSessionId, status: 'timed_out', stage: 'turn_running' }, 2);
    const entries = read('history.json');
    if (!entries.some(entry => entry.role === 'user' && entry.text === prompt)) {
      const nonce = fs.existsSync(file('execution-wrong-nonce')) ? '99999999-9999-4999-8999-999999999999' :
        prompt.match(/\[bridge-reply ([a-f0-9-]+)\]/)?.[1];
      const trial = prompt.includes('Call one foreground shell tool exactly once') && /\nQuestion:\n(GATE3-TOOL-[a-f0-9]{32})\n/u.exec(prompt)?.[1];
      const execution = /\nQuestion:\n(GATE3-TOOLS(-LONG)?-[a-f0-9]{32})\nAuthorized execution sample \(([^)]+)\)\./u.exec(prompt);
      const answer = execution || trial ? 'ACK-' + (execution?.[1] ?? trial) : scenario === 'long_answer' ? '答'.repeat(4_001) + '\n原句 🦀 "原样"'
        : scenario === 'oversize_answer' ? '答'.repeat(10_001) : prompt.includes('tokB') ? 'ACK-B' : 'ACK-A';
      const text = nonce && scenario !== 'markerless_answer' ? `[bridge-reply ${nonce}]\n${answer}\n[/bridge-reply ${nonce}]` : answer;
      const assistant = { kind: 'message', role: 'assistant', text };
      if (scenario === 'answer_unverifiable' && /tokA/u.test(prompt)) assistant.shortened = true;
      entries.push({ kind: 'message', role: 'user', text: prompt });
      if (trial || ['tool_answer', 'long_answer', 'markerless_answer'].includes(scenario)) entries.push({ kind: 'tool', name: 'shell', state: 'completed' });
      if (execution) {
        const slot = fs.existsSync(file('execution-command-slot.json')) ? read('execution-command-slot.json') : undefined;
        const calls = [];
        for (let i = 0; i < (execution[2] ? 9 : 2); i++) calls.push({ kind: 'tool', name: slot?.index === i ? slot.name : 'shell', state: 'completed',
          ...(execution[2] && i === 1 && { shortened: true }) });
        if (!fs.existsSync(file('missing-execution-tool'))) {
          const native = fs.existsSync(file('execution-native-name.json')) ? read('execution-native-name.json') : execution[3];
          const nativeTool = { kind: 'tool', name: native, state: 'completed' };
          if (fs.existsSync(file('execution-native-first'))) calls.unshift(nativeTool);
          else calls.push(nativeTool);
        }
        entries.push(...calls);
      }
      if (trial && fs.existsSync(file('extra-trial-tool'))) entries.push({ kind: 'tool', name: 'read', state: 'completed' });
      entries.push(assistant);
      write('history.json', entries);
    }
    return ok({ requestId, orcaSessionId, status: 'done', turn: 'own', outcome: 'success' });
  }
  throw Error('unexpected fixture target or verb');
}
main().catch(error => {
  if (!recorded) record({ invalid: true });
  console.error(error.message);
  process.exitCode = 1;
});
