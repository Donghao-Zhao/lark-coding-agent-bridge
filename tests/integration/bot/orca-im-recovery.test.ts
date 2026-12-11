import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, expect, it, vi } from 'vitest';
import { OrcaImDispatcher } from '../../../src/bot/orca-im-dispatcher';
import { createOrcaMessageLedger, orcaLedgerRootDir } from '../../../src/bot/orca-ledger';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import type { AgentEvent } from '../../../src/agent/types';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';
import { inspectPreparedOrcaHome, recoverOrcaHomeAcceptance } from '../../../src/agent/orca/checkpoint';
import { acquireOrcaHome } from '../../../src/agent/orca/home-lock';
import type { OrcaLedgerSource } from '../../../src/bot/orca-ledger';
import { runOrcaAnswerRecovery } from '../../../src/cli/commands/orca-answer-recovery';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { resolveAppPaths } from '../../../src/config/app-paths';

const dispatchers: OrcaImDispatcher[] = [];
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
afterEach(async () => {
  await Promise.all(dispatchers.splice(0).map(d => d.stop()));
  await tmp?.cleanup();
  vi.unstubAllEnvs();
});

async function preparedMessage(sourceOverride?: OrcaLedgerSource, serviceRoot = false) {
  tmp = await createTmpProfile('orca-im-recovery-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  const appId = 'cli_test';
  const target = 'synthetictarget';
  const session = `orca_session_id:${target}`;
  const ledgerRoot = serviceRoot ? orcaLedgerRootDir(tmp.root, appId) : tmp.profile;
  const ledger = createOrcaMessageLedger({ rootDir: ledgerRoot });
  const source = sourceOverride ?? { appId, messageId: 'om_in', replyToMessageId: 'om_in', chatId: 'oc_test',
    chatType: 'group' as const, senderId: 'ou_reader' };
  const { record } = await ledger.recordInbound({ source, scopeId: source.chatId, inboundText: 'question', orcaSessionId: target });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, session, record.inboundText);
  const pending = await ledger.prepareSend(record.key, prepared);
  const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: target, delivery: 'admitted_submitted' as const };
  const agent = new FakeAgentAdapter({ id: 'orca' });
  const reply = vi.fn(async (_request: unknown) => ({ code: 0, data: { message_id: 'om_reply' } }));
  const channel = { rawClient: { im: { v1: { message: { reply } } } } } as unknown as LarkChannel;
  function reopen(configuredSession = session) {
    const reopened = createOrcaMessageLedger({ rootDir: ledgerRoot });
    const dispatcher = new OrcaImDispatcher({ channel, agent, session: configuredSession, appId, ledger: reopened, allowed: () => true });
    dispatchers.push(dispatcher);
    return { dispatcher, reopened };
  }
  return { ledger, pending, accepted, reopen, agent, reply, source, ledgerRoot };
}

async function installAcceptedHome(h: Awaited<ReturnType<typeof preparedMessage>>) {
  const home = await acquireOrcaHome(h.accepted.orcaSessionId, h.accepted.nonce);
  await home.recordAcceptance(h.accepted);
  await home.preserve();
}

function targetedSource(messageId: string, withOrigin = true): OrcaLedgerSource {
  const source: OrcaLedgerSource = { appId: 'cli_test', messageId, replyToMessageId: messageId,
    chatId: 'oc_targeted', chatType: 'p2p', senderId: 'ou_reader' };
  if (withOrigin) source.original = { appId: source.appId, chatId: source.chatId, chatType: 'p2p',
    senderOpenId: 'ou_reader', senderType: 'user' };
  return source;
}

async function addAcceptedRow(ledger: ReturnType<typeof createOrcaMessageLedger>, messageId: string, text: string,
  session = 'orca_session_id:synthetictarget') {
  const source = targetedSource(messageId);
  const { record } = await ledger.recordInbound({ source, scopeId: source.chatId, inboundText: text,
    orcaSessionId: session.slice('orca_session_id:'.length) });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, session, text);
  await ledger.prepareSend(record.key, prepared);
  const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: session.slice('orca_session_id:'.length),
    delivery: 'admitted_submitted' as const };
  await ledger.recordSendAccepted(record.key, accepted);
  return { record: await ledger.get(record.key), accepted, source };
}

async function configureLiveServiceRegistry(session: string, appId = 'cli_test') {
  const profile = 'synthetic-orca-service';
  const paths = resolveAppPaths({ rootDir: tmp.root, profile });
  const profileConfig = createDefaultProfileConfig({ agentKind: 'orca', orca: { session },
    accounts: { app: { id: appId, tenant: 'feishu', secret: 'synthetic-only' } } });
  await saveRootConfig(createRootConfig(profile, profileConfig), paths.configFile);
  await mkdir(paths.registryDir, { recursive: true });
  await writeFile(paths.userRegistryFile, JSON.stringify({ entries: [{ id: 'a1b2', pid: process.pid,
    appId, tenant: 'feishu', profileName: profile, agentKind: 'orca', configPath: paths.configFile,
    startedAt: new Date().toISOString(), version: 'synthetic' }] }));
  return profile;
}

function resumeAgent(h: Awaited<ReturnType<typeof preparedMessage>>, timeoutAfterCommit = false, completeHome = false) {
  const run = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = run(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'resume') throw new Error('test expected original accepted request');
    return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
      const verified = { text: 'verified answer', requestId: cp.accepted.requestId, orcaSessionId: cp.accepted.orcaSessionId };
      if (completeHome) {
        const home = await acquireOrcaHome(cp.accepted.orcaSessionId, cp.accepted.nonce, cp.accepted);
        await home.recordVerification(cp.accepted, verified);
        await cp.onVerified(verified);
        await home.release();
      } else await cp.onVerified(verified);
      if (timeoutAfterCommit) {
        yield { type: 'error', message: 'synthetic local deadline', terminationReason: 'timeout', orcaDisposition: 'resume_wait' };
      } else {
        yield { type: 'final_text', content: 'verified answer' };
        yield { type: 'done', terminationReason: 'normal' };
      }
    })() });
  });
}

it.each([
  ['shared successful turn', 'shared', 'success'],
  ['shared non-own failure', 'shared', 'failure'],
] as const)('does not treat a %s as terminal authority or release Home', async (_label, turn, outcome) => {
  const h = await preparedMessage();
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  await installAcceptedHome(h);
  const bSource = { ...h.source, messageId: 'om_B', replyToMessageId: 'om_B' };
  const { record: b } = await h.ledger.recordInbound({ source: bSource, scopeId: h.pending.scopeId,
    inboundText: 'adjacent B', orcaSessionId: h.accepted.orcaSessionId });
  const proof = { status: 'done' as const, turn, outcome: outcome as 'success' | 'failure',
    requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId, runtimeId: h.accepted.runtimeId };
  let homeProofPersisted = false;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const original = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = original(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'resume') throw new Error('test expected the original accepted request');
    return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
      expect(await cp.onTerminal?.(proof, async () => { homeProofPersisted = true; })).toBe(false);
      yield { type: 'error', message: 'shared/non-own terminal is not exclusive', terminationReason: 'failed',
        orcaDisposition: 'reconcile' };
      finish();
    })() });
  });
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await finished;
  await dispatcher.stop();
  expect(homeProofPersisted).toBe(false);
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'uncertain', accepted: h.accepted,
    uncertainty: { phase: 'answer', lastConfirmedStatus: 'send_accepted' } });
  expect((await reopened.get(h.pending.key))?.stoppedTerminal).toBeUndefined();
  expect(await reopened.get(b.key)).toEqual(b);
  expect(h.reply).not.toHaveBeenCalled();
  expect(h.agent.runOptions).toHaveLength(1);
  expect(h.agent.runOptions[0]?.orcaCheckpoint).toMatchObject({ mode: 'resume', accepted: { requestId: h.accepted.requestId } });
  await expect(acquireOrcaHome(h.accepted.orcaSessionId, randomUUID()))
    .rejects.toMatchObject({ disposition: 'reconcile' });
});

it('reads but refuses a legacy shared stoppedTerminal without unlocking or advancing adjacent B', async () => {
  const h = await preparedMessage();
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  await installAcceptedHome(h);
  const bSource = { ...h.source, messageId: 'om_legacy_B', replyToMessageId: 'om_legacy_B' };
  const { record: b } = await h.ledger.recordInbound({ source: bSource, scopeId: h.pending.scopeId,
    inboundText: 'legacy adjacent B', orcaSessionId: h.accepted.orcaSessionId });
  const shared = { status: 'done' as const, turn: 'shared' as const, outcome: 'success' as const,
    requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId, runtimeId: h.accepted.runtimeId };
  const envelope = JSON.parse(await readFile(h.ledger.filePath, 'utf8'));
  const records = envelope.records.map((record: Record<string, unknown>) => record.key === h.pending.key
    ? { ...record, stoppedTerminal: shared } : record);
  const checksum = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  await writeFile(h.ledger.filePath, JSON.stringify({ version: envelope.version, records, checksum }));
  const { dispatcher, reopened } = h.reopen();
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'send_accepted', stoppedTerminal: shared });
  await dispatcher.start();
  await dispatcher.stop();
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'send_accepted', stoppedTerminal: shared });
  expect(await reopened.get(b.key)).toEqual(b);
  expect(h.agent.runOptions).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
  await expect(acquireOrcaHome(h.accepted.orcaSessionId, randomUUID()))
    .rejects.toMatchObject({ disposition: 'reconcile' });
});

it('loads a legacy exact own-failure stoppedTerminal and completes bodyless Home cleanup', async () => {
  const h = await preparedMessage(targetedSource('om_legacy_own_failure'));
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  await installAcceptedHome(h);
  const proof = { status: 'done' as const, turn: 'own' as const, outcome: 'failure' as const,
    requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId, runtimeId: h.accepted.runtimeId };
  const envelope = JSON.parse(await readFile(h.ledger.filePath, 'utf8'));
  const records = envelope.records.map((record: Record<string, unknown>) => record.key === h.pending.key
    ? { ...record, stoppedTerminal: proof } : record);
  const checksum = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  await writeFile(h.ledger.filePath, JSON.stringify({ version: envelope.version, records, checksum }));
  const { dispatcher, reopened } = h.reopen();
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'send_accepted', stoppedTerminal: proof });
  await dispatcher.start();
  await vi.waitFor(async () => expect((await reopened.get(h.pending.key))?.bodylessHomeSettled).toBe(true),
    { timeout: 3000, interval: 20 });
  await dispatcher.stop();
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'failed_terminal', stoppedTerminal: proof,
    bodylessTerminal: proof, bodylessHomeSettled: true, terminalFailure: { reasonCode: 'terminal' } });
  expect(h.agent.runOptions).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
  await expect(readlink(join(tmp.root, '.lark-channel', 'registry', 'locks', 'orca-ask',
    h.accepted.orcaSessionId + '.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('resumes only the explicitly targeted legacy answer row and leaves every other row untouched', async () => {
  const source = targetedSource('om_target_A');
  const h = await preparedMessage(source);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const uncertain = await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', h.pending.revision + 1);
  await installAcceptedHome(h);
  const { record: pending } = await h.ledger.recordInbound({ source: targetedSource('om_pending_B'), scopeId: source.chatId,
    inboundText: 'pending B', orcaSessionId: h.accepted.orcaSessionId });
  const { record: uncertainC, accepted: acceptedC } = await addAcceptedRow(h.ledger, 'om_uncertain_C', 'uncertain C');
  const uncertainAfter = await h.ledger.markUncertain(uncertainC!.key, 'answer', 'reconcile', uncertainC!.revision);
  const { record: sentD, accepted: acceptedD } = await addAcceptedRow(h.ledger, 'om_sent_D', 'sent D');
  await h.ledger.recordVerifiedAnswer(sentD!.key, { text: 'already sent', requestId: acceptedD.requestId,
    orcaSessionId: acceptedD.orcaSessionId });
  await h.ledger.prepareOutbound(sentD!.key);
  await h.ledger.withOutboundClaim(sentD!.key, 'fixture-owner', async () => ({ kind: 'sent', feishuMessageId: 'om_reply_D' }));
  resumeAgent(h, false, true);
  const { dispatcher, reopened } = h.reopen();
  expect(await inspectPreparedOrcaHome(h.accepted)).toBe('orphaned');
  expect(await recoverOrcaHomeAcceptance(h.pending.prepared!)).toEqual(h.accepted);
  expect(await dispatcher.recoverAnswerOnce('other-app', source.messageId)).toBe('refused');
  expect(await dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('recovered');
  expect(await dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('refused');
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'outbound_sent',
    verifiedAnswer: { text: 'verified answer', requestId: h.accepted.requestId } });
  expect(await reopened.get(pending.key)).toEqual(pending);
  expect(await reopened.get(uncertainC!.key)).toEqual(uncertainAfter);
  expect(await reopened.get(sentD!.key)).toMatchObject({ status: 'outbound_sent', sentReply: { feishuMessageId: 'om_reply_D' } });
  expect(h.agent.runOptions).toHaveLength(1);
  expect(h.agent.runOptions[0]?.orcaCheckpoint).toMatchObject({ mode: 'resume', accepted: { requestId: h.accepted.requestId } });
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(h.reply.mock.calls[0]?.[0]).toMatchObject({ path: { message_id: source.messageId },
    data: { uuid: h.pending.dispatchToken, content: expect.stringContaining('verified answer') } });
});

it('does not auto-trigger old accepted answer uncertainty on normal dispatcher start', async () => {
  const source = targetedSource('om_no_auto_recovery');
  const h = await preparedMessage(source);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const accepted = (await h.ledger.get(h.pending.key))!;
  const uncertain = await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', accepted.revision);
  await installAcceptedHome(h);
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await dispatcher.stop();
  expect(await reopened.get(h.pending.key)).toEqual(uncertain);
  expect(h.agent.runOptions).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
  await expect(acquireOrcaHome(h.accepted.orcaSessionId, randomUUID()))
    .rejects.toMatchObject({ disposition: 'reconcile' });
});

it('refuses targeted recovery when the source route lacks original identity evidence', async () => {
  const source = targetedSource('om_ambiguous_route', false);
  const h = await preparedMessage(source);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const accepted = (await h.ledger.get(h.pending.key))!;
  const uncertain = await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', accepted.revision);
  await installAcceptedHome(h);
  const { dispatcher, reopened } = h.reopen();
  expect(await dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('refused');
  expect(await reopened.get(h.pending.key)).toEqual(uncertain);
  expect(h.agent.runOptions).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
});

it('refuses targeted recovery when the persisted original prompt no longer matches acceptance', async () => {
  const source = targetedSource('om_changed_prompt');
  const h = await preparedMessage(source);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const accepted = (await h.ledger.get(h.pending.key))!;
  await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', accepted.revision);
  await installAcceptedHome(h);
  const envelope = JSON.parse(await readFile(h.ledger.filePath, 'utf8'));
  const records = envelope.records.map((record: Record<string, unknown>) => record.key === h.pending.key
    ? { ...record, inboundText: 'changed after acceptance' } : record);
  const checksum = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  await writeFile(h.ledger.filePath, JSON.stringify({ version: envelope.version, records, checksum }));
  const { dispatcher, reopened } = h.reopen();
  expect(await dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('refused');
  expect((await reopened.get(h.pending.key))?.inboundText).toBe('changed after acceptance');
  expect(h.agent.runOptions).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
});

it('refuses targeted recovery when configured Home, receipt, or current lock ownership is ambiguous', async () => {
  const source = targetedSource('om_ambiguous_home');
  const h = await preparedMessage(source);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const accepted = (await h.ledger.get(h.pending.key))!;
  const uncertain = await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', accepted.revision);
  await installAcceptedHome(h);

  const wrongHome = h.reopen('orca_session_id:other_home');
  expect(await wrongHome.dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('refused');
  expect(await wrongHome.reopened.get(h.pending.key)).toEqual(uncertain);

  const leasePath = join(tmp.root, '.lark-channel', 'registry', 'locks', 'orca-ask', h.accepted.orcaSessionId + '.lock');
  const leaseDir = await readlink(leasePath);
  await writeFile(join(leaseDir, 'acceptance'), '{}');
  const badReceipt = h.reopen();
  expect(await badReceipt.dispatcher.recoverAnswerOnce('cli_test', source.messageId)).toBe('refused');
  expect(await badReceipt.reopened.get(h.pending.key)).toEqual(uncertain);
});

it('refuses targeted recovery while another live owner still holds Home', async () => {
  const live = await preparedMessage(targetedSource('om_live_owner'));
  await live.ledger.recordSendAccepted(live.pending.key, live.accepted);
  const liveRecord = (await live.ledger.get(live.pending.key))!;
  const liveUncertain = await live.ledger.markUncertain(live.pending.key, 'answer', 'reconcile', liveRecord.revision);
  const liveHome = await acquireOrcaHome(live.accepted.orcaSessionId, live.accepted.nonce);
  await liveHome.recordAcceptance(live.accepted);
  const liveDispatcher = live.reopen();
  expect(await liveDispatcher.dispatcher.recoverAnswerOnce('cli_test', live.source.messageId)).toBe('refused');
  expect(await liveDispatcher.reopened.get(live.pending.key)).toEqual(liveUncertain);
  expect(live.agent.runOptions).toHaveLength(0);
  expect(live.reply).not.toHaveBeenCalled();
});

it('serves the CLI recovery request through the already-running bridge dispatcher exactly once', async () => {
  const sourceA = targetedSource('om_service_A');
  const h = await preparedMessage(sourceA, true);
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const acceptedARow = (await h.ledger.get(h.pending.key))!;
  const uncertainA = await h.ledger.markUncertain(h.pending.key, 'answer', 'reconcile', acceptedARow.revision);
  await installAcceptedHome(h);

  const { record: b, accepted: acceptedB } = await addAcceptedRow(h.ledger, 'om_service_B', 'service B');
  const uncertainB = await h.ledger.markUncertain(b!.key, 'answer', 'reconcile', b!.revision);
  const profile = await configureLiveServiceRegistry(h.accepted.session);
  const originalRun = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = originalRun(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'resume') throw new Error('operator recovery must resume an accepted request');
    if (cp.accepted.requestId === h.accepted.requestId) {
      return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
        const verified = { text: 'service answer A', requestId: h.accepted.requestId,
          orcaSessionId: h.accepted.orcaSessionId };
        const home = await acquireOrcaHome(h.accepted.orcaSessionId, h.accepted.nonce, h.accepted);
        await home.recordVerification(h.accepted, verified);
        await cp.onVerified(verified);
        await home.release();
        yield { type: 'final_text', content: verified.text };
        yield { type: 'done', terminationReason: 'normal' };
      })() });
    }
    if (cp.accepted.requestId === acceptedB.requestId) {
      return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'error', message: 'synthetic deferred original wait', terminationReason: 'timeout',
          orcaDisposition: 'resume_wait' };
      })() });
    }
    throw new Error('operator recovery selected an unrelated request');
  });

  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await runOrcaAnswerRecovery({ rootDir: tmp.root, profile, appId: 'cli_test',
      sourceMessageId: sourceA.messageId, timeoutMs: 5000 })).toBe('recovered');
    expect(await runOrcaAnswerRecovery({ rootDir: tmp.root, profile, appId: 'cli_test',
      sourceMessageId: sourceA.messageId, timeoutMs: 5000 })).toBe('refused');
    expect(await runOrcaAnswerRecovery({ rootDir: tmp.root, profile, appId: 'cli_test',
      sourceMessageId: 'missing_service_source', timeoutMs: 5000 })).toBe('refused');
    const homeB = await acquireOrcaHome(acceptedB.orcaSessionId, acceptedB.nonce);
    await homeB.recordAcceptance(acceptedB);
    await homeB.preserve();
    expect(await runOrcaAnswerRecovery({ rootDir: tmp.root, profile, appId: 'cli_test',
      sourceMessageId: 'om_service_B', timeoutMs: 5000 })).toBe('deferred');
  } finally { output.mockRestore(); }

  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'outbound_sent',
    verifiedAnswer: { text: 'service answer A', requestId: h.accepted.requestId } });
  expect(await reopened.get(b!.key)).toEqual(uncertainB);
  expect(h.agent.runOptions.map(opts => opts.orcaCheckpoint?.mode)).toEqual(['resume', 'resume']);
  expect(h.agent.runOptions.map(opts => opts.orcaCheckpoint?.mode === 'resume'
    ? opts.orcaCheckpoint.accepted.requestId : undefined)).toEqual([h.accepted.requestId, acceptedB.requestId]);
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(h.reply.mock.calls[0]?.[0]).toMatchObject({ path: { message_id: sourceA.messageId },
    data: { content: expect.stringContaining('service answer A') } });
  await expect(acquireOrcaHome(acceptedB.orcaSessionId, randomUUID()))
    .rejects.toMatchObject({ disposition: 'reconcile' });
});

it('recovers terminal cleanup after ledger persistence and runs a healthy adjacent B', async () => {
  const h = await preparedMessage(targetedSource('om_01_answer_failure'));
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const acceptedRow = (await h.ledger.get(h.pending.key))!;
  const proof = { status: 'done' as const, turn: 'own' as const, outcome: 'success' as const,
    requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId, runtimeId: h.accepted.runtimeId };
  const terminal = await h.ledger.recordAnswerUnverifiable(h.pending.key, acceptedRow.revision, proof);
  expect(terminal.applied).toBe(true);
  await installAcceptedHome(h); // Simulates death after ledger terminal persistence but before Home proof/release.
  const bSource = targetedSource('om_02_healthy_B');
  const { record: b } = await h.ledger.recordInbound({ source: bSource, scopeId: bSource.chatId,
    inboundText: 'healthy B', orcaSessionId: h.accepted.orcaSessionId });
  const original = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = original(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'new') throw new Error('expected healthy B to use a new request');
    return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
      const prepared = syntheticOrcaPreparation(opts.runId, h.accepted.session, opts.prompt);
      await cp.beforeSend(prepared);
      await cp.claimSend?.(prepared.nonce);
      const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: h.accepted.orcaSessionId,
        delivery: 'admitted_submitted' as const };
      await cp.onAccepted(accepted);
      const verified = { text: 'answer B', requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId };
      await cp.onVerified(verified);
      yield { type: 'final_text', content: verified.text };
      yield { type: 'done', terminationReason: 'normal' };
    })() });
  });
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await vi.waitFor(async () => expect((await reopened.get(b.key))?.status).toBe('outbound_sent'), { timeout: 3000 });
  expect(await reopened.get(h.pending.key)).toMatchObject({ status: 'failed_terminal',
    terminalFailure: { reasonCode: 'answer_unverifiable' }, answerHomeSettled: true, answerTerminal: proof });
  expect(await reopened.get(b.key)).toMatchObject({ status: 'outbound_sent',
    verifiedAnswer: { text: 'answer B' }, sentReply: { feishuMessageId: 'om_reply' } });
  expect(h.agent.runOptions).toHaveLength(1);
  expect(h.agent.runOptions[0]?.orcaCheckpoint?.mode).toBe('new');
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(h.reply.mock.calls[0]?.[0]).toMatchObject({ path: { message_id: bSource.messageId },
    data: { content: expect.stringContaining('answer B') } });
});

it('settles A after Home release without deleting B\'s replacement lease', async () => {
  const h = await preparedMessage(targetedSource('om_01_terminal_A'));
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const acceptedA = (await h.ledger.get(h.pending.key))!;
  const proofA = { status: 'done' as const, turn: 'own' as const, outcome: 'success' as const,
    requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId, runtimeId: h.accepted.runtimeId };
  expect((await h.ledger.recordAnswerUnverifiable(h.pending.key, acceptedA.revision, proofA)).applied).toBe(true);
  await installAcceptedHome(h);
  const homeA = await acquireOrcaHome(h.accepted.orcaSessionId, h.accepted.nonce, h.accepted);
  await homeA.recordStoppedTerminal(h.accepted, proofA);
  await homeA.release(); // Simulates process death after Home release but before the ledger cleanup bit.

  const { record: b, accepted: acceptedB, source: sourceB } = await addAcceptedRow(h.ledger, 'om_02_healthy_B', 'healthy B');
  const homeB = await acquireOrcaHome(acceptedB.orcaSessionId, acceptedB.nonce);
  await homeB.recordAcceptance(acceptedB);
  await homeB.preserve();
  const original = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = original(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'resume' || cp.accepted.requestId !== acceptedB.requestId) {
      throw new Error('expected B to resume only its own accepted request');
    }
    return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
      const verified = { text: 'answer B', requestId: acceptedB.requestId, orcaSessionId: acceptedB.orcaSessionId };
      const home = await acquireOrcaHome(acceptedB.orcaSessionId, acceptedB.nonce, acceptedB);
      await home.recordVerification(acceptedB, verified);
      await cp.onVerified(verified);
      await home.release();
      yield { type: 'final_text', content: verified.text };
      yield { type: 'done', terminationReason: 'normal' };
    })() });
  });
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await vi.waitFor(async () => expect((await reopened.get(b!.key))?.status).toBe('outbound_sent'), { timeout: 3000 });
  expect(await reopened.get(h.pending.key)).toMatchObject({ answerHomeSettled: true,
    terminalFailure: { reasonCode: 'answer_unverifiable' } });
  expect(await reopened.get(b!.key)).toMatchObject({ status: 'outbound_sent', sentReply: { feishuMessageId: 'om_reply' } });
  expect(h.agent.runOptions).toHaveLength(1);
  expect(h.agent.runOptions[0]?.orcaCheckpoint).toMatchObject({ mode: 'resume', accepted: { requestId: acceptedB.requestId } });
  expect(await recoverOrcaHomeAcceptance(b!.prepared!)).toBeUndefined();
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(h.reply.mock.calls[0]?.[0]).toMatchObject({ path: { message_id: sourceB.messageId },
    data: { content: expect.stringContaining('answer B') } });
});

it('delivers a durably verified answer after a local timeout without another incoming message', async () => {
  const h = await preparedMessage();
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  resumeAgent(h, true);
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await vi.waitFor(async () => expect((await reopened.get(h.pending.key))?.status).toBe('outbound_sent'), { timeout: 3500 });
  expect(h.agent.runOptions.map(o => o.orcaCheckpoint?.mode)).toEqual(['resume']);
  expect(h.reply).toHaveBeenCalledTimes(1);
});

it('discovers acceptance written by the departing owner after the successor observed preparation', async () => {
  const h = await preparedMessage();
  resumeAgent(h);
  const { dispatcher, reopened } = h.reopen();
  const get = vi.spyOn(reopened, 'get');
  await dispatcher.start();
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith(h.pending.key));
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('outbound_sent'), { timeout: 3500 });
  expect(h.agent.runOptions.map(o => o.orcaCheckpoint?.mode === 'resume' && o.orcaCheckpoint.accepted.requestId)).toEqual([h.accepted.requestId]);
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(get.mock.calls.length).toBeLessThan(15);
});

it('leaves prepared work untouched so an existing sender can still persist its receipt', async () => {
  const h = await preparedMessage();
  const { dispatcher, reopened } = h.reopen();
  const get = vi.spyOn(reopened, 'get');
  await dispatcher.start();
  await vi.waitFor(() => expect(get).toHaveBeenCalledWith(h.pending.key));
  await dispatcher.stop();
  expect(await reopened.get(h.pending.key)).toEqual(h.pending);
  expect(h.agent.runs).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
  expect((await h.ledger.recordSendAccepted(h.pending.key, h.accepted)).status).toBe('send_accepted');
});

it('marks a matching relinquished preparation uncertain while preserving the Home fence', async () => {
  const h = await preparedMessage();
  const { prepared } = h.pending;
  const lease = await acquireOrcaHome(h.accepted.orcaSessionId, prepared!.nonce);
  await lease.preserve();
  const { dispatcher, reopened } = h.reopen();
  await dispatcher.start();
  await vi.waitFor(async () => expect((await reopened.get(h.pending.key))?.status).toBe('uncertain'), { timeout: 2100 });
  const row = await reopened.get(h.pending.key);
  expect(row?.uncertainty).toMatchObject({ phase: 'send', lastConfirmedStatus: 'send_prepared', reasonCode: 'admission_unknown' });
  expect(row?.prepared?.nonce).toBe(prepared!.nonce);
  await expect(acquireOrcaHome(h.accepted.orcaSessionId, randomUUID())).rejects.toMatchObject({ disposition: 'reconcile' });
  expect(h.agent.runs).toHaveLength(0);
  expect(h.reply).not.toHaveBeenCalled();
});

it('resumes a receipt committed before the orphan uncertainty CAS', async () => {
  const h = await preparedMessage();
  const lease = await acquireOrcaHome(h.accepted.orcaSessionId, h.accepted.nonce);
  await lease.preserve();
  resumeAgent(h);
  const { dispatcher, reopened } = h.reopen();
  const mark = reopened.markUncertain;
  const reconcile = vi.spyOn(reopened, 'markUncertain').mockImplementationOnce(async (...args) => {
    await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
    return mark(...args);
  });
  await dispatcher.start();
  await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('outbound_sent'), { timeout: 3500 });
  expect(reconcile).toHaveBeenCalledWith(h.pending.key, 'send', 'admission_unknown', h.pending.revision);
  expect(h.agent.runOptions.map(o => o.orcaCheckpoint?.mode === 'resume' && o.orcaCheckpoint.accepted.requestId)).toEqual([h.accepted.requestId]);
  expect(h.reply).toHaveBeenCalledTimes(1);
});

it('delivers a previously verified answer once when two instances recover it together', async () => {
  const h = await preparedMessage();
  const { key } = h.pending;
  await h.ledger.recordSendAccepted(key, h.accepted);
  await h.ledger.recordVerifiedAnswer(key, {
    text: '**Recovered**', requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId,
  });
  const first = h.reopen();
  const second = h.reopen();
  await Promise.all([first.dispatcher.start(), second.dispatcher.start()]);
  await vi.waitFor(async () => expect((await first.reopened.get(key))?.sentReply?.feishuMessageId).toBe('om_reply'));
  await Promise.all([first.dispatcher.stop(), second.dispatcher.stop()]);
  expect(h.reply).toHaveBeenCalledTimes(1);
  expect(h.agent.runs).toHaveLength(0);
});

it('can deliver a verified answer while a different outbound claim is busy', async () => {
  const h = await preparedMessage();
  await h.ledger.recordSendAccepted(h.pending.key, h.accepted);
  const answer = { text: 'first', requestId: h.accepted.requestId, orcaSessionId: h.accepted.orcaSessionId };
  await h.ledger.recordVerifiedAnswer(h.pending.key, answer);
  await h.ledger.prepareOutbound(h.pending.key);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const owned = h.ledger.withOutboundClaim(h.pending.key, 'active-owner', async () => {
    await held;
    return { kind: 'sent', feishuMessageId: 'om_first' };
  });
  try {
    await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('outbound_claimed'));
    const { record: b } = await h.ledger.recordInbound({ source: { ...h.pending.source, messageId: 'om_B', replyToMessageId: 'om_B' },
      inboundText: 'next', scopeId: h.pending.scopeId, orcaSessionId: h.accepted.orcaSessionId });
    const prepared = syntheticOrcaPreparation(b.dispatchToken, h.accepted.session, b.inboundText);
    await h.ledger.prepareSend(b.key, prepared);
    const accepted = { ...h.accepted, ...prepared, requestId: randomUUID() };
    await h.ledger.recordSendAccepted(b.key, accepted);
    await h.ledger.recordVerifiedAnswer(b.key, { ...answer, text: 'second', requestId: accepted.requestId });
    await h.reopen().dispatcher.start();
    await vi.waitFor(async () => expect((await h.ledger.get(b.key))?.status).toBe('outbound_sent'), { timeout: 2000 });
  } finally {
    release();
    await owned;
  }
});

it('retains positive non-admission evidence when shutdown interrupts a prepared run', async () => {
  const h = await preparedMessage();
  await h.ledger.recordRunOutcome(h.pending.key, h.pending.revision, { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent' });
  const original = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const run = original(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'new' || !opts.signal) throw new Error('expected a cancellable new run');
    const signal = opts.signal;
    return Object.assign(run, { events: (async function* (): AsyncGenerator<AgentEvent> {
      await cp.beforeSend(syntheticOrcaPreparation(cp.dispatchToken, h.accepted.session, opts.prompt));
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      yield { type: 'error', message: 'stopped before dispatch', terminationReason: 'interrupted', orcaDisposition: 'not_sent' };
    })() });
  });
  const { dispatcher } = h.reopen();
  await dispatcher.start();
  await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('send_prepared'));
  await dispatcher.stop();
  expect(await h.ledger.get(h.pending.key)).toMatchObject({ status: 'received', lastOutcome: { kind: 'proven_not_sent' } });
});

it.each(['reconcile', 'not_sent'] as const)('retries %s work after backoff without new ingress', async disposition => {
  const h = await preparedMessage();
  await h.ledger.recordRunOutcome(h.pending.key, h.pending.revision, { kind: 'proven_not_sent', phase: 'send', reasonCode: 'not_sent' });
  const times: number[] = [];
  const original = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'new') throw new Error('expected unaccepted work');
    const run = original(opts);
    const prepared = syntheticOrcaPreparation(cp.dispatchToken, h.accepted.session, opts.prompt);
    return Object.assign(run, { events: (async function* (): AsyncGenerator<AgentEvent> {
      times.push(Date.now());
      if (times.length === 1) {
        // Reconciliation concerns another Home owner before this input's send.
        if (disposition === 'not_sent') await cp.beforeSend(prepared);
        yield { type: 'error', message: 'synthetic', terminationReason: 'failed', orcaDisposition: disposition };
        return;
      }
      await cp.beforeSend(prepared);
      await cp.claimSend?.(prepared.nonce);
      const accepted = { ...h.accepted, ...prepared };
      await cp.onAccepted(accepted);
      await cp.onVerified({ text: 'answer', requestId: accepted.requestId, orcaSessionId: accepted.orcaSessionId });
      yield { type: 'final_text', content: 'answer' };
      yield { type: 'done', terminationReason: 'normal' };
    })() });
  });
  await h.reopen().dispatcher.start();
  await vi.waitFor(() => expect(times).toHaveLength(1));
  await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('received'));
  await vi.waitFor(async () => expect((await h.ledger.get(h.pending.key))?.status).toBe('outbound_sent'), { timeout: 3500 });
  expect(times).toHaveLength(2);
  expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(950);
  expect(h.reply).toHaveBeenCalledTimes(1);
});
