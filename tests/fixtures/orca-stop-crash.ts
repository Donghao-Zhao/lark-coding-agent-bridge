import type { LarkChannel } from '@larksuite/channel';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { appendFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OrcaAdapter } from '../../src/agent/orca/adapter';
import { acquireOrcaHome } from '../../src/agent/orca/home-lock';
import { OrcaImDispatcher } from '../../src/bot/orca-im-dispatcher';
import { createOrcaMessageLedger, orcaLedgerKey } from '../../src/bot/orca-ledger';

const [root, mode, appId, session] = process.argv.slice(2);
if (!root || !mode || !appId || !session) throw Error('missing crash fixture arguments');
if (!process.env.CP4_FAKE_ORCA_DIR) throw Error('missing synthetic Orca directory');
process.chdir(dirname(process.env.CP4_FAKE_ORCA_DIR));
const ledger = createOrcaMessageLedger({ rootDir: root });
const read = ledger.get;
const key = orcaLedgerKey(appId, 'om_a');
const stageReaction = mode === 'stage-reaction-after-effect';
function die(): never {
  process.kill(process.pid, 'SIGKILL');
  throw Error('expected process death');
}
if (mode === 'answer-home-proof-only') {
  const record = await ledger.get(key);
  if (!record?.accepted || !record.answerTerminal) throw Error('expected a durable answer terminal first');
  const home = await acquireOrcaHome(record.accepted.orcaSessionId, record.accepted.nonce, record.accepted);
  await home.recordStoppedTerminal(record.accepted, record.answerTerminal);
  die();
}
const agent = new OrcaAdapter({ session, timeoutMs: 12000 });
const channel = { rawClient: { im: { v1: { message: {
  async reply(request: { path: { message_id: string }; data: { msg_type: string } }) {
    if (mode !== 'final-card-after-effect' || request.data.msg_type !== 'interactive') throw Error('unexpected child delivery');
    const id = request.path.message_id;
    const log = join(process.env.CP4_FAKE_ORCA_DIR!, 'audit.jsonl');
    await appendFile(log, [JSON.stringify({ op: 'reply', id, request }),
      JSON.stringify({ op: 'reply-effect-without-receipt', id })].join('\n') + '\n');
    die();
  },
}, messageReaction: {
  async create({ path, data }: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) {
    const id = path.message_id, emoji = data.reaction_type.emoji_type;
    if (!stageReaction || id !== 'om_a' || emoji !== 'OneSecond') throw Error('unexpected child reaction');
    const rid = 'applied-before-client-death';
    const dir = process.env.CP4_FAKE_ORCA_DIR!;
    const trace = [{ op: 'add', id, emoji }, { op: 'admission', id, persisted: true },
      { op: 'applied', id, emoji, rid, operator: { operator_type: 'app', operator_id: appId } }];
    appendFileSync(join(dir, 'audit.jsonl'), trace.map(event => JSON.stringify(event)).join('\n') + '\n');
    writeFileSync(join(dir, 'stage-reaction-owner'), JSON.stringify({ pid: process.pid, rid }));
    process.kill(process.pid, 'SIGSTOP');
    die();
  },
} } } } } as unknown as LarkChannel;
if (mode === 'receipt') ledger.recordSendAccepted = async () => die();
if (mode === 'terminal-proof') ledger.recordStoppedTerminal = async () => die();
if (mode === 'bodyless-persist') {
  const commit = ledger.recordBodylessTerminal;
  ledger.recordBodylessTerminal = async (...args) => {
    const record = await commit(...args);
    if (record.record.bodylessTerminal) die();
    return record;
  };
}
if (mode === 'bodyless-release') ledger.settleBodylessHome = async () => die();
if (mode === 'answer-terminal-before-home') {
  const commit = ledger.recordAnswerUnverifiable;
  ledger.recordAnswerUnverifiable = async (...args) => {
    const result = await commit(...args);
    if (result.record.answerTerminal) die();
    return result;
  };
}
if (mode === 'answer-terminal-after-home') ledger.settleAnswerHome = async () => die();
if (mode === 'terminal-release') {
  const io = process.env.CP4_FAKE_ORCA_DIR;
  let paused = false;
  ledger.get = async target => {
    const snapshot = await read(target);
    if (!paused && target === key && snapshot?.accepted && !snapshot.stopRequestedBy &&
        existsSync(join(io, 'terminal-wire-returned'))) {
      paused = true;
      await writeFile(join(io, 'after-terminal-read'), 'paused');
      while (!existsSync(join(io, 'terminal-return'))) await delay(20);
    }
    return snapshot;
  };
  const outcome = ledger.recordRunOutcome;
  ledger.recordRunOutcome = async (...args) => {
    if (args[0] === key && args[2].kind === 'terminal' && args[2].phase === 'answer') die();
    return outcome(...args);
  };
}
if (mode === 'refusal-proof') {
  const commit = ledger.recordSendNotAdmitted;
  ledger.recordSendNotAdmitted = async (...args) => { await commit(...args); die(); };
}
if (mode === 'refusal') {
  const root = process.env.CP4_FAKE_ORCA_DIR;
  const commit = ledger.recordSendNotAdmitted;
  ledger.recordSendNotAdmitted = async (target, nonce) => {
    const snapshot = await ledger.get(target);
    if (target !== key || snapshot?.sendGate !== 'started' || snapshot.stopRequestedBy) throw Error('unexpected refusal state');
    await writeFile(join(root, 'after-refusal-read'), 'paused');
    while (!existsSync(join(root, 'refusal-return'))) await delay(20);
    return commit(target, nonce);
  };
  // The adapter has released Home by the time it publishes its outer outcome.
  ledger.recordRunOutcome = async () => die();
}
if (mode === 'terminal') {
  const commit = ledger.recordStoppedTerminal;
  ledger.recordStoppedTerminal = async (...args) => {
    if ((await commit(...args)).stoppedTerminal) die();
    throw Error('terminal evidence of stopped A was not persisted');
  };
}
if (mode === 'prepared') {
  const prepare = ledger.prepareSend;
  ledger.prepareSend = async (...args) => { await prepare(...args); die(); };
}
const dispatcher = new OrcaImDispatcher({ channel, agent, appId, session, ledger, allowed: () => true,
  dmFinalCard: () => mode === 'final-card-after-effect' || stageReaction });
await dispatcher.start();
for (;;) {
  const a = await read(key);
  if (a?.accepted && mode === 'intent') {
    const messageId = 'om_stop_crashed';
    await ledger.recordStop({ source: { ...a.source, messageId, replyToMessageId: messageId },
      orcaSessionId: a.orcaSessionId, scopeId: a.scopeId, inboundText: '/stop' }, a.sourceMessageId, () => true);
    die();
  }
  await delay(20);
}
