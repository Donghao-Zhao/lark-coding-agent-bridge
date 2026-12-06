import { execFile, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { canonicalizeJcs } from '../../session/jcs';
import type { OrcaChatReceipt } from './checkpoint';

const executeFile = promisify(execFile);
// Orca session-address grammar, excluding group sessions and reserved process handles.
const sessionAddress = /^orca_session_id:((?!bot-group-|term_|structworker_)[A-Za-z0-9_-]{8,128})$/;
const unknownOutcomes = new Set(['runtime_timeout', 'runtime_unavailable', 'operation_unknown']);
// These lookup/routing refusals occur before agent.send can admit a message.
const preAdmissionCodes = new Set([
  'agent_unknown', 'agent_provider_id', 'agent_terminal_handle', 'agent_invalid_id',
  'agent_unavailable', 'agent_terminal_unsupported',
]);

export class OrcaSendNotAdmitted extends Error {}

export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

interface OrcaResponse {
  ok?: unknown;
  _meta?: { runtimeId?: unknown };
  result?: {
    status?: unknown;
    receipt?: { kind?: unknown; orcaSessionId?: unknown; requestId?: unknown; delivery?: unknown; chat?: unknown };
  };
  error?: { code?: unknown; data?: { orchestrationRequestId?: unknown } };
}

function parseResponse(stdout?: string): OrcaResponse | undefined {
  if (!stdout) return;
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

function sendFailure(error: ExecFileException & { stdout?: string }, expectedRuntimeId?: string): Error {
  // execFile's own message contains argv and stderr. Only surface known-safe fields.
  if (error.code === 'ENOENT' || error.code === 'EACCES') {
    return new OrcaSendNotAdmitted(`Cannot start the local Orca CLI (${error.code}).`);
  }
  if (error.killed && error.signal === 'SIGKILL' && !error.code) {
    return new Error('Orca send timed out. Send outcome unknown.');
  }
  if (typeof error.code === 'number') {
    const response = parseResponse(error.stdout);
    const failure = response?.error;
    const id = failure?.data?.orchestrationRequestId;
    if (response?.ok === false && typeof failure?.code === 'string' && unknownOutcomes.has(failure.code)) {
      return new Error(isRequestId(id) ? `Orca send outcome unknown (request ID ${id}).` : 'Orca send outcome unknown.');
    }
    if (error.code === 1 && expectedRuntimeId !== undefined && response?.ok === false &&
        response._meta?.runtimeId === expectedRuntimeId && typeof failure?.code === 'string' &&
        preAdmissionCodes.has(failure.code)) {
      return new OrcaSendNotAdmitted('Local Orca refused the target before admission.');
    }
    return new Error(`Orca CLI exited with code ${error.code}. Acceptance unconfirmed.`);
  }
  return new Error('Orca CLI failed. Send outcome unknown.');
}

export interface OrcaSendAccepted {
  status: 'accepted';
  receipt: {
    chat?: OrcaChatReceipt;
    kind: 'chat';
    orcaSessionId: string;
    requestId: string;
    delivery: 'admitted_queued' | 'admitted_submitted';
  };
}

export function validChatReceipt(value: unknown, prompt: string): value is OrcaChatReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Partial<OrcaChatReceipt>;
  const nonempty = (s: unknown): s is string => typeof s === 'string' && !!s.trim();
  if (![r.sessionId, r.operationId, r.fingerprint, r.epoch].every(nonempty) ||
      (r.commandFingerprint !== undefined && !nonempty(r.commandFingerprint)) ||
      typeof r.fence !== 'number' || !Number.isSafeInteger(r.fence) || r.fence < 0) return false;
  // Orca 1.4.291 fingerprints agentSession.send's canonical body with SHA-256.
  // The chat's internal sessionId may differ from its public Orca address.
  const payload = { method: 'agentSession.send', sessionId: r.sessionId,
    fields: { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: prompt }] } } };
  const fingerprint = createHash('sha256').update(canonicalizeJcs(payload)).digest('hex');
  return r.fingerprint === fingerprint;
}

export function validateOrcaSession(session: unknown): string {
  const id = typeof session === 'string' && sessionAddress.exec(session)?.[1];
  if (!id) throw new Error('Expected an explicit, non-group Orca session address.');
  return id;
}

export function validateOrcaText(session: string, text: string): string {
  const id = validateOrcaSession(session);
  if (typeof text !== 'string' || !text.length || text.includes('\0')) {
    throw new Error('Orca message text must be nonempty and contain no NUL.');
  }
  return id;
}

export async function sendOrcaText(
  session: string,
  text: string,
  timeoutMs = 65_000,
  expectedRuntimeId?: string,
  signal?: AbortSignal,
): Promise<OrcaSendAccepted> {
  const id = validateOrcaText(session, text);

  // Orca splits --flag=value at the first "=". Even "--help" stays in the text value.
  const args = ['agent', 'send', `--id=${session}`, `--text=${text}`, '--environment=local', '--json'];
  let response: OrcaResponse | undefined;
  try {
    const { stdout } = await executeFile(process.env.ORCA_CLI_COMMAND || 'orca', args, {
      shell: false,
      encoding: 'utf8',
      timeout: timeoutMs,
      signal,
      killSignal: 'SIGKILL',
    });
    response = parseResponse(stdout);
  } catch (error) {
    throw sendFailure(error as ExecFileException & { stdout?: string }, expectedRuntimeId);
  }

  const receipt = response?.result?.receipt;
  if (
    response?.ok !== true || response.result?.status !== 'accepted' ||
    (expectedRuntimeId !== undefined && response._meta?.runtimeId !== expectedRuntimeId) ||
    receipt?.kind !== 'chat' || receipt.orcaSessionId !== id || !isRequestId(receipt.requestId) ||
    (receipt.chat !== undefined && !validChatReceipt(receipt.chat, text)) ||
    (receipt.delivery !== 'admitted_queued' && receipt.delivery !== 'admitted_submitted')
  ) {
    throw new Error('Missing or invalid Orca acceptance receipt for the requested session. Send outcome unknown.');
  }
  return {
    status: 'accepted',
    receipt: { kind: 'chat', orcaSessionId: id, requestId: receipt.requestId, delivery: receipt.delivery,
      ...(receipt.chat !== undefined ? { chat: receipt.chat } : {}) },
  };
}
