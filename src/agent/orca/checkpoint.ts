export { inspectPreparedOrcaHome, releaseVerifiedOrcaHome, type OrcaPreparedOwner, type OrcaVerifiedRelease } from './home-lock';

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

export type OrcaRunCheckpoint = (
  | { mode: 'new'; dispatchToken: string;
      beforeSend(prepared: OrcaPrepared): Promise<void>;
      onAccepted(accepted: OrcaAccepted): Promise<void> }
  | { mode: 'resume'; dispatchToken: string; accepted: OrcaAccepted }
) & { onVerified(answer: OrcaVerified): Promise<void> };

export type OrcaDisposition = 'target_busy' | 'not_sent' | 'resume_wait' | 'reconcile' | 'terminal';

export class OrcaAskError extends Error {
  constructor(message: string, readonly disposition: OrcaDisposition,
    readonly termination: 'failed' | 'interrupted' | 'timeout' = 'failed') {
    super(message);
  }
}
