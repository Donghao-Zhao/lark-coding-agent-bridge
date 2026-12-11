export const orcaOwnerOpenId = /^ou_[A-Za-z0-9_-]+$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const digest = /^[a-f0-9]{64}$/u;

export interface OrcaOwnerCandidate {
  openId: string;
  messageId: string;
  chatId: string;
}

interface OrcaOwnerAttempt {
  scope: string;
  attempt: string;
  issuedAt: number;
  expiresAt: number;
}

export type OrcaOwnerBinding = { profileId: string } & (
  | { phase: 'ready' | 'cancelled' }
  | (OrcaOwnerAttempt & { phase: 'pending'; verifier: string })
  | (OrcaOwnerAttempt & { phase: 'claimed'; candidate: OrcaOwnerCandidate })
  | { phase: 'bound'; scope: string; openId: string }
);

export function normalizeOrcaOwnerBinding(value: unknown): OrcaOwnerBinding {
  const state = value as OrcaOwnerBinding | undefined;
  if (state && typeof state.profileId === 'string' && uuid.test(state.profileId)) {
    const { phase, profileId } = state;
    if (phase === 'ready' || phase === 'cancelled') return { phase, profileId };
    if ('scope' in state && typeof state.scope === 'string' && digest.test(state.scope)) {
      const { scope } = state;
      if (phase === 'bound' && typeof state.openId === 'string' && orcaOwnerOpenId.test(state.openId)) {
        return { phase, profileId, scope, openId: state.openId };
      }
      if ((phase === 'pending' || phase === 'claimed') && typeof state.attempt === 'string' && uuid.test(state.attempt) &&
          Number.isSafeInteger(state.issuedAt) && Number.isSafeInteger(state.expiresAt) && state.expiresAt > state.issuedAt) {
        const { attempt, issuedAt, expiresAt } = state;
        const base = { profileId, scope, attempt, issuedAt, expiresAt };
        if (phase === 'pending' && typeof state.verifier === 'string' && digest.test(state.verifier)) {
          return { ...base, phase, verifier: state.verifier };
        }
        if (phase === 'claimed' && state.candidate) {
          const { openId, messageId, chatId } = state.candidate;
          if (typeof openId === 'string' && orcaOwnerOpenId.test(openId) &&
              typeof messageId === 'string' && /^om_[A-Za-z0-9_-]+$/u.test(messageId) &&
              typeof chatId === 'string' && /^oc_[A-Za-z0-9_-]+$/u.test(chatId)) {
            return { ...base, phase, candidate: { openId, messageId, chatId } };
          }
        }
      }
    }
  }
  throw new Error('Invalid Orca owner binding state.');
}
