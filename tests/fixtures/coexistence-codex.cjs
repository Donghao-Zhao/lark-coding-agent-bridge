// Node runs this as "exec" in the synthetic Codex workspace.
const fs = require('node:fs');
const path = require('node:path');
const prompt = fs.readFileSync(0, 'utf8');
const { text: marker } = JSON.parse(prompt.match(/<user_input>\n(.*?)\n<\/user_input>/)[1]);
if (!/^cp5-[\w-]+$/.test(marker)) throw Error('expected a marked user input on stdin');
const profile = process.env.LARK_CHANNEL_PROFILE;
const text = 'codex:' + marker;
fs.appendFileSync(path.join(process.env.HOME, 'codex.jsonl'),
  JSON.stringify({ profile, marker, text, pid: process.pid }) + '\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'synthetic-thread' }));
console.log(JSON.stringify({ type: 'agent_message', message: text }));
console.log(JSON.stringify({ type: 'turn.completed' }));
