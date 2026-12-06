import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { OrcaSendNotAdmitted, sendOrcaText, validateOrcaText } from './send';

// Two spare entries in the second read let a full count-limited window grow without shifting.
const readLimit = 100;
const localTarget = ['--environment=local', '--json'];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function observe(args: string[], timeoutMs: number) {
  return new Promise<{ code: number; runtimeId: string; result: Record<string, unknown> }>((resolve, reject) => {
    execFile(process.env.ORCA_CLI_COMMAND || 'orca', ['agent', ...args, ...localTarget],
      { shell: false, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout) => {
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

function validEntry(value: unknown): value is Entry {
  if (!isRecord(value) || (value.shortened !== undefined && typeof value.shortened !== 'boolean')) return false;
  switch (value.kind) {
    case 'message':
      return (value.role === 'user' || value.role === 'assistant' || value.role === 'system') &&
        typeof value.text === 'string';
    case 'question':
    case 'approval':
      return typeof value.text === 'string' && value.pending === false;
    case 'error':
      return typeof value.text === 'string';
    case 'tool':
      return typeof value.name === 'string';
    default:
      return false;
  }
}

async function readChat(session: string, id: string, limit: number, timeoutMs: number, expectedRuntime?: string) {
  const { code, result, runtimeId } = await observe(['read', session, `--limit=${limit}`], timeoutMs);
  const entries: unknown = result.entries;
  if (code !== 0 || (expectedRuntime !== undefined && expectedRuntime !== runtimeId) || result.kind !== 'chat' ||
      result.source !== 'chat' || result.orcaSessionId !== id || result.state !== 'done' ||
      typeof result.limited !== 'boolean' || !Array.isArray(entries) || entries.length > limit ||
      !entries.every(validEntry) || entries.at(-1)?.kind !== 'message' || entries.at(-1)?.role !== 'assistant' ||
      (!result.limited && entries.some(entry => entry.shortened === true))) {
    throw new Error('A completed local chat snapshot with an intact history boundary is required.');
  }
  return { entries, runtimeId, limited: result.limited };
}

function remaining(deadline: number) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw new Error('Local Orca ask deadline reached.');
  return ms;
}

async function waitForOwnTurn(
  id: string, requestId: string, runtimeId: string, deadline: number,
) {
  for (;;) {
    const budget = remaining(deadline);
    const seconds = Math.min(12, Math.ceil(budget / 1000));
    const wait = await observe(['wait', requestId, `--timeout=${seconds}`], Math.min(budget, seconds * 1000 + 10_000));
    const r = wait.result;
    if (wait.runtimeId !== runtimeId || r.orcaSessionId !== id || r.requestId !== requestId) {
      throw new Error('Orca wait target or request ID could not be verified.');
    }
    if (r.blockedOn !== undefined) throw new Error('Orca wait requires human input.');
    if (wait.code === 0 && r.status === 'done' && (r.turn === 'own' || r.turn === 'shared') &&
        (r.outcome === 'success' || r.outcome === 'failure' || r.outcome === 'cancellation')) {
      return r.turn === 'own' && r.outcome === 'success';
    }
    if (wait.code === 1 && r.status === 'refused' &&
        (r.reason === 'rejected_before_turn' || r.reason === 'send_refused')) return false;
    if (wait.code === 2 && r.status === 'timed_out' &&
        (r.stage === 'queued' || r.stage === 'submitted' || r.stage === 'turn_running') &&
        r.turn === undefined && r.outcome === undefined) continue;
    throw new Error('Orca wait did not establish a successful own turn.');
  }
}

function completeMessage(entry: Entry | undefined, role: string): entry is Entry & { text: string } {
  return entry?.kind === 'message' && entry.role === role && typeof entry.text === 'string' &&
    entry.shortened !== true && Object.keys(entry).every(key => ['kind', 'role', 'text', 'shortened'].includes(key));
}

function verifiedAnswer(
  before: Awaited<ReturnType<typeof readChat>>, after: Awaited<ReturnType<typeof readChat>>,
  prompt: string, start: string, end: string,
) {
  const prefix = after.entries.slice(0, -2);
  const user = after.entries.at(-2);
  const assistant = after.entries.at(-1);
  // Both reads end at newest. With an omitted prefix, require the ENTIRE baseline to survive.
  // A new byte limit that evicts even one old entry fails closed.
  if (!isDeepStrictEqual(before.entries, prefix) || before.limited !== after.limited ||
      !completeMessage(user, 'user') || user.text !== prompt || !completeMessage(assistant, 'assistant')) {
    throw new Error('Orca read window changed or lost the exact user and complete final answer.');
  }
  const reply = assistant.text;
  if (!reply.startsWith(start + '\n') || !reply.endsWith('\n' + end) ||
      reply.length < start.length + end.length + 2) throw new Error('Missing complete Orca reply frame.');
  const answer = reply.slice(start.length + 1, -(end.length + 1));
  if (answer.trim().length === 0) throw new Error('Orca reply frame contains no answer.');
  if (/\[\/?bridge-reply\b/i.test(answer)) throw new Error('Multiple or nested Orca reply frames.');
  return answer;
}

async function lockHome(id: string) {
  // Shared by every bridge profile/config root belonging to this local OS user.
  const parent = join(homedir(), '.lark-channel', 'registry', 'locks', 'orca-ask');
  const lock = join(parent, id + '.lock');
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Orca Home busy or locked by an unresolved ask. Check its prior request before retrying.');
    }
    throw new Error('Could not acquire the local Orca Home lock.');
  }
  return lock;
}

export async function askOrcaText(session: string, text: string, timeoutMs = 120_000) {
  const id = validateOrcaText(session, text);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('Expected a positive Orca ask timeout in milliseconds (at most 2147483647).');
  }
  const deadline = performance.now() + timeoutMs;
  const lock = await lockHome(id);
  let mayRelease = true;
  let requestId: string | undefined;
  try {
    const before = await readChat(session, id, readLimit - 2, remaining(deadline));
    const nonce = randomUUID();
    const start = `[bridge-reply ${nonce}]`;
    const end = `[/bridge-reply ${nonce}]`;
    if (text.includes(nonce) || JSON.stringify(before.entries).includes(nonce)) {
      throw new Error('Orca reply marker already present before send.');
    }
    // Orca trims the outer text of displayed entries. Fixed final text keeps business whitespace interior.
    const prompt = [
      'Answer the question below. In your final reply put these exact markers on the first and last lines.',
      'Put only your answer between the markers. Use no outer code fence or tools.', start, end,
      'Question:', text, 'End of question.',
    ].join('\n');
    const sendBudget = remaining(deadline);
    mayRelease = false;
    const { receipt } = await sendOrcaText(session, prompt, Math.min(65_000, sendBudget), before.runtimeId);
    requestId = receipt.requestId;
    const answered = await waitForOwnTurn(id, requestId, before.runtimeId, deadline);
    mayRelease = true; // The lock is still held through the final read.
    if (!answered) throw new Error('Orca request ended without a successful own turn.');
    const after = await readChat(session, id, readLimit, remaining(deadline), before.runtimeId);
    const answer = verifiedAnswer(before, after, prompt, start, end);
    remaining(deadline);
    return { answer, requestId, orcaSessionId: receipt.orcaSessionId };
  } catch (error) {
    if (error instanceof OrcaSendNotAdmitted) mayRelease = true;
    const reason = error instanceof Error ? error.message : 'Orca ask failed.';
    const receipt = requestId ? ` Request ID ${requestId}.` : '';
    const lockNotice = mayRelease ? '' : ' Home locked. Check Orca before another send.';
    throw new Error(reason + receipt + lockNotice);
  } finally {
    if (mayRelease) {
      try { await rmdir(lock); } catch { throw new Error('Could not release the local Orca Home lock.'); }
    }
  }
}
