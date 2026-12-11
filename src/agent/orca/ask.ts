import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { OrcaSendNotAdmitted, isRequestId, sendOrcaText, validChatReceipt, validateOrcaText } from './send';
import { acquireOrcaHome, recoverStoppedOrcaTerminal } from './home-lock';
import { hasOwnSuccessfulTurn, isBodylessTerminalProof, isExclusiveTerminalProof, OrcaAskError, type OrcaAccepted, type OrcaDisposition, type OrcaPrepared, type OrcaRunCheckpoint,
  type OrcaAnswerVerificationFailure, type OrcaTerminal, type OrcaWaitDisplay } from './checkpoint';
import { frame, isRecord, maxToolEntries, orcaBaselineReadLimit, readLimit, toolSummary, validPrepared, validEntry, validCompletedTool,
  validInterruptedReadTail } from './prepared';
import { executionTrialCommands, executionTrialFromText, isTrialCommandName, orcaToolQuestion, trialNativeToolMatches, validTrialNative,
  type OrcaExecutionExpectation, type OrcaTrialNative } from './tool-trial';
import { createOrcaThoughtReader, verifyOrcaDesktopStop } from './thought-local';

const localTarget = ['--environment=local', '--json'];
const ordinaryWaitSeconds = 12;
const firstRunningSampleSeconds = 1;
const runningRefreshSeconds = 3;

// A confirmed human blocker differs from the local observation deadline.
// Preserve the existing answer-reconciliation disposition for it.
class OrcaHumanWaitError extends Error {
  constructor(readonly observed = false) { super('Orca wait requires human input.'); }
}

async function observe(args: string[], timeoutMs: number, signal?: AbortSignal) {
  return new Promise<{ code: number; runtimeId: string; result: Record<string, unknown> }>((resolve, reject) => {
    execFile(process.env.ORCA_CLI_COMMAND || 'orca', ['agent', ...args, ...localTarget],
      { shell: false, encoding: 'utf8', signal, timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout) => {
        // An Orca timed_out wait exits 2 with a successful RPC response. Never expose child errors or argv.
        const code = error ? error.code : 0;
        if (typeof code === 'number' && !error?.signal) {
          try {
            const wire: unknown = JSON.parse(stdout);
            if (isRecord(wire) && wire.ok === true && isRecord(wire.result) && isRecord(wire._meta) &&
                typeof wire._meta.runtimeId === 'string' && wire._meta.runtimeId.length > 0) {
              resolve({ code, runtimeId: wire._meta.runtimeId, result: wire.result });
              return;
            }
          } catch { /* Ignore private child output. */ }
        }
        reject(new Error('Local Orca observation unavailable or incomplete.'));
      });
  });
}

type Entry = Record<string, unknown>;
type AfterDesktopStop = NonNullable<Extract<OrcaRunCheckpoint, { mode: 'new' }>['afterDesktopStop']>;

class OrcaReadIdentityMismatchError extends Error {
  constructor() {
    super('Orca read explicitly named a different runtime or Home.');
    this.name = 'OrcaReadIdentityMismatchError';
  }
}

class OrcaAnswerVerificationError extends Error {
  constructor(readonly failure: OrcaAnswerVerificationFailure, message: string) {
    super(message);
  }
}

async function readChat(session: string, id: string, limit: number, timeoutMs: number, signal?: AbortSignal, expectedRuntime?: string,
  afterStop?: AfterDesktopStop) {
  const { code, result, runtimeId } = await observe(['read', session, `--limit=${limit}`], timeoutMs, signal);
  const entries: unknown = result.entries;
  if ((expectedRuntime !== undefined && expectedRuntime !== runtimeId) ||
      (typeof result.orcaSessionId === 'string' && result.orcaSessionId !== id)) {
    throw new OrcaReadIdentityMismatchError();
  }
  if (code !== 0 || result.kind !== 'chat' ||
      result.source !== 'chat' || typeof result.orcaSessionId !== 'string' || result.orcaSessionId !== id ||
      typeof result.limited !== 'boolean' || !Array.isArray(entries) || entries.length > limit ||
      !entries.every(validEntry) || (!result.limited && entries.some(entry => entry.shortened === true))) {
    throw new Error('A completed local chat snapshot with an intact history boundary is required.');
  }
  const tail = entries.at(-1);
  if (result.state !== 'done' || tail?.kind !== 'message' || tail.role !== 'assistant') {
    const opener = afterStop ? uniqueUserOpener(entries, afterStop.accepted.prompt) : -1;
    if (!afterStop || afterStop.accepted.session !== session || afterStop.accepted.runtimeId !== runtimeId ||
        result.state !== undefined && result.state !== 'done' ||
        !validInterruptedReadTail(tail) && !completeMessage(tail, 'assistant') ||
        opener < 0 || entries.slice(opener).some(entry => entry.shortened === true) ||
        !await verifyOrcaDesktopStop(afterStop.accepted, afterStop.turn, signal ?? new AbortController().signal, true)) {
      throw new Error('A completed local chat snapshot with an intact history boundary is required.');
    }
  }
  return { entries, runtimeId, limited: result.limited };
}

function remaining(deadline: number) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw new Error('Local Orca ask deadline reached.');
  return ms;
}

async function waitForTerminal(
  id: string, requestId: string, runtimeId: string, deadline: number, signal?: AbortSignal,
  onDisplay?: OrcaRunCheckpoint['onWaitDisplay'],
): Promise<OrcaTerminal> {
  let previousDisplay: OrcaWaitDisplay['state'] | undefined;
  let previousStage: OrcaWaitDisplay['stage'];
  let confirming = false;
  const display = (state: OrcaWaitDisplay['state'], stage?: OrcaWaitDisplay['stage']) => {
    if (!onDisplay || previousDisplay === state && previousStage === stage) return;
    previousDisplay = state;
    previousStage = stage;
    const identity = { requestId, orcaSessionId: id, runtimeId };
    const sample: OrcaWaitDisplay = state === 'waiting' ? { ...identity, state, stage } : { ...identity, state };
    try { void Promise.resolve(onDisplay(sample)).catch(() => {}); }
    catch { /* Display work cannot change the wait disposition. */ }
  };
  try {
    for (;;) {
      const budget = remaining(deadline);
      // The CLI only reports a nonterminal stage when the wait slice expires.
      // Sample promptly until this request is observed running, then use
      // fewer calls while still checking for human blocking and termination.
      const seconds = Math.min(waitSliceSeconds(!!onDisplay && !confirming, previousDisplay), Math.ceil(budget / 1000));
      const displaySlice = !!onDisplay && !confirming && seconds < ordinaryWaitSeconds;
      const wait = await observe(['wait', requestId, `--timeout=${seconds}`], Math.min(budget, seconds * 1000 + 10_000), signal);
      const r = wait.result;
      if (wait.runtimeId !== runtimeId || r.orcaSessionId !== id || r.requestId !== requestId) {
        throw new Error('Orca wait target or request ID could not be verified.');
      }
      const waiting = wait.code === 2 && r.status === 'timed_out' &&
        (r.stage === 'queued' || r.stage === 'submitted' || r.stage === 'turn_running') &&
        r.turn === undefined && r.outcome === undefined;
      if (r.blockedOn !== undefined) {
        if (waiting && r.reason === undefined && r.stage === 'turn_running' &&
            (r.blockedOn === 'permission' || r.blockedOn === 'question')) {
          display('human_wait');
          if (displaySlice && performance.now() < deadline) {
            confirming = true;
            continue;
          }
          throw new OrcaHumanWaitError(true);
        }
        throw new OrcaHumanWaitError();
      }
      if (wait.code === 1 && r.status === 'unproven' && r.reason === 'unread' && r.stage === undefined &&
          r.turn === undefined && r.outcome === undefined && displaySlice) {
        // The shorter slice can exhaust Orca's receipt/journal read budget.
        // Give the same accepted request the original business wait window.
        display('unavailable');
        confirming = true;
        continue;
      }
      if (wait.code === 0 && r.status === 'done' && r.stage === undefined && r.reason === undefined &&
          (r.turn === 'own' || r.turn === 'shared') &&
          (r.outcome === 'success' || r.outcome === 'failure' || r.outcome === 'cancellation')) {
        display(r.turn === 'own' && r.outcome === 'success' ? 'terminal' : 'unavailable');
        return { requestId, orcaSessionId: id, runtimeId, status: 'done', turn: r.turn, outcome: r.outcome };
      }
      if (wait.code === 1 && r.status === 'refused' && r.stage === undefined && r.turn === undefined && r.outcome === undefined &&
          (r.reason === 'rejected_before_turn' || r.reason === 'send_refused')) {
        display('unavailable');
        return { requestId, orcaSessionId: id, runtimeId, status: 'refused', reason: r.reason };
      }
      if (waiting) {
        if (r.reason !== undefined) display('unavailable');
        else if (r.stage === 'turn_running') display('running');
        else display('waiting', r.stage === 'queued' ? 'queued' : 'submitted');
        confirming = false;
        continue;
      }
      throw new Error('Orca wait did not establish a successful own turn.');
    }
  } catch (error) {
    if (!(error instanceof OrcaHumanWaitError && error.observed)) display('unavailable');
    throw error;
  }
}

function waitSliceSeconds(display: boolean, last: OrcaWaitDisplay['state'] | undefined): number {
  if (!display) return ordinaryWaitSeconds;
  return last === 'running' ? runningRefreshSeconds : firstRunningSampleSeconds;
}

function completeMessage(entry: Entry | undefined, role: string): entry is Entry & { text: string } {
  return entry?.kind === 'message' && entry.role === role && typeof entry.text === 'string' &&
    entry.shortened !== true && Object.keys(entry).every(key => ['kind', 'role', 'text', 'shortened'].includes(key));
}

function uniqueUserOpener(entries: Entry[], prompt: string): number {
  const matches = entries.flatMap((entry, index) => entry.kind === 'message' && entry.role === 'user' && entry.text === prompt ? [index] : []);
  const index = matches[0];
  return index !== undefined && matches.length === 1 && completeMessage(entries[index], 'user') ? index : -1;
}

function verifiedAnswer(
  before: OrcaPrepared['baseline'], after: Awaited<ReturnType<typeof readChat>>,
  prompt: string, nonce: string, trialText?: string, trialNative?: OrcaTrialNative, toolOptIn?: true, answerOnly?: true,
): { text: string; trial?: OrcaExecutionExpectation } {
  const start = '[bridge-reply ' + nonce + ']';
  const end = '[/bridge-reply ' + nonce + ']';
  const toolRequest = !!trialNative || !!toolOptIn;
  const boundary = uniqueUserOpener(after.entries, prompt);
  const older = boundary - before.entries.length;
  const prefix = after.entries.slice(older, boundary);
  const suffix = after.entries.slice(boundary);
  const user = suffix[0];
  const assistant = suffix.at(-1);
  const interior = suffix.slice(1, -1);
  const approvals = toolRequest ? interior.filter(entry => entry.kind === 'approval' && entry.pending === false &&
    typeof entry.text === 'string' && Object.keys(entry).every(key => ['kind', 'pending', 'text'].includes(key))) : [];
  const tools = interior.filter(entry => !approvals.includes(entry));
  // Both reads end at newest. Require every checkpointed baseline entry to survive.
  // A wider read can restore older rows before the retained suffix.
  const restoredPrefix = before.limited && !after.limited && older > 0;
  const shortenedTool = toolRequest && !before.limited && after.limited && tools.some(entry => entry.shortened === true);
  if (older < 0 || older > 0 && (!before.limited || JSON.stringify(after.entries.slice(0, older)).includes(nonce)) ||
      toolRequest && (tools.length > maxToolEntries || approvals.length > maxToolEntries) ||
      !isDeepStrictEqual(before.entries, prefix) || before.limited !== after.limited && !restoredPrefix && !shortenedTool ||
      suffix.length < 2 || !completeMessage(user, 'user') || user.text !== prompt ||
      !tools.every(entry => validCompletedTool(entry, toolRequest, !!toolOptIn)) || !completeMessage(assistant, 'assistant')) {
    throw new OrcaAnswerVerificationError('history_boundary', 'Orca read window changed or lost the exact user and complete final answer.');
  }
  const reply = assistant.text;
  if (!reply.startsWith(start + '\n') || !reply.endsWith('\n' + end) ||
      reply.length < start.length + end.length + 2) throw new OrcaAnswerVerificationError('reply_frame', 'Missing complete Orca reply frame.');
  const answer = reply.slice(start.length + 1, -(end.length + 1));
  if (answer.trim().length === 0) throw new Error('Orca reply frame contains no answer.');
  if (/\[\/?bridge-reply\b/i.test(answer)) throw new Error('Multiple or nested Orca reply frames.');
  if (trialText && trialNative) {
    const mode = executionTrialFromText(trialText);
    const calls = mode && executionTrialCommands(mode.id, mode.long).length;
    const last = tools.at(-1);
    if (!mode || !calls || answer !== 'ACK-' + trialText || tools.length !== calls + 1 || approvals.length > tools.length ||
        !last || !trialNativeToolMatches(trialNative.nativeTool, last.name) ||
        tools.slice(0, -1).some(entry => !isTrialCommandName(entry.name))) {
      throw new Error('The Orca execution sample did not verify its complete command and tool interval.');
    }
    return { text: answer, trial: { ...mode, native: trialNative, toolNames: tools.map(entry => entry.name) } };
  }
  if (trialText && (answer !== 'ACK-' + trialText || tools.length !== 1 ||
      (tools[0]?.name !== 'read' && tools[0]?.name !== 'shell'))) throw new Error('The Orca trial did not produce its exact read-only sample result.');
  if (toolOptIn) return { text: answer };
  const summary = toolSummary(tools);
  return { text: summary && !answerOnly ? answer + '\n\n' + summary : answer };
}

async function verifyExecution(accepted: OrcaAccepted, proof: OrcaTerminal, trial: OrcaExecutionExpectation, deadline: number, signal?: AbortSignal) {
  if (!isExclusiveTerminalProof(accepted, proof)) return false;
  const budget = Math.min(4_000, remaining(deadline));
  const controller = new AbortController();
  const sourceSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    const reading = createOrcaThoughtReader()(accepted, sourceSignal, Math.min(deadline, performance.now() + budget), undefined, true, true, trial);
    const sample = await Promise.race([reading, delay(budget, undefined, { signal: sourceSignal, ref: false })]);
    return sample?.kind === 'own' && sample.ended && sample.executionVerified === true;
  } finally { controller.abort(); }
}

function validateResume(a: OrcaAccepted, token: string, session: string, id: string, text: string, trial?: string,
  trialNative?: OrcaTrialNative, toolOptIn?: true) {
  if (!validPrepared(a) || a.dispatchToken !== token || a.session !== session ||
      a.orcaSessionId !== id || !isRequestId(a.requestId) || a.prompt !== frame(text, a.nonce, trial, trialNative, toolOptIn) ||
      (a.delivery !== 'admitted_submitted' && a.delivery !== 'admitted_queued') ||
      (a.chat !== undefined && !validChatReceipt(a.chat, a.prompt))) {
    throw new OrcaAskError('Incomplete or contradictory Orca acceptance evidence.', 'reconcile');
  }
}

export async function askOrcaText(
  session: string, text: string, timeoutMs = 120_000,
  checkpoint?: OrcaRunCheckpoint, signal?: AbortSignal,
) {
  const id = validateOrcaText(session, text);
  const nativeTool = checkpoint?.toolTrialNative;
  const toolOptIn = checkpoint?.toolOptIn;
  if (toolOptIn !== undefined && (toolOptIn !== true || !orcaToolQuestion(text) || checkpoint?.toolTrialId || nativeTool)) {
    throw new Error('Invalid Orca tool request checkpoint.');
  }
  const execution = nativeTool ? executionTrialFromText(text) : undefined;
  if (nativeTool !== undefined && (!validTrialNative(nativeTool.nativeTool, nativeTool.nativeDocId) || !execution || execution.id !== checkpoint?.toolTrialId)) {
    throw new Error('Invalid Orca execution sample checkpoint.');
  }
  const executionCalls = execution ? executionTrialCommands(execution.id, execution.long).length + 1 : toolOptIn ? maxToolEntries : 0;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('Expected a positive Orca ask timeout in milliseconds (at most 2147483647).');
  }
  if (checkpoint !== undefined && (!checkpoint || typeof checkpoint.dispatchToken !== 'string' ||
      !checkpoint.dispatchToken.trim() || typeof checkpoint.onVerified !== 'function' || (checkpoint.mode !== 'resume' && !(checkpoint.mode === 'new' &&
      typeof checkpoint.beforeSend === 'function' && typeof checkpoint.onAccepted === 'function' &&
      (checkpoint.toolTrialId === undefined && !toolOptIn || typeof checkpoint.claimSend === 'function' &&
        typeof checkpoint.startToolTrialSend === 'function'))))) {
    throw new OrcaAskError('Invalid Orca checkpoint context.', 'reconcile');
  }
  const deadline = performance.now() + timeoutMs;
  const resumed = checkpoint?.mode === 'resume' ? structuredClone(checkpoint.accepted) : undefined;
  if (checkpoint?.mode === 'resume') validateResume(resumed!, checkpoint.dispatchToken, session, id, text, checkpoint.toolTrialId, nativeTool, toolOptIn);
  const nonce = resumed?.nonce ?? randomUUID();
  if (signal?.aborted) throw new OrcaAskError('Local Orca run stopped.', resumed ? 'resume_wait' : 'not_sent', 'interrupted');
  const lock = await acquireOrcaHome(id, nonce, resumed, checkpoint?.mode === 'new' && !!checkpoint.claimSend);
  let release = !resumed;
  let disposition: OrcaDisposition = resumed ? 'resume_wait' : 'not_sent';
  let accepted = resumed;
  let proof: OrcaTerminal | undefined;
  async function finishCheckpointedTerminal(a: OrcaAccepted, t: OrcaTerminal) {
    if (t.status === 'done' && t.outcome === 'cancellation' && checkpoint?.confirmDesktopStop) {
      const stopped = await checkpoint.confirmDesktopStop(t);
      if (stopped && t.turn === 'shared') t = { ...t, desktopStop: stopped };
    }
    if (!checkpoint && !hasOwnSuccessfulTurn(t)) {
      if (isBodylessTerminalProof(a, t)) {
        release = true;
        throw new OrcaAskError('Orca request ended without a bridge answer.', 'terminal');
      }
      release = false;
      throw new OrcaAskError('Orca terminal result is not exclusive authority for this request.', 'reconcile');
    }
    let persisted: boolean | undefined;
    try {
      persisted = await checkpoint?.onTerminal?.(t, () => lock.recordStoppedTerminal(a, t));
    } catch {
      // A partial checkpoint can be recovered from this lease. Keep it until
      // the dispatcher has a complete durable disposition.
      throw new OrcaAskError('Could not persist exact Orca terminal evidence.', 'resume_wait');
    }
    if (persisted) {
      release = true;
      throw new OrcaAskError('Orca request ended without a bridge answer.', 'terminal');
    }
    if (!hasOwnSuccessfulTurn(t)) {
      if (isBodylessTerminalProof(a, t)) {
        try {
          persisted = await checkpoint?.onBodylessTerminal?.(t, () => lock.recordBodylessTerminal(a, t));
        } catch {
          throw new OrcaAskError('Could not persist bodyless Orca terminal evidence.', 'resume_wait');
        }
        if (persisted) {
          release = true;
          throw new OrcaAskError('Orca request ended without a bridge answer.', 'terminal');
        }
      }
      release = false;
      throw new OrcaAskError('Orca terminal result is not exclusive authority for this request.', 'reconcile');
    }
  }
  async function finishAnswerUnverifiable(a: OrcaAccepted, t: OrcaTerminal, failure?: OrcaAnswerVerificationFailure) {
    let persisted: boolean | undefined;
    try {
      persisted = await checkpoint?.onAnswerUnverifiable?.(t, () => lock.recordStoppedTerminal(a, t), failure);
    } catch {
      // A ledger terminal fact may already be durable. Keep this lease fenced;
      // normal recovery can finish its exact Home proof and cleanup.
      throw new OrcaAskError('Could not persist answer-unverifiable terminal evidence.', 'resume_wait');
    }
    if (persisted) {
      release = true;
      throw new OrcaAskError('Orca completed the request but its answer could not be verified.', 'terminal');
    }
  }
  try {
    if (!accepted) {
      const defaultLimit = orcaBaselineReadLimit(checkpoint?.toolTrialId !== undefined, executionCalls);
      // Ordinary prompts can still produce completed tool entries. Reserve
      // their validated maximum in the split-reply route before taking a baseline.
      const baselineLimit = checkpoint?.answerOnly && !checkpoint.toolTrialId && !executionCalls
        ? readLimit - 2 - maxToolEntries : defaultLimit;
      const before = await readChat(session, id, baselineLimit,
        remaining(deadline), signal, undefined, checkpoint?.mode === 'new' ? checkpoint.afterDesktopStop : undefined);
      if (text.includes(nonce) || JSON.stringify(before.entries).includes(nonce)) {
        throw new Error('Orca reply marker already present before send.');
      }
      const prepared: OrcaPrepared = { version: 1, dispatchToken: checkpoint?.dispatchToken ?? nonce,
        session, nonce, prompt: frame(text, nonce, checkpoint?.toolTrialId, nativeTool, toolOptIn), runtimeId: before.runtimeId,
        baseline: { entries: before.entries, limited: before.limited } };
      if (checkpoint?.mode === 'new') {
        try { await checkpoint.beforeSend(structuredClone(prepared)); }
        catch { throw new Error('Could not persist the pre-send checkpoint.'); }
      }
      signal?.throwIfAborted();
      if (checkpoint?.mode === 'new' && checkpoint.claimSend) {
        // The marker fences a crashed observer. The ledger gate orders the
        // actual send against the independently processed Feishu command.
        await lock.armAdmission();
        await checkpoint.claimSend(nonce);
        signal?.throwIfAborted();
      }
      const start = () => {
        signal?.throwIfAborted();
        const sendBudget = remaining(deadline);
        release = false;
        disposition = 'reconcile';
        const pending = sendOrcaText(session, prepared.prompt, Math.min(65_000, sendBudget), before.runtimeId, signal);
        // A lost ledger-lock release after the spawn still leaves a fenced
        // send. Observe its rejection even if the handle cannot be returned.
        void pending.catch(() => {});
        return { pending };
      };
      const sending = checkpoint?.mode === 'new' && (checkpoint.toolTrialId !== undefined || toolOptIn)
        ? await checkpoint.startToolTrialSend!(nonce, start) : start();
      if (!sending) throw new Error('Orca trial authorization ended before the send.');
      const { receipt } = await sending.pending;
      const { kind: _kind, ...proof } = receipt;
      accepted = { ...prepared, ...proof };
      if (checkpoint?.mode === 'new') {
        try {
          await lock.recordAcceptance(accepted);
          await checkpoint.onAccepted(structuredClone(accepted), deadline);
        } catch { throw new Error('Could not persist the accepted Orca checkpoint.'); }
      }
    }
    disposition = 'resume_wait';
    signal?.throwIfAborted();
    // A recovery visit can reach the lease using a snapshot from before
    // another owner checkpointed terminal evidence. Check again under ownership.
    if (resumed && checkpoint?.onTerminal) proof = await recoverStoppedOrcaTerminal(resumed);
    proof ??= await waitForTerminal(id, accepted.requestId, accepted.runtimeId, deadline, signal, checkpoint?.onWaitDisplay);
    await finishCheckpointedTerminal(accepted, proof);
    if (!hasOwnSuccessfulTurn(proof)) {
      release = false; // Shared, failed, refused or non-own results cannot retire this request's Home.
      throw new OrcaAskError('Orca terminal result is not exclusive authority for this request.', 'reconcile');
    }
    // A checkpointed successful turn remains fenced through verified-answer persistence.
    release = !checkpoint;
    let answer: string | undefined;
    let verificationError: unknown;
    const attempts = checkpoint && hasOwnSuccessfulTurn(proof) ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const after = await readChat(session, id, readLimit, remaining(deadline), signal, accepted.runtimeId);
        const candidate = verifiedAnswer(accepted.baseline, after, accepted.prompt, nonce,
          checkpoint?.toolTrialId ? text : undefined, nativeTool, toolOptIn, checkpoint?.answerOnly);
        if (candidate.trial && !await verifyExecution(accepted, proof, candidate.trial, deadline, signal)) {
          throw new Error('The Orca execution sample did not prove the approved script and tool on its original turn.');
        }
        answer = candidate.text;
        verificationError = undefined;
        break;
      } catch (err) {
        verificationError = err;
        if (err instanceof OrcaReadIdentityMismatchError) {
          release = false;
          throw new OrcaAskError('Orca read returned a contradictory runtime or Home identity.', 'reconcile');
        }
        if (attempt + 1 < attempts && !signal?.aborted && performance.now() < deadline) {
          try { await delay(Math.min(50, Math.max(1, remaining(deadline))), undefined, signal ? { signal } : undefined); }
          catch { /* Preserve the local interruption/deadline classification below. */ }
        }
      }
    }
    if (answer === undefined) {
      if (!signal?.aborted && accepted && proof && hasOwnSuccessfulTurn(proof)) {
        await finishAnswerUnverifiable(accepted, proof,
          verificationError instanceof OrcaAnswerVerificationError ? verificationError.failure : undefined);
      }
      throw verificationError instanceof Error ? verificationError : new Error('Orca answer verification failed.');
    }
    signal?.throwIfAborted();
    remaining(deadline);
    if (checkpoint) {
      release = false;
      const verified = { text: answer, requestId: accepted.requestId, orcaSessionId: id };
      await lock.recordVerification(accepted, verified);
      signal?.throwIfAborted();
      remaining(deadline);
      try {
        await checkpoint.onVerified(verified);
      } catch {
        throw new OrcaAskError('Could not persist the verified Orca answer.', 'resume_wait',
          signal?.aborted ? 'interrupted' : performance.now() >= deadline ? 'timeout' : 'failed');
      }
      release = true;
      // A committed answer is deliverable from the ledger. A local stop during
      // persistence must suppress this run's output without invalidating that commit.
      if (signal?.aborted || performance.now() >= deadline) {
        throw new OrcaAskError('Local Orca observation ended after answer persistence.', 'resume_wait',
          signal?.aborted ? 'interrupted' : 'timeout');
      }
    }
    return { answer, requestId: accepted.requestId, orcaSessionId: id };
  } catch (err) {
    if (err instanceof OrcaAskError) throw err;
    // A stop may have landed after the wait receipt and during answer read.
    if (accepted && proof && disposition === 'resume_wait') await finishCheckpointedTerminal(accepted, proof);
    if (err instanceof OrcaSendNotAdmitted || disposition === 'not_sent') {
      // Commit the attempt's positive non-admission before releasing its
      // lease. A concurrent stop may be durable before this process sees it.
      release = false;
      if (checkpoint?.mode === 'new') await checkpoint.onNotAdmitted?.();
      release = true;
      disposition = 'not_sent';
    }
    const stopped = signal?.aborted;
    const timedOut = !stopped && !(err instanceof OrcaHumanWaitError) && performance.now() >= deadline;
    if (disposition === 'resume_wait') {
      if (!stopped && !timedOut) disposition = 'reconcile';
      else release = false;
    }
    const reason = stopped ? 'Local Orca observation stopped.' : timedOut ? 'Local Orca ask deadline reached.' :
      err instanceof Error ? err.message : 'Local Orca ask failed.';
    const info = accepted ? ' Request ID ' + accepted.requestId + '.' : '';
    throw new OrcaAskError(reason + info + (release ? '' : ' Home locked. Check Orca before another send.'),
      disposition, stopped ? 'interrupted' : timedOut ? 'timeout' : 'failed');
  } finally {
    try { if (release) await lock.release(); else await lock.preserve(); }
    catch { throw new OrcaAskError('Could not finalize the local Orca Home lock.', 'reconcile'); }
  }
}
