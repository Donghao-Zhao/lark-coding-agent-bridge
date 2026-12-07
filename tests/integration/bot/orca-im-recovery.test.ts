import { randomUUID } from 'node:crypto';
import type { LarkChannel } from '@larksuite/channel';
import { afterEach, expect, it, vi } from 'vitest';
import { OrcaImDispatcher } from '../../../src/bot/orca-im-dispatcher';
import { createOrcaMessageLedger } from '../../../src/bot/orca-ledger';
import { FakeAgentAdapter } from '../../helpers/fake-agent';
import type { AgentEvent } from '../../../src/agent/types';
import { createTmpProfile } from '../../helpers/tmp-profile';
import { syntheticOrcaPreparation } from '../../helpers/orca-preparation';
import { acquireOrcaHome } from '../../../src/agent/orca/home-lock';

const dispatchers: OrcaImDispatcher[] = [];
let tmp: Awaited<ReturnType<typeof createTmpProfile>>;
afterEach(async () => {
  await Promise.all(dispatchers.splice(0).map(d => d.stop()));
  await tmp?.cleanup();
  vi.unstubAllEnvs();
});

async function preparedMessage() {
  tmp = await createTmpProfile('orca-im-recovery-');
  vi.stubEnv('HOME', tmp.root);
  vi.stubEnv('USERPROFILE', tmp.root);
  const appId = 'cli_test';
  const target = 'synthetictarget';
  const session = `orca_session_id:${target}`;
  const ledger = createOrcaMessageLedger({ rootDir: tmp.profile });
  const source = { appId, messageId: 'om_in', replyToMessageId: 'om_in', chatId: 'oc_test',
    chatType: 'group' as const, senderId: 'ou_reader' };
  const { record } = await ledger.recordInbound({ source, scopeId: source.chatId, inboundText: 'question', orcaSessionId: target });
  const prepared = syntheticOrcaPreparation(record.dispatchToken, session, record.inboundText);
  const pending = await ledger.prepareSend(record.key, prepared);
  const accepted = { ...prepared, requestId: randomUUID(), orcaSessionId: target, delivery: 'admitted_submitted' as const };
  const agent = new FakeAgentAdapter({ id: 'orca' });
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } }));
  const channel = { rawClient: { im: { v1: { message: { reply } } } } } as unknown as LarkChannel;
  function reopen() {
    const reopened = createOrcaMessageLedger({ rootDir: tmp.profile });
    const dispatcher = new OrcaImDispatcher({ channel, agent, session, appId, ledger: reopened, allowed: () => true });
    dispatchers.push(dispatcher);
    return { dispatcher, reopened };
  }
  return { ledger, pending, accepted, reopen, agent, reply };
}

function resumeAgent(h: Awaited<ReturnType<typeof preparedMessage>>, timeoutAfterCommit = false) {
  const run = h.agent.run.bind(h.agent);
  vi.spyOn(h.agent, 'run').mockImplementation(opts => {
    const base = run(opts);
    const cp = opts.orcaCheckpoint;
    if (cp?.mode !== 'resume') throw new Error('test expected original accepted request');
    return Object.assign(base, { events: (async function* (): AsyncGenerator<AgentEvent> {
      await cp.onVerified({ text: 'verified answer', requestId: cp.accepted.requestId, orcaSessionId: cp.accepted.orcaSessionId });
      if (timeoutAfterCommit) {
        yield { type: 'error', message: 'synthetic local deadline', terminationReason: 'timeout', orcaDisposition: 'resume_wait' };
      } else {
        yield { type: 'final_text', content: 'verified answer' };
        yield { type: 'done', terminationReason: 'normal' };
      }
    })() });
  });
}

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
