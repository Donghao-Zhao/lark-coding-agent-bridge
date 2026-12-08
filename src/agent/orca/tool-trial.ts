import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OrcaLedgerSource } from '../../bot/orca-ledger';

export const toolTrialIdFromText = (text: string) => /^GATE3-TOOL-([a-f0-9]{32})$/u.exec(text)?.[1];
export const toolTrialFixture = (id: string) => `/private/tmp/lark-orca-tool-${id}/fixture.txt`;
export const toolTrialCommand = (id: string) => `/bin/sleep 12 && /bin/cat '${toolTrialFixture(id)}'`;
export const toolTrialReceiptFile = (ledgerFile: string) => join(dirname(ledgerFile), 'tool-trial.json');
const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const serviceStartedAt = Date.now() - process.uptime() * 1_000;
const digestPattern = /^[a-f0-9]{64}$/u;
// Old settled tool rows have no profile. They remain readable in V5 but do
// not confer admission or resume authority for any profile.
export type OrcaToolTrialGrant = { id: string; grantSha256: string; profile?: string };
export function validOrcaToolTrialProfile(profile: unknown): profile is string {
  return typeof profile === 'string' && profile.length > 0 && profile !== '.' && profile !== '..' &&
    !/[\u0000-\u001f\s/\\:*?"<>|]/u.test(profile);
}
export function validOrcaToolTrialGrant(value: OrcaToolTrialGrant, text: string) {
  return value && typeof value.id === 'string' && value.id === toolTrialIdFromText(text) &&
    typeof value.grantSha256 === 'string' && digestPattern.test(value.grantSha256) &&
    (value.profile === undefined || validOrcaToolTrialProfile(value.profile));
}

const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid;
const sameVersion = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) && a.size === b.size &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

// A trial has two tiny owner-local files. Read them synchronously so that a
// final authorization check and process launch share one dispatch turn.
function privateFile(path: string, max: number) {
  const uid = process.getuid?.();
  const parent = dirname(path);
  const dir = lstatSync(parent, { bigint: true });
  if (uid === undefined || !dir.isDirectory() || dir.uid !== BigInt(uid) || (dir.mode & 0o077n) !== 0n) throw new Error('unsafe-trial-dir');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd, { bigint: true });
    if (!file.isFile() || file.uid !== BigInt(uid) || (file.mode & 0o077n) !== 0n || file.size > BigInt(max)) throw new Error('unsafe-trial-file');
    const bytes = Buffer.alloc(max + 1);
    const bytesRead = readSync(fd, bytes, 0, bytes.length, 0);
    if (BigInt(bytesRead) !== file.size || !sameVersion(file, fstatSync(fd, { bigint: true }))) throw new Error('changed-trial-file');
    return { bytes: bytes.subarray(0, bytesRead), current: () => sameVersion(file, lstatSync(path, { bigint: true })) &&
      sameIdentity(dir, lstatSync(parent, { bigint: true })) };
  } finally { closeSync(fd); }
}

/** The random input only selects an owner-installed one-shot grant. The
 * ledger atomically records the first source and consumes the send claim. */
export function approvedOrcaToolTrial(ledgerFile: string, source: OrcaLedgerSource, session: string, text: string, profile?: string) {
  const id = toolTrialIdFromText(text);
  const original = source.original;
  if (!id || !validOrcaToolTrialProfile(profile) || source.chatType !== 'p2p' || original?.chatType !== 'p2p' || original.senderType !== 'user' ||
      original.appId !== source.appId || original.chatId !== source.chatId || original.senderOpenId !== source.senderId ||
      source.replyToMessageId !== source.messageId) return;
  try {
    const grant = privateFile(toolTrialReceiptFile(ledgerFile), 2048);
    const trial = JSON.parse(grant.bytes.toString('utf8'));
    const now = Date.now();
    if (trial.version !== 1 || trial.id !== id || trial.profile !== profile || trial.pid !== process.pid ||
        !Number.isSafeInteger(trial.armedAt) || trial.armedAt < serviceStartedAt || trial.armedAt > now ||
        !Number.isSafeInteger(trial.expiresAt) || trial.expiresAt <= now ||
        trial.appId !== source.appId || trial.ownerOpenId !== original.senderOpenId || trial.chatId !== source.chatId ||
        trial.session !== session || trial.messageSha256 !== digest(text) || typeof trial.fixtureSha256 !== 'string' ||
        !digestPattern.test(trial.fixtureSha256)) return;
    const fixture = privateFile(toolTrialFixture(id), 128);
    if (!/^ORCA-READ-ONLY-FIXTURE-[a-f0-9]{32}\n$/u.test(fixture.bytes.toString('utf8')) || digest(fixture.bytes) !== trial.fixtureSha256) return;
    const grantSha256 = digest(grant.bytes);
    if (grant.current() && fixture.current() && Date.now() < trial.expiresAt) return { id, grantSha256, profile };
  } catch { /* An absent, invalid or revoked grant cannot authorize a tool. */ }
}
