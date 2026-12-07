export {
  inspectPreparedOrcaHome, recoverOrcaHomeAcceptance, releaseStoppedOrcaHome, releaseUnstartedOrcaHome,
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

export type OrcaTerminal = {
  requestId: string;
  orcaSessionId: string;
  runtimeId: string;
} & ({ status: 'done'; turn: 'own' | 'shared'; outcome: 'success' | 'failure' | 'cancellation' } |
  { status: 'refused'; reason: 'rejected_before_turn' | 'send_refused' });

export function matchesOrcaTerminal(a: OrcaAccepted, t: OrcaTerminal): boolean {
  return !!t && t.requestId === a.requestId && t.orcaSessionId === a.orcaSessionId && t.runtimeId === a.runtimeId &&
    (t.status === 'done' && (t.turn === 'own' || t.turn === 'shared') &&
      ['success', 'failure', 'cancellation'].includes(t.outcome) ||
      t.status === 'refused' && ['rejected_before_turn', 'send_refused'].includes(t.reason));
}

export type OrcaRunCheckpoint = (
  | { mode: 'new'; dispatchToken: string;
      beforeSend(prepared: OrcaPrepared): Promise<void>;
      claimSend?(nonce: string): Promise<void>;
      onNotAdmitted?(): Promise<void>;
      onAccepted(accepted: OrcaAccepted): Promise<void> }
  | { mode: 'resume'; dispatchToken: string; accepted: OrcaAccepted }
) & {
  onVerified(answer: OrcaVerified): Promise<void>;
  onTerminal?(proof: OrcaTerminal, persistHomeProof: () => Promise<void>): Promise<boolean>;
};

export type OrcaDisposition = 'target_busy' | 'not_sent' | 'resume_wait' | 'reconcile' | 'terminal' | 'stopped_terminal';

export class OrcaAskError extends Error {
  constructor(message: string, readonly disposition: OrcaDisposition,
    readonly termination: 'failed' | 'interrupted' | 'timeout' = 'failed') {
    super(message);
  }
}
