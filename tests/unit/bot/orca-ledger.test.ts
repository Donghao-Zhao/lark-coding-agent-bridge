import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOrcaMessageLedger, orcaLedgerKey,
  type OrcaAccepted, type OrcaLedgerSource, type OrcaOutboundAttempt, type OrcaPrepared,
} from '../../../src/bot/orca-ledger';

const source: OrcaLedgerSource = {
  appId: 'test-app', messageId: 'msg-1', chatId: 'group-1', replyToMessageId: 'parent-1',
  threadId: 'topic-1', chatType: 'topic', senderId: 'sender-1',
};
const session = 'orca_session_id:synthetic-session';
const bareId = 'synthetic-session';
const prompt = 'SYNTHETIC_PRIVATE_PROMPT';
const answer = {
  text: 'SYNTHETIC_PRIVATE_ANSWER', requestId: '00000000-0000-4000-8000-000000000001',
  orcaSessionId: bareId,
};
const input = { source, orcaSessionId: session, scopeId: 'scope-1', inboundText: prompt };
const key = orcaLedgerKey(source.appId, source.messageId);
const chat = {
  sessionId: 'chat-session', operationId: 'operation', fingerprint: 'fingerprint',
  commandFingerprint: 'command-fingerprint', epoch: 'epoch', fence: 2,
};

let rootDir: string;
let now: number;
function openLedger() {
  return createOrcaMessageLedger({ rootDir, clock: () => now });
}

function evidence(dispatchToken: string) {
  const prepared: OrcaPrepared = {
    version: 1, dispatchToken, session, nonce: '00000000-0000-4000-8000-000000000002',
    prompt: 'framed: ' + prompt, runtimeId: 'test-runtime',
    baseline: { entries: [{ kind: 'message', role: 'user', text: 'prior', details: [false, 0] }], limited: true },
  };
  const accepted: OrcaAccepted = {
    ...prepared, requestId: answer.requestId, orcaSessionId: bareId, delivery: 'admitted_submitted', chat,
  };
  return { prepared, accepted };
}

async function received() {
  const { record } = await openLedger().recordInbound(input);
  return evidence(record.dispatchToken);
}

async function accept() {
  const { prepared, accepted } = await received();
  await openLedger().prepareSend(key, prepared);
  await openLedger().recordSendAccepted(key, accepted);
  return accepted;
}

async function readyOutbound() {
  await accept();
  await openLedger().recordVerifiedAnswer(key, answer);
  return openLedger().prepareOutbound(key);
}

function claim(outcome: OrcaOutboundAttempt) {
  return openLedger().withOutboundClaim(key, 'test-owner', async () => outcome);
}

function child(...args: string[]) {
  const require = createRequire(import.meta.url);
  const vitestRequire = createRequire(require.resolve('vitest/package.json'));
  const runner = vitestRequire.resolve('vite-node/vite-node.mjs');
  const worker = fileURLToPath(new URL('./orca-ledger-process.ts', import.meta.url));
  return promisify(execFile)(process.execPath, [runner, worker, '--', rootDir, ...args]);
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'orca-ledger-test-'));
  now = 1_000;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(rootDir, { recursive: true, force: true });
});

describe('local Orca message ledger', () => {
  it('persists only an exact own-success stop terminal and fences stale answer writes', async () => {
    const ledger = openLedger();
    const dm: OrcaLedgerSource = {
      appId: source.appId, messageId: 'om_terminal_target', chatId: 'oc_terminal',
      replyToMessageId: 'om_terminal_target', chatType: 'p2p', senderId: 'ou_terminal',
      original: { appId: source.appId, chatId: 'oc_terminal', chatType: 'p2p', senderOpenId: 'ou_terminal', senderType: 'user' },
    };
    const { record: pending } = await ledger.recordInbound({ source: dm, scopeId: dm.chatId, inboundText: prompt,
      orcaSessionId: session });
    const { prepared, accepted } = evidence(pending.dispatchToken);
    await ledger.prepareSend(pending.key, prepared);
    await ledger.recordSendAccepted(pending.key, accepted);
    const stopSource = { ...dm, messageId: 'om_terminal_stop', replyToMessageId: 'om_terminal_stop' };
    await ledger.recordStop({ source: stopSource, scopeId: dm.chatId, orcaSessionId: session, inboundText: '/stop' },
      dm.messageId, () => true);
    const original = (await ledger.get(pending.key))!;
    const proof = { status: 'done' as const, turn: 'own' as const, outcome: 'success' as const,
      requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId, runtimeId: accepted.runtimeId };
    await expect(ledger.recordStoppedTerminal(pending.key, { ...proof, requestId: '00000000-0000-4000-8000-000000000003' }))
      .rejects.toThrow('orca_ledger_conflict');
    await expect(ledger.recordStoppedTerminal(pending.key, { ...proof, turn: 'shared' }))
      .rejects.toThrow('orca_ledger_conflict');
    const terminal = await ledger.recordStoppedTerminal(pending.key, proof);
    expect(terminal).toMatchObject({ status: 'send_accepted', stoppedTerminal: proof, stopRequestedBy: 'test-app\0om_terminal_stop' });
    expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(2);
    expect(await ledger.markUncertain(pending.key, 'answer', 'reconcile', original.revision)).toEqual(terminal);
    expect(await ledger.recordRunOutcome(pending.key, original.revision, { kind: 'terminal', phase: 'answer', reasonCode: 'terminal' }))
      .toMatchObject({ applied: false, reason: 'revision_mismatch' });
    await expect(ledger.recordVerifiedAnswer(pending.key, { ...answer, requestId: accepted.requestId }))
      .rejects.toThrow('orca_ledger_invalid_state');
    expect(await openLedger().get(pending.key)).toEqual(terminal);
  });

  it('fences even settled stop commands from older readers and upgrades an earlier stop envelope unchanged', async () => {
    const ledger = openLedger();
    const dm: OrcaLedgerSource = {
      appId: source.appId, messageId: 'om_stop', chatId: 'oc_dm', replyToMessageId: 'om_stop',
      chatType: 'p2p', senderId: 'ou_fixture',
      original: { appId: source.appId, chatId: 'oc_dm', chatType: 'p2p', senderOpenId: 'ou_fixture', senderType: 'user' },
    };
    await ledger.recordInbound(input);
    const envelope = async () => JSON.parse(await readFile(ledger.filePath, 'utf8'));
    expect((await envelope()).version).toBe(1);
    const stop = (await ledger.recordStop({ source: dm, scopeId: dm.chatId, orcaSessionId: session, inboundText: '/stop' },
      undefined, () => true))!;
    await ledger.claimStopAck(stop.key, () => true);
    await ledger.finishStopAck(stop.key, 'om_ack');
    const updated = await envelope();
    expect(updated.version).toBe(2);
    await writeFile(ledger.filePath, JSON.stringify({ ...updated, version: 1 }));
    expect((await openLedger().listRecoverable()).map(r => r.key)).toEqual([key]);
    expect(await envelope()).toEqual(updated);
  });

  it('pins non-admission to one exact preparation and rejects a stale proof after re-preparation', async () => {
    const { prepared } = await received();
    const ledger = openLedger();
    await ledger.prepareSend(key, prepared, true);
    await ledger.claimSend(key, prepared.nonce);
    const refusal = await ledger.recordSendNotAdmitted(key, prepared.nonce);
    expect((await openLedger().get(key))?.sendNotAdmitted).toBe(true);
    expect((await ledger.recordRunOutcome(key, refusal.revision,
      { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent' })).applied).toBe(true);
    const next = { ...prepared, nonce: '00000000-0000-4000-8000-000000000003' };
    await ledger.prepareSend(key, next, true);
    const started = await ledger.claimSend(key, next.nonce);
    await expect(ledger.recordSendNotAdmitted(key, prepared.nonce)).rejects.toThrow('orca_ledger_conflict');
    expect(await openLedger().get(key)).toEqual(started);
    expect(JSON.parse(await readFile(ledger.filePath, 'utf8')).version).toBe(2);
  });

  it.each([false, true])('preserves initial open-ID evidence when a duplicate DM has different evidence (initially typed=%s)', async typed => {
    const dm: OrcaLedgerSource = { appId: source.appId, messageId: source.messageId, replyToMessageId: source.messageId,
      chatId: 'dm-1', chatType: 'p2p', senderId: 'sender-1' };
    const proven: OrcaLedgerSource = { ...dm, senderIdType: 'open_id' };
    const first = await openLedger().recordInbound({ ...input, source: typed ? proven : dm });
    const duplicate = await openLedger().recordInbound({ ...input, source: typed ? dm : proven });
    expect(first.record.source).toEqual(typed ? proven : dm);
    expect(duplicate).toEqual({ duplicate: true, record: first.record });
    expect(await openLedger().get(first.record.key)).toEqual(first.record);
  });

  it('uses exactly app + NUL + message, preserving the first source, route, target and token', async () => {
    const ledger = openLedger();
    expect(key).toBe('test-app\0msg-1');
    const first = await ledger.recordInbound(input);
    expect(first.duplicate).toBe(false);
    now += 60_000;
    const duplicate = await openLedger().recordInbound(input);
    await expect(openLedger().recordInbound({
      source: { ...source, chatId: 'elsewhere', replyToMessageId: 'other', threadId: 'other',
        chatType: 'p2p', senderId: 'other' },
      orcaSessionId: 'other-target', scopeId: 'other-scope', inboundText: 'other text',
    })).rejects.toThrow();
    for (const changed of [{ scopeId: 'other' }, { orcaSessionId: 'other' }, { inboundText: 'other' }]) {
      await expect(openLedger().recordInbound({ ...input, ...changed })).rejects.toThrow();
    }
    expect(duplicate).toEqual({ record: first.record, duplicate: true });
    expect(first.record).toMatchObject({ source, scopeId: input.scopeId, inboundText: prompt, orcaSessionId: session });
    const other = await ledger.recordInbound({ ...input, source: { ...source, appId: 'second-app' } });
    expect(other.duplicate).toBe(false);
    expect(other.record.dispatchToken).not.toBe(first.record.dispatchToken);
    expect(await ledger.listRecoverable()).toHaveLength(2);
    expect(await createOrcaMessageLedger({ rootDir: join(rootDir, 'other-profile') }).get(key)).toBeUndefined();
    expect(() => orcaLedgerKey('test\0app', 'id')).toThrow();
    expect(() => orcaLedgerKey('test', 'app\0id')).toThrow();
  });

  it('commits both typed checkpoints before the fake send and wait observe disk', async () => {
    const { prepared, accepted } = await received();
    const send = vi.fn(async () => {
      const reopened = await openLedger().get(key);
      expect(reopened).toMatchObject({ status: 'send_prepared', sendPreparedAt: now });
      expect(reopened?.prepared).toEqual(prepared);
      expect(reopened?.accepted).toBeUndefined();
      return accepted;
    });
    const wait = vi.fn(async (requestId: string) => {
      const reopened = await openLedger().get(key);
      expect(reopened?.status).toBe('send_accepted');
      expect(reopened?.prepared).toEqual(prepared);
      expect(reopened?.accepted).toEqual(accepted);
      expect(reopened?.accepted?.requestId).toBe(requestId);
    });
    await openLedger().prepareSend(key, prepared);
    await openLedger().recordSendAccepted(key, await send());
    await wait(accepted.requestId);
    expect(send).toHaveBeenCalledOnce();
    expect(wait).toHaveBeenCalledOnce();
    expect(JSON.parse((await child('inspect')).stdout)).toEqual({ status: 'send_accepted', requestId: accepted.requestId });
    // Windows stat does not expose POSIX owner/group permission bits.
    if (process.platform !== 'win32') {
      const { filePath } = openLedger();
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(filePath))).mode & 0o777).toBe(0o700);
    }
  }, 15_000);

  it('accepts the original receipt without optional chat evidence', async () => {
    const { prepared, accepted } = await received();
    delete accepted.chat;
    await openLedger().prepareSend(key, prepared);
    await openLedger().recordSendAccepted(key, accepted);
    const [reopened] = await openLedger().listRecoverable();
    expect(reopened?.accepted).toEqual(accepted);
    expect(reopened?.accepted).not.toHaveProperty('chat');
    await expect(openLedger().prepareSend(key, prepared)).rejects.toThrow();
    await expect(openLedger().recordVerifiedAnswer(key, answer)).resolves.toMatchObject({ status: 'answer_verified' });
  });

  it('rejects malformed preparation, a foreign dispatch token and a changed target before send', async () => {
    const { prepared } = await received();
    for (const change of [
      { dispatchToken: 'foreign' }, { session: 'orca_session_id:other-target' },
      { prompt: '' }, { baseline: { entries: [null], limited: false } },
      { baseline: { entries: [{ invalid: Number.NaN }], limited: true } },
    ]) {
      await expect(openLedger().prepareSend(key, { ...prepared, ...change } as OrcaPrepared)).rejects.toThrow();
    }
    expect(await openLedger().get(key)).toMatchObject({ status: 'received' });
  });

  it('binds acceptance to every prepared field and rejects incomplete receipt evidence durably', async () => {
    const { prepared, accepted } = await received();
    const before = await openLedger().prepareSend(key, prepared);
    for (const change of [
      { version: 2 }, { dispatchToken: 'other' }, { session: 'orca_session_id:other-target' },
      { nonce: '00000000-0000-4000-8000-000000000003' }, { prompt: 'other prompt' }, { runtimeId: 'other' },
      { baseline: { ...prepared.baseline, limited: false } },
      { baseline: { ...prepared.baseline, entries: [] } }, { orcaSessionId: 'other-target' },
      { requestId: '' }, { delivery: 'pending' }, { chat: { ...chat, operationId: '' } },
      { chat: { ...chat, fence: 0.5 } },
    ]) {
      await expect(openLedger().recordSendAccepted(key, { ...accepted, ...change } as OrcaAccepted)).rejects.toThrow();
    }
    expect(await openLedger().get(key)).toEqual(before);
  });

  it('fences a prepared-only restart until positive acceptance for the original preparation', async () => {
    const { prepared, accepted } = await received();
    const first = await openLedger().prepareSend(key, prepared);
    expect(await openLedger().listRecoverable()).toEqual([first]);
    await expect(openLedger().prepareSend(key, prepared)).rejects.toThrow();
    await expect(openLedger().recordVerifiedAnswer(key, answer)).rejects.toThrow();
    const uncertain = await openLedger().markUncertain(key, 'send', 'admission_unknown', first.revision);
    expect(uncertain.uncertainty).toMatchObject({ phase: 'send', lastConfirmedStatus: 'send_prepared' });
    await expect(openLedger().prepareSend(key, prepared)).rejects.toThrow();
    await expect(openLedger().resolveSendAccepted(key, { ...accepted, runtimeId: 'other' })).rejects.toThrow();
    expect(await openLedger().get(key)).toEqual(uncertain);
    const recovered = await openLedger().resolveSendAccepted(key, accepted);
    expect(recovered).toMatchObject({ status: 'send_accepted', prepared: prepared, accepted: accepted });
    expect(recovered.uncertainty).toBeUndefined();
  });

  describe('markUncertain revision', () => {
    it('returns the current preparation or acceptance when recovery observed received', async () => {
      const recovery = openLedger();
      const writer = openLedger();
      await received();
      const observed = (await recovery.get(key))!;
      const { prepared, accepted } = evidence(observed.dispatchToken);
      const pending = await writer.prepareSend(key, prepared);
      const pendingBytes = await readFile(writer.filePath);
      const mark = () => recovery.markUncertain(key, 'send', 'admission_unknown', observed.revision);

      expect(await mark()).toEqual(pending);
      expect(await readFile(writer.filePath)).toEqual(pendingBytes);
      const admitted = await writer.recordSendAccepted(key, accepted);
      const admittedBytes = await readFile(writer.filePath);
      expect(await mark()).toEqual(admitted);
      expect(await readFile(writer.filePath)).toEqual(admittedBytes);
      expect((await writer.recordVerifiedAnswer(key, answer)).status).toBe('answer_verified');
    });

    it('returns the live claim and subsequent delivery when recovery observed outbound_prepared', async () => {
      const writer = openLedger();
      const recovery = openLedger();
      await readyOutbound();
      const observed = (await recovery.get(key))!;
      const mark = (revision: number) => recovery.markUncertain(key, 'outbound', 'reply_unknown', revision);
      // Run recovery at the exact point where the claim is durable and the callback still owns it.
      const duringClaim = vi.fn(async () => mark(observed.revision));
      const result = await writer.withOutboundClaim(key, 'live-owner', async ({ record }) => {
        const claimedBytes = await readFile(writer.filePath);
        expect(await duringClaim()).toEqual(record);
        expect(await readFile(writer.filePath)).toEqual(claimedBytes);
        expect(await recovery.get(key)).toEqual(record);
        await expect(mark(record.revision)).rejects.toThrow('orca_ledger_busy');
        return { kind: 'sent', feishuMessageId: 'test-reply' };
      });
      expect(duringClaim).toHaveBeenCalledOnce();
      await expect(duringClaim.mock.results[0]!.value).resolves.toMatchObject({
        status: 'outbound_claimed', revision: observed.revision + 1,
      });
      expect(result.record.status).toBe('outbound_sent');
      const sentBytes = await readFile(writer.filePath);
      expect(await mark(observed.revision)).toEqual(result.record);
      expect(await readFile(writer.filePath)).toEqual(sentBytes);
    });

    it('commits uncertainty against a matching outbound revision', async () => {
      const prepared = await readyOutbound();
      const result = await openLedger().markUncertain(key, 'outbound', 'reply_unknown', prepared.revision);
      expect(result).toMatchObject({ status: 'uncertain', revision: prepared.revision + 1,
        uncertainty: { phase: 'outbound', reasonCode: 'reply_unknown', lastConfirmedStatus: 'outbound_prepared' } });
      expect(await openLedger().get(key)).toEqual(result);
    });

    it('rejects malformed revisions without changing the snapshot or exposing the value', async () => {
      const ledger = openLedger();
      await received();
      const original = await readFile(ledger.filePath);
      for (const value of [undefined, null, false, '1', prompt, {}, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(ledger.markUncertain(key, 'send', 'admission_unknown', value as number))
          .rejects.toThrow(/^orca_ledger_invalid_input$/);
        expect(await readFile(ledger.filePath)).toEqual(original);
      }
    });
  });

  it('CAS rejects stale and late run outcomes without changing disk or regressing an accepted request', async () => {
    const { prepared, accepted } = await received();
    const first = (await openLedger().get(key))!;
    const pending = await openLedger().prepareSend(key, prepared);
    const retry = { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent' } as const;
    const snapshot = await readFile(openLedger().filePath);
    expect(await openLedger().recordRunOutcome(key, first.revision, retry))
      .toEqual({ applied: false, reason: 'revision_mismatch', record: pending });
    expect(await readFile(openLedger().filePath)).toEqual(snapshot);
    const admitted = await openLedger().recordSendAccepted(key, accepted);
    expect(await openLedger().recordRunOutcome(key, pending.revision, retry))
      .toEqual({ applied: false, reason: 'revision_mismatch', record: admitted });
    for (const kind of ['proven_not_sent', 'temporary_busy'] as const) {
      expect(await openLedger().recordRunOutcome(key, admitted.revision, { ...retry, kind }))
        .toEqual({ applied: false, reason: 'accepted_exists', record: admitted });
    }
    expect(await openLedger().get(key)).toEqual(admitted);
  });

  it.each(['proven_not_sent', 'temporary_busy'] as const)('records %s, then allows a new preparation for the same binding', async kind => {
    const { prepared } = await received();
    const first = (await openLedger().get(key))!;
    const retry = { kind, phase: 'send', reasonCode: kind, retryAfterMs: 987 } as const;
    expect(await openLedger().recordRunOutcome(key, first.revision, retry)).toEqual({
      applied: false, reason: 'invalid_state', record: first,
    });
    const pending = await openLedger().prepareSend(key, prepared);
    const result = await openLedger().recordRunOutcome(key, pending.revision, retry);
    expect(result).toMatchObject({ applied: true, record: { status: 'received', revision: pending.revision + 1,
      dispatchToken: first.dispatchToken, source: first.source, scopeId: first.scopeId, orcaSessionId: first.orcaSessionId,
      nextRetryAt: now + 987, lastOutcome: { kind, phase: 'send', reasonCode: kind } } });
    expect(result.record.prepared).toBeUndefined();
    expect(result.record.sendPreparedAt).toBeUndefined();
    expect(await openLedger().listRecoverable()).toEqual([result.record]);
    now += 987;
    const repeated = await openLedger().prepareSend(key, { ...prepared, runtimeId: 'new-baseline' });
    expect(repeated.nextRetryAt).toBeUndefined();
    expect(repeated.status).toBe('send_prepared');
    const capped = await openLedger().recordRunOutcome(key, repeated.revision, { ...retry, retryAfterMs: Number.MAX_SAFE_INTEGER });
    expect(capped.record.nextRetryAt).toBeGreaterThan(now);
    expect(capped.record.nextRetryAt).toBeLessThan(Number.MAX_SAFE_INTEGER);
  });

  it('persists a terminal answer outcome across restart and keeps failure fields private', async () => {
    const accepted = await accept();
    const before = (await openLedger().get(key))!;
    await expect(openLedger().recordRunOutcome(key, before.revision, {
      kind: 'terminal', phase: 'answer', reasonCode: answer.text + ' ' + prompt,
    })).rejects.toThrow(/^orca_ledger_[a-z_]+$/);
    const outcome = await openLedger().recordRunOutcome(key, before.revision, {
      kind: 'terminal', phase: 'answer', reasonCode: answer.text,
    });
    expect(outcome).toMatchObject({ applied: true, record: { status: 'failed_terminal', accepted, source,
      terminalFailure: { phase: 'answer', reasonCode: 'unclassified' }, revision: before.revision + 1 } });
    const stored = await openLedger().get(key);
    expect(stored).toEqual(outcome.record);
    expect(JSON.stringify([stored?.lastOutcome, stored?.terminalFailure])).not.toMatch(/SYNTHETIC_PRIVATE_/);
    expect(await openLedger().listRecoverable()).toEqual([]);
    await expect(openLedger().recordVerifiedAnswer(key, answer)).rejects.toThrow();
  });

  it('preserves accepted evidence through uncertainty and requires the original request and bare session', async () => {
    const accepted = await accept();
    const original = await openLedger().get(key);
    const uncertain = await openLedger().markUncertain(key, 'answer', 'wait_timeout', original!.revision);
    expect(uncertain).toMatchObject({ accepted: accepted, prepared: original!.prepared,
      uncertainty: { phase: 'answer', lastConfirmedStatus: 'send_accepted' } });
    await expect(openLedger().prepareSend(key, accepted)).rejects.toThrow();
    await expect(openLedger().resolveSendAccepted(key, { ...accepted, requestId: 'different-request' })).rejects.toThrow();
    await expect(openLedger().resolveVerifiedAnswer(key, { ...answer, requestId: 'different-request' })).rejects.toThrow();
    await expect(openLedger().resolveVerifiedAnswer(key, { ...answer, orcaSessionId: session })).rejects.toThrow();
    expect(await openLedger().get(key)).toEqual(uncertain);
    const verified = await openLedger().resolveVerifiedAnswer(key, answer);
    expect(verified).toMatchObject({ status: 'answer_verified', accepted: accepted, verifiedAnswer: answer });
    await expect(openLedger().recordVerifiedAnswer(key, { ...answer, text: 'replacement' })).rejects.toThrow();
  });

  it('persists successful request termination separately from an unverifiable answer with revision CAS', async () => {
    const accepted = await accept();
    const before = (await openLedger().get(key))!;
    const proof = { status: 'done' as const, turn: 'own' as const, outcome: 'success' as const,
      requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId, runtimeId: accepted.runtimeId };
    expect(await openLedger().recordAnswerUnverifiable(key, before.revision - 1, proof))
      .toMatchObject({ applied: false, reason: 'revision_mismatch' });
    const uncertain = await openLedger().markUncertain(key, 'answer', 'reconcile', before.revision);
    expect(await openLedger().recordAnswerUnverifiable(key, uncertain.revision,
      { ...proof, requestId: '00000000-0000-4000-8000-000000000003' }))
      .toMatchObject({ applied: false, reason: 'invalid_state', record: expect.objectContaining({
        status: 'uncertain', revision: uncertain.revision,
      }) });
    const result = await openLedger().recordAnswerUnverifiable(key, uncertain.revision, proof);
    expect(result).toMatchObject({ applied: true, record: { status: 'failed_terminal', accepted,
      answerTerminal: proof, terminalFailure: { phase: 'answer', reasonCode: 'answer_unverifiable' } } });
    expect(await openLedger().listRecoverable()).toEqual([result.record]);
    await expect(openLedger().recordRunOutcome(key, result.record.revision,
      { kind: 'terminal', phase: 'answer', reasonCode: 'answer_unverifiable' }))
      .resolves.toMatchObject({ applied: false, reason: 'invalid_state' });
    const settled = await openLedger().settleAnswerHome(key, proof);
    expect(settled).toMatchObject({ answerHomeSettled: true, answerTerminal: proof });
    expect(await openLedger().listRecoverable()).toEqual([]);
    await expect(openLedger().recordVerifiedAnswer(key, answer)).rejects.toThrow('orca_ledger_invalid_state');
  });

  it('reads an old accepted answer-reconcile row without requiring new terminal fields', async () => {
    const accepted = await accept();
    const current = (await openLedger().get(key))!;
    const oldRow = await openLedger().markUncertain(key, 'answer', 'reconcile', current.revision);
    const records = [oldRow];
    const checksum = createHash('sha256').update(JSON.stringify(records)).digest('hex');
    await writeFile(openLedger().filePath, JSON.stringify({ version: 1, records, checksum }));
    expect(await openLedger().get(key)).toEqual(oldRow);
    expect((await openLedger().get(key))?.accepted).toEqual(accepted);
    expect(await openLedger().listRecoverable()).toEqual([oldRow]);
  });

  it.each([
    { status: 'done' as const, turn: 'own' as const, outcome: 'failure' as const },
    { status: 'done' as const, turn: 'own' as const, outcome: 'cancellation' as const },
    { status: 'refused' as const, reason: 'rejected_before_turn' as const },
  ])('persists a bodyless exact request terminal for $status without creating an answer', async terminal => {
    const accepted = await accept();
    const before = (await openLedger().get(key))!;
    const proof = { ...terminal, requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId,
      runtimeId: accepted.runtimeId };
    expect(await openLedger().recordBodylessTerminal(key, before.revision - 1, proof))
      .toMatchObject({ applied: false, reason: 'revision_mismatch' });
    const result = await openLedger().recordBodylessTerminal(key, before.revision, proof);
    expect(result).toMatchObject({ applied: true, record: { status: 'failed_terminal', accepted,
      bodylessTerminal: proof, terminalFailure: { phase: 'answer', reasonCode: 'terminal' } } });
    expect(result.record.verifiedAnswer).toBeUndefined();
    expect(await openLedger().listRecoverable()).toEqual([result.record]);
    expect(await openLedger().settleBodylessHome(key, proof)).toMatchObject({ bodylessHomeSettled: true });
    expect(await openLedger().listRecoverable()).toEqual([]);
  });

  it('requires an outbound intent and a real reply ID, and fences every later attempt', async () => {
    await accept();
    await expect(openLedger().prepareOutbound(key)).rejects.toThrow();
    const verified = await openLedger().recordVerifiedAnswer(key, answer);
    expect((await claim({ kind: 'sent', feishuMessageId: 'premature' })).kind).toBe('invalid_state');
    const prepared = await openLedger().prepareOutbound(key);
    expect(await openLedger().get(key)).toEqual(prepared);
    expect(prepared.status).toBe('outbound_prepared');
    expect(prepared.sentReply).toBeUndefined();
    expect(await openLedger().prepareOutbound(key)).toEqual(prepared);
    const { record: uncertain } = await claim({ kind: 'sent', feishuMessageId: '  ' });
    expect(uncertain).toMatchObject({ verifiedAnswer: verified.verifiedAnswer, accepted: verified.accepted,
      uncertainty: { lastConfirmedStatus: 'outbound_claimed' } });
    await expect(openLedger().prepareOutbound(key)).rejects.toThrow();
    await expect(openLedger().resolveOutboundSent(key, '')).rejects.toThrow();
    const sent = await openLedger().resolveOutboundSent(key, 'reply-id');
    expect(sent).toMatchObject({ status: 'outbound_sent', sentReply: { feishuMessageId: 'reply-id' } });
    expect((await openLedger().recordInbound(input)).record).toEqual(sent);
    expect(await openLedger().resolveOutboundSent(key, 'reply-id')).toEqual(sent);
    expect(await openLedger().prepareOutbound(key)).toEqual(sent);
    await expect(openLedger().resolveOutboundSent(key, 'other-reply')).rejects.toThrow();
    await expect(openLedger().markUncertain(key, 'outbound', 'late', sent.revision)).rejects.toThrow();
    await expect(openLedger().prepareSend(key, verified.prepared!)).rejects.toThrow();
    expect(await openLedger().get(key)).toEqual(sent);
    expect(await openLedger().listRecoverable()).toEqual([]);
  });

  it('serializes competing claims and admits just one binding and one delivery intent', async () => {
    const results = await Promise.all([1, 2, 3].map(() => openLedger().recordInbound(input)));
    expect(results.filter(result => !result.duplicate)).toHaveLength(1);
    expect(results.every(result => result.record.scopeId === results[0]!.record.scopeId)).toBe(true);
    const { prepared, accepted } = evidence(results[0]!.record.dispatchToken);
    const sends = await Promise.allSettled([1, 2].map(() => openLedger().prepareSend(key, prepared)));
    expect(sends.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const receipts = await Promise.allSettled([accepted, { ...accepted, requestId: '00000000-0000-4000-8000-000000000099' }]
      .map(receipt => openLedger().recordSendAccepted(key, receipt)));
    expect(receipts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const saved = (await openLedger().get(key))!.accepted!;
    await openLedger().recordVerifiedAnswer(key, { ...answer, requestId: saved.requestId });
    const sendsOut = await Promise.allSettled([1, 2].map(() => openLedger().prepareOutbound(key)));
    expect(sendsOut.filter(result => result.status === 'fulfilled')).toHaveLength(2);
    expect((await claim({ kind: 'sent', feishuMessageId: 'reply' })).record.status).toBe('outbound_sent');
  });

  it('holds live ownership across the callback, exposes busy cross-process and suppresses redelivery', async () => {
    const invalidAttempt = vi.fn();
    await received();
    expect((await openLedger().withOutboundClaim(key, 'early', invalidAttempt)).kind).toBe('invalid_state');
    await readyOutbound();
    const result = await openLedger().withOutboundClaim(key, 'first', async ({ token, record }) => {
      expect(token).toBeTruthy();
      expect(await openLedger().get(key)).toEqual(record);
      expect(record).toMatchObject({ status: 'outbound_claimed', outboundClaim: { token, ownerId: 'first' } });
      expect((await openLedger().withOutboundClaim(key, 'second', invalidAttempt)).kind).toBe('busy');
      const directory = dirname(openLedger().filePath);
      const lock = (await readdir(directory)).find(name => name.startsWith('outbound-'))!;
      await utimes(join(directory, lock), new Date(0), new Date(0)); // A paused holder is still alive.
      expect((await child('probe')).stdout.trim()).toBe('busy');
      await expect(openLedger().resolveOutboundSent(key, 'unowned')).rejects.toThrow();
      return { kind: 'sent', feishuMessageId: 'test-reply' };
    });
    expect(result).toMatchObject({ kind: 'executed', record: { status: 'outbound_sent' } });
    expect((await openLedger().withOutboundClaim(key, 'later', invalidAttempt)).kind).toBe('already_delivered');
    expect(invalidAttempt).not.toHaveBeenCalled();
  }, 15_000);

  it('returns reconcile after the owning process exits mid-callback, until supplied a real reply ID', async () => {
    await readyOutbound();
    expect((await child('crash')).stdout.trim()).toBe('claimed');
    const next = vi.fn();
    const blocked = await openLedger().withOutboundClaim(key, 'successor', next);
    expect(blocked).toMatchObject({ kind: 'reconcile', record: { status: 'outbound_claimed' } });
    expect(await openLedger().listRecoverable()).toEqual([blocked.record]);
    expect(next).not.toHaveBeenCalled();
    expect((await openLedger().resolveOutboundSent(key, 'reconciled-id')).status).toBe('outbound_sent');
  }, 15_000);

  it('releases only proven-not-sent and temporary-busy outcomes for a new claim', async () => {
    await readyOutbound();
    const tokens = new Set<string>();
    for (const kind of ['proven_not_sent', 'temporary_busy', 'terminal'] as const) {
      const outcome = await openLedger().withOutboundClaim(key, 'owner', async ({ token }) => {
        tokens.add(token);
        return { kind, reasonCode: kind };
      });
      expect(outcome.record).toMatchObject({
        status: kind === 'terminal' ? 'failed_terminal' : 'outbound_prepared',
        lastOutcome: { kind, phase: 'outbound', reasonCode: kind },
      });
      expect(outcome.record.outboundClaim).toBeUndefined();
    }
    expect(tokens.size).toBe(3);
    const next = vi.fn();
    expect((await openLedger().withOutboundClaim(key, 'later', next)).kind).toBe('invalid_state');
    expect(next).not.toHaveBeenCalled();
    expect(await openLedger().listRecoverable()).toEqual([]);
  });

  it.each(['throw', 'uncertain', 'unsafe outcome'] as const)('fences %s without storing exception text', async kind => {
    await readyOutbound();
    const outcome = await openLedger().withOutboundClaim(key, 'owner', async () => {
      if (kind === 'throw') throw new Error(answer.text);
      if (kind === 'unsafe outcome') return { kind: 'proven_not_sent', reasonCode: 'private ' + prompt };
      return { kind, reasonCode: 'reply_unknown' };
    });
    expect(outcome.record.status).toBe('uncertain');
    expect(outcome.record.uncertainty?.lastConfirmedStatus).toBe('outbound_claimed');
    expect(outcome.record.uncertainty?.reasonCode).not.toContain(prompt);
    expect(outcome.record.uncertainty?.reasonCode).not.toContain(answer.text);
    expect(await openLedger().get(key)).toEqual(outcome.record);
    const next = vi.fn();
    expect((await openLedger().withOutboundClaim(key, 'later', next)).kind).toBe('reconcile');
    expect(next).not.toHaveBeenCalled();
  });

  it('keeps distinct keys from independent Node writers across process exit and reopen', async () => {
    const results = await Promise.all([child('left'), child('right')]);
    expect(results.map(result => result.stdout.trim()).sort()).toEqual(['duplicate', 'first']);
    const records = await openLedger().listRecoverable();
    expect(records.map(item => item.sourceMessageId).sort()).toEqual(['left', 'right', 'shared']);
    expect(new Set(records.map(item => item.dispatchToken)).size).toBe(3);
  }, 15_000);

  it('retains a burst of concurrent receives and prepared transitions across independent instances', async () => {
    const keys = Array.from({ length: 32 }, (_, index) => 'batch-' + index);
    await Promise.all(keys.map(async messageId => {
      const received = await openLedger().recordInbound({ ...input, source: { ...source, messageId } });
      await openLedger().prepareSend(received.record.key, evidence(received.record.dispatchToken).prepared);
    }));
    const rows = await openLedger().listRecoverable();
    expect(rows.map(row => row.sourceMessageId).sort()).toEqual(keys.sort());
    expect(rows.every(row => row.status === 'send_prepared' && row.revision === 2)).toBe(true);
  });

  it('lists by original receive time and then key across reopen, excluding delivered records', async () => {
    await accept();
    await openLedger().recordVerifiedAnswer(key, answer);
    await openLedger().prepareOutbound(key);
    await claim({ kind: 'sent', feishuMessageId: 'done' });
    for (const [id, time] of [['z', 1200], ['b', 1100], ['a', 1100]] as const) {
      now = time;
      await openLedger().recordInbound({ ...input, source: { ...source, messageId: id } });
    }
    expect((await openLedger().listRecoverable()).map(row => row.sourceMessageId)).toEqual(['a', 'b', 'z']);
  });

  it('never promotes an orphaned partial temp file over the last committed snapshot', async () => {
    const first = await openLedger().recordInbound(input);
    const path = openLedger().filePath;
    await writeFile(join(dirname(path), '.' + basename(path) + '.tmp-interrupted'), '{"version":');
    expect(await openLedger().get(key)).toEqual(first.record);
    await rm(path);
    await expect(openLedger().get(key)).rejects.toThrow('orca_ledger_invalid_snapshot');
    await expect(openLedger().recordInbound(input)).rejects.toThrow('orca_ledger_invalid_snapshot');
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses damaged or inconsistent snapshots on read and write without changing their bytes', async () => {
    await accept();
    const path = openLedger().filePath;
    const good = await readFile(path, 'utf8');
    const snapshot = JSON.parse(good);
    const truncated = good.slice(0, good.length >> 1);
    const tampered = good.replace(prompt, 'CHANGED_PRIVATE_PROMPT');
    const badRecord = { ...snapshot.records[0], status: 'outbound_sent' };
    const records = [badRecord];
    const inconsistent = { ...snapshot, records,
      checksum: createHash('sha256').update(JSON.stringify(records)).digest('hex') };
    for (const bytes of ['', truncated, prompt, '{}', tampered,
      JSON.stringify({ ...snapshot, version: 77 }), JSON.stringify(inconsistent)]) {
      await writeFile(path, bytes);
      await expect(openLedger().get(key)).rejects.toThrow();
      await expect(openLedger().recordInbound(input)).rejects.toThrow();
      expect(await readFile(path, 'utf8')).toBe(bytes);
    }
  });

  it('keeps private text out of product logs and error messages', async () => {
    const logs = (['log', 'debug', 'info', 'warn', 'error'] as const)
      .map(method => vi.spyOn(console, method).mockImplementation(() => {}));
    await accept();
    const verified = await openLedger().recordVerifiedAnswer(key, answer);
    const messages: string[] = [];
    for (const operation of [
      () => openLedger().recordVerifiedAnswer(key, { ...answer, text: prompt }),
      () => openLedger().markUncertain(key, 'outbound', 'unsafe ' + answer.text, verified.revision),
      () => openLedger().prepareOutbound(prompt),
      async () => {
        await writeFile(openLedger().filePath, '{"' + prompt + '":"' + answer.text + '" broken');
        await openLedger().listRecoverable();
      },
    ]) {
      const error = await operation().then(() => undefined, failure => failure);
      expect(error).toBeInstanceOf(Error);
      messages.push(error.message);
    }
    const output = JSON.stringify([messages, logs.map(spy => spy.mock.calls)]);
    expect(output).not.toContain(prompt);
    expect(output).not.toContain(answer.text);
  });
});

it('checks authorization under the final claim lock and records a denial without ever acquiring a claim', async () => {
  const pending = await readyOutbound();
  const attempt = vi.fn(async () => ({ kind: 'sent' as const, feishuMessageId: 'om_forbidden' }));
  const allowed = vi.fn(() => false);
  const result = await openLedger().withOutboundClaim(key, 'test-owner', attempt, allowed);
  expect(allowed).toHaveBeenCalledWith(pending.source);
  expect(attempt).not.toHaveBeenCalled();
  expect(result).toMatchObject({ kind: 'denied', record: {
    revision: pending.revision + 1, status: 'failed_terminal', accepted: pending.accepted, verifiedAnswer: pending.verifiedAnswer,
    terminalFailure: { phase: 'outbound', reasonCode: 'authorization_denied' },
  } });
  const reopened = await openLedger().get(key);
  expect(reopened).toEqual(result.record);
  expect(reopened?.outboundClaim).toBeUndefined();
  expect(reopened?.sentReply).toBeUndefined();
});
