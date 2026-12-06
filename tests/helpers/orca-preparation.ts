import { randomUUID } from 'node:crypto';
import type { OrcaPrepared } from '../../src/agent/orca/checkpoint';

export function syntheticOrcaPreparation(dispatchToken: string, session: string, text: string): OrcaPrepared {
  const nonce = randomUUID();
  const prompt = [
    'Answer the question below. In your final reply put these exact markers on the first and last lines.',
    'Put only your answer between the markers. Use no outer code fence or tools.',
    `[bridge-reply ${nonce}]`, `[/bridge-reply ${nonce}]`, 'Question:', text, 'End of question.',
  ].join('\n');
  return { version: 1, dispatchToken, session, nonce, prompt, runtimeId: 'fake-runtime',
    baseline: { entries: [{ kind: 'message', role: 'assistant', text: 'ready' }], limited: false } };
}
