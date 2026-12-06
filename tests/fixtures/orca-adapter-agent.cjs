// Extend the CP3 fake with a delayed retrieval and 1.4.291-style nested acceptance.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { scenario } = JSON.parse(fs.readFileSync('case.json', 'utf8'));

async function main() {
  if (scenario === 'hold read' && process.argv[2] === 'read' && fs.existsSync('receipt.json')) {
    fs.writeFileSync('reading', '');
    while (!fs.existsSync('release-read')) await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (scenario.startsWith('chat ') && process.argv[2] === 'send') {
    const log = console.log;
    console.log = wire => {
      const response = JSON.parse(wire);
      const prompt = process.argv.find(arg => arg.startsWith('--text=')).slice(7);
      const sessionId = 'fixture-internal-home';
      // Ordered keys here are the sorted canonical JSON used by Orca 1.4.291.
      const payload = { fields: { body: { blocks: [{ text: prompt, type: 'text' }], kind: 'message', role: 'user' } },
        method: 'agentSession.send', sessionId };
      const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const chat = { sessionId, operationId: 'fixture-op', fingerprint, commandFingerprint: 'fixture-command',
        epoch: 'fixture-epoch', fence: 1 };
      if (scenario === 'chat malformed') chat.fence = null;
      if (scenario === 'chat contradictory') chat.fingerprint = 'f'.repeat(64);
      response.result.receipt.chat = chat;
      log(JSON.stringify(response));
    };
  }
  require('./history.cjs');
}
main().catch(() => { process.exitCode = 1; });
