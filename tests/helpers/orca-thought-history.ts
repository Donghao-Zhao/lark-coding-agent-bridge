import type { OrcaAccepted } from '../../src/agent/orca/checkpoint';

/** Orca 1.4.298 history shapes exercised by the gate 98 probes. These values
 * are synthetic and deliberately contain fields that must never be rendered. */
export function thoughtHistory(a: OrcaAccepted, revision: number, state: 'running' | 'completed') {
  const chat = a.chat!;
  const itemId = `orca:${chat.operationId}`;
  const turnId = 'codex:current-turn';
  const turnScope = { kind: 'turn', turnItemId: turnId };
  const observedAt = 1_000;
  const body = { kind: 'turn', state: 'running', userItemId: itemId, startedAt: 900 };
  const message = { kind: 'message', role: 'reasoning', state, blocks: [{ type: 'text', text: 'PRIVATE-THOUGHT' }],
    ...(state === 'completed' && { completedAt: 3_200 }) };
  const items = [
    { itemId: 'codex:prior-turn', sequence: 12, revision: 4, body: { kind: 'turn', state: 'completed' } },
    { itemId: 'codex:prior-reasoning', sequence: 13, revision: 3, body: { ...message, state: 'completed' },
      turnScope: { kind: 'turn', turnItemId: 'codex:prior-turn' } },
    { itemId, sequence: 14, revision: 1, body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: a.prompt }] },
      turnScope: { kind: 'thread' } },
    { itemId: turnId, sequence: 15, revision: 1, body },
    { itemId: 'codex:child-reasoning', sequence: 16, revision: 2, body: message, turnScope, agentId: 'child' },
    { itemId: 'codex:root-reasoning', sequence: 17, revision, observedAt, body: message, turnScope },
  ];
  return { ok: true, providerSession: { key: 'session_id', id: 'synthetic-provider' }, page: {
    sessionId: chat.sessionId, epoch: chat.epoch, fence: chat.fence + 1, direction: 'tail',
    items, hasOlder: false, hasNewer: false, hostNow: 5_000, liveCursor: { epoch: chat.epoch, sequence: 17 + revision },
    window: { oldest: { epoch: chat.epoch, sequence: 12 }, newest: { epoch: chat.epoch, sequence: 17 },
      nextCursor: { epoch: chat.epoch, sequence: 12 } },
    latestTurn: { itemId: turnId, observedAt: 900, turn: body }, removedItemIds: [], actionablePromptIds: [], working: true,
    submissions: [{ clientMessageId: chat.operationId, providerItemId: itemId, payloadFingerprint: chat.fingerprint,
      dispatchState: 'accepted', fence: chat.fence + 1, submittedSequence: 14 }],
  } };
}

export function toolHistory(a: OrcaAccepted, revision: number, toolState: 'running' | 'completed' | 'failed') {
  const sample = thoughtHistory(a, 4, 'completed');
  const root = sample.page.items.at(-1)!;
  return { ...sample, page: { ...sample.page, liveCursor: { ...sample.page.liveCursor, sequence: 30 + revision },
    items: [...sample.page.items, { itemId: 'codex:tool-row', sequence: 17, sequenceIndex: 1, revision,
      turnScope: root.turnScope, body: { kind: 'tool-call', callId: 'PRIVATE-CALL-ID', name: 'shell', state: toolState,
        input: { command: 'PRIVATE-HISTORY-CMD', cwd: '/PRIVATE-HISTORY-CWD' }, output: { head: 'PRIVATE-HISTORY-OUT' },
        ...(toolState !== 'running' && { durationMs: 5902 }) } },
    ...(toolState === 'completed' ? [{ ...root, itemId: 'codex:later-reasoning', sequenceIndex: 2 }] : [])],
  } };
}
