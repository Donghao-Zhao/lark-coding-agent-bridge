// Launched by Node as "agent" in a temporary directory. All history is synthetic.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const [verb, ...args] = process.argv.slice(2);
const flag = name => args.find(arg => arg.startsWith('--' + name + '='))?.slice(name.length + 3);
const { session, scenario, answer, history } = JSON.parse(fs.readFileSync('case.json'));
const id = session.slice('orca_session_id:'.length);
const call = { verb, args };
fs.appendFileSync('calls.jsonl', JSON.stringify(call) + '\n');
const calls = fs.readFileSync('calls.jsonl', 'utf8').trimEnd().split('\n').map(JSON.parse);
const count = name => calls.filter(x => x.verb === name).length;
const message = (role, text) => ({ kind: 'message', role, text });
let runtimeId = 'fixture-local-runtime';
function emit(result, code = 0) {
  console.error('synthetic private child diagnostic');
  console.log(JSON.stringify({ id: 'rpc-only', ok: true, result, _meta: { runtimeId } }));
  process.exitCode = code;
}
const own = () => JSON.parse(fs.readFileSync('receipt.json'));
const historyNow = () => fs.existsSync('history.json') ? JSON.parse(fs.readFileSync('history.json')) : history;

async function main() {
  if (!args.includes('--environment=local') || !args.includes('--json')) throw Error('wrong route');
  if (verb === 'send') {
    if (flag('id') !== session) throw Error('wrong send target');
    const requestId = randomUUID();
    const text = flag('text');
    fs.writeFileSync('receipt.json', JSON.stringify({ requestId, text }));
    if (scenario === 'send runtime') runtimeId = 'other-host';
    if (scenario === 'send refused' || scenario === 'send unknown') {
      console.log(JSON.stringify({ ok: false, _meta: { runtimeId },
        error: { code: scenario === 'send refused' ? 'agent_unknown' : 'operation_unknown', message: text } }));
      process.exitCode = 1;
      return;
    }
    emit({ status: 'accepted', receipt: { kind: 'chat', orcaSessionId: id, requestId, delivery: 'admitted_submitted' } });
    return;
  }
  if (verb === 'wait') {
    const { requestId } = own();
    if (args[0] !== requestId) throw Error('wrong wait request');
    const result = { requestId, orcaSessionId: id, status: 'done', turn: 'own', outcome: 'success' };
    if (scenario === 'wait runtime') runtimeId = 'other-host';
    if (scenario === 'wait session') result.orcaSessionId = 'unrelated-session';
    if (scenario === 'wait id') result.requestId = randomUUID();
    if (scenario === 'unknown outcome') delete result.outcome;
    if (scenario === 'nonzero done') return emit(result, 2);
    if (scenario === 'shared') result.turn = 'shared';
    if (['cancellation', 'failure'].includes(scenario)) result.outcome = scenario;
    if (['fenced', 'unproven', 'refused'].includes(scenario)) {
      return emit({ requestId, orcaSessionId: id, status: scenario, reason: 'rejected_before_turn' }, 1);
    }
    if (scenario === 'hold') {
      fs.writeFileSync('waiting', '');
      while (!fs.existsSync('resume')) await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (scenario === 'deadline' || scenario === 'permission' || scenario === 'unrecognized timeout' ||
        (scenario === 'timeout once' && count('wait') === 1)) {
      return emit({ requestId, orcaSessionId: id, status: 'timed_out', stage: 'turn_running',
        ...(scenario === 'unrecognized timeout' && { stage: 'unknown' }),
        ...(scenario === 'permission' && { blockedOn: 'permission' }) }, 2);
    }
    return emit(result);
  }
  if (verb !== 'read' || args[0] !== session) throw Error('wrong read target');
  let entries = historyNow();
  const postWait = calls.some(x => x.verb === 'wait');
  const after = calls.at(-2)?.verb === 'wait';
  if (postWait && scenario === 'read deadline') await new Promise(resolve => setTimeout(resolve, 500));
  if (after) {
    const { text } = own();
    const nonce = text.match(/\[bridge-reply ([a-f0-9-]+)\]/)?.[1] ?? 'missing';
    const start = '[bridge-reply ' + nonce + ']';
    const end = '[/bridge-reply ' + nonce + ']';
    const user = message('user', text);
    const assistant = message('assistant', start + '\n' + answer + '\n' + end);
    const other = message('user', 'Synthetic interruption');
    let tail = [user, assistant];
    switch (scenario) {
      case 'modified history with shell':
        entries[entries.length - 1] = message('assistant', 'modified previous reply');
        // Fall through to the same shell suffix.
      case 'production shell tool': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'completed' }); break;
      case 'multiple repeated tools': tail.splice(1, 0,
        { kind: 'tool', name: 'shell', state: 'completed' },
        { kind: 'tool', name: 'read', state: 'completed' },
        { kind: 'tool', name: 'apply_patch', state: 'completed' },
        { kind: 'tool', name: 'shell', state: 'completed' }); break;
      case 'pending tool': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'pending' }); break;
      case 'running tool': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'running' }); break;
      case 'failed tool': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'failed' }); break;
      case 'unknown tool state': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'mystery' }); break;
      case 'missing tool state': tail.splice(1, 0, { kind: 'tool', name: 'shell' }); break;
      case 'malformed tool name': tail.splice(1, 0, { kind: 'tool', name: '', state: 'completed' }); break;
      case 'unsafe tool name': tail.splice(1, 0, { kind: 'tool', name: 'shell\nprivate output', state: 'completed' }); break;
      case 'tool extra fields': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'completed', text: 'private output' }); break;
      case 'tool input output': tail.splice(1, 0, { kind: 'tool', name: 'shell', state: 'completed',
        input: 'SYNTHETIC_TOOL_INPUT_SENTINEL', output: 'SYNTHETIC_TOOL_OUTPUT_SENTINEL' }); break;
      case 'tool before user': tail = [{ kind: 'tool', name: 'shell', state: 'completed' }, user, assistant]; break;
      case 'tool after assistant': tail = [user, assistant, { kind: 'tool', name: 'shell', state: 'completed' }]; break;
      case 'too many tools': tail.splice(1, 0, ...Array.from({ length: 25 }, () => ({ kind: 'tool', name: 'shell', state: 'completed' }))); break;
      case 'too many distinct tools': tail.splice(1, 0, ...Array.from({ length: 9 }, (_, i) => ({ kind: 'tool', name: 'tool' + i, state: 'completed' }))); break;
      case 'read deadline': assistant.shortened = true; break;
      case 'late B': tail.push(other, message('assistant', '[bridge-reply other]\nB\n[/bridge-reply other]')); break;
      case 'interposed': tail.splice(1, 0, other); break;
      case 'before own user': tail.unshift(other); break;
      case 'duplicate user': tail.unshift(user); break;
      case 'extra candidate': tail.push(assistant); break;
      case 'duplicate frame': assistant.text = start + '\n' + assistant.text + '\n' + end; break;
      case 'nested stale frame': assistant.text = start + '\n[bridge-reply other]\nB\n[/bridge-reply other]\n' + end; break;
      case 'wrong frame': assistant.text = assistant.text.replaceAll(nonce, randomUUID()); break;
      case 'trailing text': assistant.text += '\nother'; break;
      case 'missing close': assistant.text = start + '\n' + answer; break;
      case 'empty answer': assistant.text = start + '\n\n' + end; break;
      case 'blank answer': assistant.text = start + '\n \t\n  \n' + end; break;
      case 'partial body': assistant.shortened = true; break;
      case 'partial user': user.shortened = true; break;
      case 'edited user': user.text += '!'; break;
      case 'no assistant': tail.pop(); break;
      case 'lost baseline': entries = entries.slice(1); break;
      case 'replaced baseline': entries = [message('user', 'replacement'), ...entries.slice(1)]; break;
      case 'replayed baseline': tail.unshift(...entries); break;
      case 'stale nonce': entries[0].text = nonce; break;
      case 'valid false flags': user.shortened = false; assistant.shortened = false; break;
      case 'with tools': assistant.tools = [{ name: 'another action', state: 'done' }]; break;
      case 'pending approval': tail.splice(1, 0, { kind: 'approval', text: 'permission', pending: true }); break;
      case 'absent meta': runtimeId = undefined; break;
      case 'read runtime': runtimeId = 'other-host'; break;
    }
    entries = [...entries, ...tail];
    if (scenario === 'empty after history') entries = [];
    fs.writeFileSync('history.json', JSON.stringify(entries));
  }
  const limit = Number(flag('limit'));
  const limited = entries.length > limit || entries.some(entry => entry.shortened === true) ||
    calls.some(x => x.verb === 'wait') && scenario === 'limited after history';
  const result = { kind: 'chat', agent: 'codex', source: 'chat', orcaSessionId: id, state: 'done',
    entries: entries.slice(-limit), limited };
  if (after && scenario === 'after working') result.state = 'working';
  if (after && scenario === 'read session') result.orcaSessionId = 'another-session';
  if (!after && scenario === 'terminal') result.kind = 'terminal';
  if (!after && scenario === 'wrong source') result.source = 'transcript';
  if (!after && scenario === 'missing state') delete result.state;
  if (!after && scenario === 'missing limited') delete result.limited;
  if (!after && scenario === 'invalid entries') result.entries = [null];
  if (!after && scenario === 'invalid role') result.entries[0].role = ['user'];
  if (!after && scenario === 'missing CLI at send') fs.unlinkSync('orca');
  return emit(result);
}
main().catch(() => { process.exitCode = 1; });
