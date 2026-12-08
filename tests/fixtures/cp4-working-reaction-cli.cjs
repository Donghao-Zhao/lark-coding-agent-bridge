// Node runs this file as "agent" in a temporary cwd. After the barrier, the
// repository's CP4 fake owns validation, acceptance, history, wait and read.
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.CP4_FAKE_ORCA_DIR;
const verb = process.argv[2];
const prompt = process.argv.slice(3).find(arg => arg.startsWith('--text='));
const requestId = verb === 'wait' ? process.argv[3] : undefined;
const file = name => path.join(dir, name);
const record = entry => fs.appendFileSync(file('audit.jsonl'), JSON.stringify(entry) + '\n');

function barrier() {
  const receipt = requestId && JSON.parse(fs.readFileSync(file('receipts.json'), 'utf8'))[requestId];
  const token = receipt?.prompt.match(/\btok[A-Z]\b/)?.[0];
  const held = () => fs.existsSync(file('hold-' + verb)) || token && fs.existsSync(file('hold-' + verb + '-' + token));
  if (!held()) return Promise.resolve();
  return new Promise(resolve => {
    function check() {
      if (!held()) {
        watcher.close();
        resolve();
      }
    }
    const watcher = fs.watch(dir, check);
    check(); // Release between the first check and watch registration.
  });
}

async function main() {
  record({ op: 'cli-' + verb, prompt, requestId });
  await barrier();
  if (verb === 'send' && fs.existsSync(file('inject-refusal'))) {
    const { session } = JSON.parse(fs.readFileSync(file('scenario.json'), 'utf8'));
    fs.appendFileSync(file('calls.jsonl'), JSON.stringify({ verb, session, prompt, refused: true }) + '\n');
    console.log(JSON.stringify({ ok: false, _meta: { runtimeId: 'cp4-local-runtime' }, error: { code: 'agent_unknown' } }));
    process.exitCode = 1;
    return;
  }
  if (verb === 'wait' && fs.existsSync(file('override-wait.json'))) {
    const { code, wanted, wire, holdAfter } = JSON.parse(fs.readFileSync(file('override-wait.json'), 'utf8'));
    if (requestId === wanted) {
      if (fs.existsSync(file('capture-terminal-wire'))) fs.writeFileSync(file('terminal-wire-returned'), '');
      record({ op: 'cli-wait-sample', requestId, stage: wire.result.stage, blockedOn: wire.result.blockedOn });
      if (holdAfter) {
        fs.unlinkSync(file('override-wait.json'));
        fs.writeFileSync(file('hold-wait'), '');
      }
      console.log(JSON.stringify(wire));
      process.exitCode = code;
      return;
    }
  }
  if (verb === 'wait' && fs.existsSync(file('blocked-wait'))) {
    const { session } = JSON.parse(fs.readFileSync(file('scenario.json'), 'utf8'));
    console.log(JSON.stringify({ ok: true, _meta: { runtimeId: 'cp4-local-runtime' },
      result: { requestId, orcaSessionId: session.slice('orca_session_id:'.length),
        status: 'timed_out', stage: 'turn_running', blockedOn: 'approval' } }));
    process.exitCode = 2;
    return;
  }
  if (verb === 'wait' && fs.existsSync(file('shared-wait'))) {
    const { session } = JSON.parse(fs.readFileSync(file('scenario.json'), 'utf8'));
    console.log(JSON.stringify({ ok: true, _meta: { runtimeId: 'cp4-local-runtime' },
      result: { requestId, orcaSessionId: session.slice('orca_session_id:'.length), status: 'done',
        turn: 'shared', outcome: 'success' } }));
    return;
  }
  if (verb === 'wait' && fs.existsSync(file('refuse-wait'))) {
    const { session } = JSON.parse(fs.readFileSync(file('scenario.json'), 'utf8'));
    console.log(JSON.stringify({ ok: true, _meta: { runtimeId: 'cp4-local-runtime' },
      result: { requestId, orcaSessionId: session.slice('orca_session_id:'.length),
        status: 'refused', reason: 'rejected_before_turn' } }));
    process.exitCode = 1;
    return;
  }
  require('./cp4-agent.cjs');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
