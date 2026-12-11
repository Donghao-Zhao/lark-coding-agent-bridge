import { randomUUID } from 'node:crypto';
import type { OrcaPrepared } from '../../src/agent/orca/checkpoint';
import { frame } from '../../src/agent/orca/prepared';

export function syntheticOrcaPreparation(dispatchToken: string, session: string, text: string): OrcaPrepared {
  const nonce = randomUUID();
  const prompt = frame(text, nonce);
  return { version: 1, dispatchToken, session, nonce, prompt, runtimeId: 'fake-runtime',
    baseline: { entries: [{ kind: 'message', role: 'assistant', text: 'ready' }], limited: false } };
}
