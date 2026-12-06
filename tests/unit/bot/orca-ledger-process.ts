import { createOrcaMessageLedger, orcaLedgerKey } from '../../../src/bot/orca-ledger';

const [rootDir, writer] = process.argv.slice(2);
if (!rootDir || !writer) throw new Error('missing test arguments');

const ledger = createOrcaMessageLedger({ rootDir });
if (writer === 'inspect') {
  const record = await ledger.get(orcaLedgerKey('test-app', 'msg-1'));
  process.stdout.write(JSON.stringify({ status: record?.status, requestId: record?.accepted?.requestId }));
  process.exit(0);
}
if (writer === 'crash' || writer === 'probe') {
  const result = await ledger.withOutboundClaim(orcaLedgerKey('test-app', 'msg-1'), writer, async () => {
    if (writer === 'probe') throw new Error('unexpected callback');
    process.stdout.write('claimed\n');
    process.exit(0); // Leave the durable claim and owner file without returning from the attempt.
  });
  process.stdout.write(result.kind + '\n');
  process.exit(0);
}
for (const messageId of ['shared', writer]) {
  const { duplicate } = await ledger.recordInbound({
    source: {
      appId: 'test-app', messageId, chatId: 'chat', replyToMessageId: messageId, chatType: 'p2p',
    },
    scopeId: 'test-scope', inboundText: 'test body',
  });
  if (messageId === 'shared') process.stdout.write(duplicate ? 'duplicate\n' : 'first\n');
}
