import type { OrcaSendAccepted } from './send';
import { validDesktopTurn, type OrcaDesktopTurn } from './desktop-stop-proof';
import type { OrcaTrialNative } from './tool-trial';

export {
  inspectPreparedOrcaHome, recoverBodylessOrcaTerminal, recoverOrcaHomeAcceptance, recoverStoppedOrcaTerminal,
  releaseBodylessOrcaHome, releaseStoppedOrcaHome, releaseUnstartedOrcaHome,
  releaseVerifiedOrcaHome, type OrcaPreparedOwner, type OrcaVerifiedRelease,
} from './home-lock';

export interface OrcaPrepared {
  version: 1;
  dispatchToken: string;
  session: string;
  nonce: string;
  prompt: string;
  runtimeId: string;
  baseline: { entries: Record<string, unknown>[]; limited: boolean };
}

export interface OrcaChatReceipt {
  sessionId: string;
  operationId: string;
  fingerprint: string;
  commandFingerprint?: string;
  epoch: string;
  fence: number;
}

export interface OrcaAccepted extends OrcaPrepared {
  requestId: string;
  orcaSessionId: string;
  delivery: 'admitted_queued' | 'admitted_submitted';
  chat?: OrcaChatReceipt;
}

export interface OrcaVerified {
  text: string;
  requestId: string;
  orcaSessionId: string;
}

export type OrcaWaitDisplay = {
  requestId: string;
  orcaSessionId: string;
  runtimeId: string;
} & ({ state: 'waiting'; stage?: 'queued' | 'submitted' } |
  { state: 'running' | 'human_wait' | 'terminal' | 'unavailable'; stage?: never });

export type OrcaTerminal = {
  requestId: string;
  orcaSessionId: string;
  runtimeId: string;
} & ({ status: 'done'; turn: 'own' | 'shared'; outcome: 'success' | 'failure' | 'cancellation'; desktopStop?: OrcaDesktopTurn } |
  { status: 'refused'; reason: 'rejected_before_turn' | 'send_refused' });

export function hasOwnSuccessfulTurn(proof: OrcaTerminal): boolean {
  return proof.status === 'done' && proof.turn === 'own' && proof.outcome === 'success';
}

export function isExclusiveTerminalProof(accepted: OrcaAccepted, value: unknown): value is OrcaTerminal {
  return matchesOrcaTerminal(accepted, value) && hasOwnSuccessfulTurn(value);
}

export function isBodylessTerminalProof(accepted: OrcaAccepted, value: unknown): value is OrcaTerminal {
  if (!matchesOrcaTerminal(accepted, value)) return false;
  if (value.status === 'refused') return true;
  if (value.turn === 'shared') return value.outcome === 'cancellation' && !!value.desktopStop;
  return value.turn === 'own' && (value.outcome === 'failure' || value.outcome === 'cancellation');
}

export function matchesOrcaTerminal(a: OrcaAccepted, value: unknown): value is OrcaTerminal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const t = value as Record<string, unknown>;
  if (t.requestId !== a.requestId || t.orcaSessionId !== a.orcaSessionId || t.runtimeId !== a.runtimeId ||
      t.stage !== undefined || t.blockedOn !== undefined) return false;
  if (t.desktopStop !== undefined && (t.status !== 'done' || t.turn !== 'shared' || t.outcome !== 'cancellation' ||
      !a.chat || !validDesktopTurn(t.desktopStop) || t.desktopStop.fence < a.chat.fence)) return false;
  if (t.status === 'done') {
    return t.reason === undefined && (t.turn === 'own' || t.turn === 'shared') &&
      (t.outcome === 'success' || t.outcome === 'failure' || t.outcome === 'cancellation');
  }
  return t.status === 'refused' && t.turn === undefined && t.outcome === undefined &&
    (t.reason === 'rejected_before_turn' || t.reason === 'send_refused');
}

export type OrcaRunCheckpoint = (
  | { mode: 'new'; dispatchToken: string;
      beforeSend(prepared: OrcaPrepared): Promise<void>;
      claimSend?(nonce: string): Promise<void>;
      startToolTrialSend?(nonce: string, start: () => { pending: Promise<OrcaSendAccepted> }):
        Promise<{ pending: Promise<OrcaSendAccepted> } | undefined>;
      onNotAdmitted?(): Promise<void>;
      afterDesktopStop?: { accepted: OrcaAccepted; turn: OrcaDesktopTurn };
      // The optional monotonic deadline applies to the fresh display observer.
      onAccepted(accepted: OrcaAccepted, observationDeadline?: number): Promise<void> }
  | { mode: 'resume'; dispatchToken: string; accepted: OrcaAccepted }
) & {
  /** One source-bound tooling admission or the exact marker of a stored acceptance. */
  toolTrialId?: string;
  toolTrialNative?: OrcaTrialNative;
  toolOptIn?: true;
  answerOnly?: true;
  // A display-only observation. The adapter never awaits this callback.
  onWaitDisplay?(sample: OrcaWaitDisplay): void | Promise<void>;
  onVerified(answer: OrcaVerified): Promise<void>;
  // True authorizes /stop cleanup after exact own-success proof is durable in both places.
  onTerminal?(proof: OrcaTerminal, persistHomeProof: () => Promise<void>): Promise<boolean>;
  // A successful own turn whose final text stays unverifiable has a separate
  // durable terminal path. The ledger records the request proof before this
  // callback writes the same proof into the exact Home lease.
  onAnswerUnverifiable?(proof: OrcaTerminal, persistHomeProof: () => Promise<void>,
    failure?: OrcaAnswerVerificationFailure): Promise<boolean>;
  // A bodyless terminal can retire its exact Home lease without authorizing an answer.
  onBodylessTerminal?(proof: OrcaTerminal, persistHomeProof: () => Promise<void>): Promise<boolean>;
  // A shared cancellation needs the persisted native Stop binding and a journal terminal.
  confirmDesktopStop?(proof: OrcaTerminal): Promise<OrcaDesktopTurn | undefined>;
};

export type OrcaAnswerVerificationFailure = 'history_boundary' | 'reply_frame';

export type OrcaDisposition = 'target_busy' | 'not_sent' | 'resume_wait' | 'reconcile' | 'terminal';

export class OrcaAskError extends Error {
  constructor(message: string, readonly disposition: OrcaDisposition,
    readonly termination: 'failed' | 'interrupted' | 'timeout' = 'failed') {
    super(message);
  }
}
