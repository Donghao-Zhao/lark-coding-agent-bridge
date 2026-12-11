import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { createOrcaMessageLedger, orcaLedgerKey } from '../../src/bot/orca-ledger';
import { OrcaTyping } from '../../src/bot/orca-typing';

// A filesystem-backed fake server outlives the client killed below. Its audit
// distinguishes an applied effect from receipt persistence in the real ledger.
const [root, mode] = process.argv.slice(2);
if (!root || !mode) throw Error('missing fixture arguments');
const appId = 'cli_synthetic', id = 'om_synthetic', rid = 'r_self', key = orcaLedgerKey(appId, id);
const state = join(root, 'remote.json');
const audit = (action: string) => appendFileSync(join(root, 'audit'), action + '\n');
function die(): never {
  process.kill(process.pid, 'SIGKILL');
  throw Error('expected process death');
}
const api = {
  async create(req: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) {
    if (req.path.message_id !== id || req.data.reaction_type.emoji_type !== 'Typing') throw Error('wrong create target');
    audit('create');
    writeFileSync(state, 'true');
    if (mode === 'kill-create') die();
    return { code: 0, data: { reaction_id: rid } };
  },
  async delete(req: { path: { message_id: string; reaction_id: string } }) {
    if (req.path.message_id !== id || req.path.reaction_id !== rid) throw Error('wrong delete target');
    audit('delete');
    writeFileSync(state, 'false');
    if (mode === 'kill-delete') die();
    return { code: 0 };
  },
  async list(req: { path: { message_id: string } }) {
    if (req.path.message_id !== id) throw Error('wrong list target');
    audit('list');
    if (mode === 'denied') throw Error('no access');
    const item = { reaction_id: rid, operator: { operator_type: 'app', operator_id: appId }, reaction_type: { emoji_type: 'Typing' } };
    const foreign = { ...item, reaction_id: 'r_foreign', operator: { operator_type: 'app', operator_id: 'cli_foreign' } };
    return { code: 0, data: { has_more: false, items: readFileSync(state, 'utf8') === 'true' ? [foreign, item] : [foreign] } };
  },
};
const ledger = createOrcaMessageLedger({ rootDir: root, clock: () => Date.now() + (mode === 'recover' ? 60_000 : 0) });
const service = new OrcaTyping(ledger, { rawClient: { im: { v1: { messageReaction: api } } } } as unknown as LarkChannel, appId, () => true);
for (const row of await ledger.listTypingWork(appId)) await service.process(row.key);
