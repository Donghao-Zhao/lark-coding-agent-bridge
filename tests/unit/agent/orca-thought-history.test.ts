import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { OrcaAccepted } from '../../../src/agent/orca/checkpoint';
import { canReadOrcaThought, readOrcaTraceItemDetail, followsOrcaProgress, projectOrcaThoughtHistory, supportsThoughtAcrossGap } from '../../../src/agent/orca/thought-history';
import { canonicalizeJcs } from '../../../src/session/jcs';
import { thoughtHistory, toolHistory } from '../../helpers/orca-thought-history';

function admitted(operationId: string, prompt: string): OrcaAccepted {
  const sessionId = 'structured-a';
  const payload = { method: 'agentSession.send', sessionId,
    fields: { body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: prompt }] } } };
  return { version: 1, dispatchToken: operationId, runtimeId: 'runtime-a', orcaSessionId: 'public-home-a',
    requestId: operationId, prompt, session: 'orca_session_id:public-home-a', nonce: operationId,
    baseline: { entries: [], limited: false }, delivery: 'admitted_submitted', chat: {
      sessionId, operationId, epoch: 'epoch-a', fence: 2, commandFingerprint: 'b'.repeat(64),
      fingerprint: createHash('sha256').update(canonicalizeJcs(payload)).digest('hex'),
    } };
}

describe('versioned Orca Thought ownership', () => {
  const a = admitted('request-a', 'source A');
  const b = admitted('request-b', 'source B');

  it('binds source receipts and produces only stable root reasoning metadata', () => {
    expect(canReadOrcaThought(a)).toBe(true);
    expect(canReadOrcaThought({ ...a, prompt: b.prompt })).toBe(false);
    expect(canReadOrcaThought({ ...a, chat: { ...a.chat!, commandFingerprint: undefined } })).toBe(false);
    const view = projectOrcaThoughtHistory(thoughtHistory(a, 4, 'completed'), a);
    expect(view).toMatchObject({ kind: 'own', turnId: 'codex:current-turn', items: [
      { itemId: 'codex:root-reasoning', sequence: 17, revision: 4, state: 'completed', durationMs: 2200 },
    ] });
    expect(JSON.stringify(view)).not.toContain('PRIVATE-THOUGHT');
    expect(projectOrcaThoughtHistory(thoughtHistory(a, 4, 'completed'), b)).toEqual({ kind: 'generic' });
    expect(projectOrcaThoughtHistory(thoughtHistory(b, 2, 'running'), a)).toEqual({ kind: 'generic' });
    const edited = thoughtHistory(a, 4, 'completed');
    edited.page.submissions[0]!.payloadFingerprint = b.chat!.fingerprint;
    expect(projectOrcaThoughtHistory(edited, a)).toEqual({ kind: 'fenced' });
  });

  it.each([false, true])('projects only reasoning metadata even with lookalike public fields (shortened=%s)', shortened => {
    const source = toolHistory(a, 1, 'running');
    const reasoning = source.page.items.find(row => row.itemId === 'codex:root-reasoning')!;
    Object.assign(reasoning, { shortened, summary: 'PRIVATE-ROW-SUMMARY' });
    Object.assign(reasoning.body, {
      summary: 'PRIVATE-SUMMARY', reasoningSummary: 'PRIVATE-REASONING-SUMMARY',
      publicSummary: 'PRIVATE-PUBLIC-SUMMARY', visibility: 'public',
    });
    const sample = projectOrcaThoughtHistory(source, a, true);
    if (sample.kind !== 'own') throw new Error('Fixture must be exclusively owned');
    expect(sample.items[0]).toEqual({ itemId: reasoning.itemId, sequence: 17, revision: 4, state: 'completed', durationMs: 2200 });
    const call = sample.items[1]!;
    expect(call).toMatchObject({ category: 'command', tool: 'shell', state: 'running' });
    expect(readOrcaTraceItemDetail({ item: { ...reasoning, ...call } }, sample.turnId, call)).toBeUndefined();
    expect(sample).not.toHaveProperty('summary');
    expect(JSON.stringify(sample)).not.toMatch(/PRIVATE-(?:THOUGHT|.*SUMMARY)/u);
  });

  const privateDir = '/SYNTHETIC/PRIVATE/BRIDGE-WORKDIR';
  const publicFile = '/fixture/public.txt';

  function crossToolHistory(a: OrcaAccepted, privateCwd = true) {
    const base = toolHistory(a, 1, 'running');
    const shell = base.page.items.at(-1)!;
    Object.assign(shell, { sequenceIndex: 2 });
    Object.assign(shell.body, { input: { command: 'printf PUBLIC-COMMAND',
      ...(privateCwd && { cwd: privateDir }) }, output: { head: 'PUBLIC-SHELL ' + privateDir } });
    const tool = { ...shell, itemId: 'codex:neighbor-tool', sequenceIndex: 1,
      body: { kind: 'tool-call', callId: 'neighbor-id', name: 'feishu/fetch_doc', state: 'completed',
        mcpIdentity: { server: 'feishu', tool: 'fetch_doc' },
        input: { args: [privateDir, publicFile, 'PUBLIC-TOOL-ARG'] },
        output: { head: JSON.stringify({ status: 'PUBLIC-TOOL-RESULT ' + privateDir, path: publicFile }) } } };
    // The emitting tool may be earlier than the row declaring its cwd.
    const source = { ...base, page: { ...base.page, items: [...base.page.items.slice(0, -1), tool, shell] } };
    return { source, shell, tool };
  }

  it('masks a known working directory across all tools in the attributed snapshot', () => {
    const { source, tool } = crossToolHistory(a);
    const sample = projectOrcaThoughtHistory(source, a, true);
    if (sample.kind !== 'own') throw new Error('Fixture must have an owned turn');
    const item = sample.items.find(row => row.itemId === tool.itemId);
    expect(item).toMatchObject({ tool: 'feishu/fetch_doc', state: 'completed' });
    expect(JSON.stringify(sample)).not.toContain(privateDir);
    expect(JSON.stringify(item)).toContain('PUBLIC-TOOL-ARG');
    expect(JSON.stringify(item)).toContain(publicFile);
    expect(JSON.stringify(item)).toContain('PUBLIC-TOOL-RESULT [REDACTED]');
  });

  it('holds free-form details until an incomplete source can supply the same-revision full item', () => {
    const { source, shell, tool } = crossToolHistory(a);
    const full = structuredClone(shell);
    Object.assign(shell, { shortened: true });
    Object.assign(shell.body, { input: { command: 'printf PUBLIC-COMMAND' } });
    const sample = projectOrcaThoughtHistory(source, a, true);
    if (sample.kind !== 'own') throw new Error('Fixture must have an owned turn');
    expect(sample.partial).toBe(true);
    const sibling = sample.items.find(row => row.itemId === tool.itemId)!;
    const original = sample.items.find(row => row.itemId === shell.itemId)!;
    expect(sibling).toMatchObject({ tool: 'feishu/fetch_doc', state: 'completed' });
    expect(sibling).not.toHaveProperty('input');
    expect(sibling).not.toHaveProperty('output');
    expect(original).not.toHaveProperty('command');
    expect(readOrcaTraceItemDetail({ item: { ...full, revision: full.revision + 1 } }, sample.turnId, original)).toBeUndefined();
    const detail = readOrcaTraceItemDetail({ item: full }, sample.turnId, original);
    expect(detail).toBe(full);
    source.page.items[source.page.items.length - 1] = full;
    const expanded = projectOrcaThoughtHistory(source, a, true, false, undefined,
      { previous: sample, expanded: new Set([full.itemId]) });
    if (expanded.kind !== 'own') throw new Error('Fixture must preserve its proof after expansion');
    const next = expanded.items.find(row => row.itemId === tool.itemId);
    expect(followsOrcaProgress(sibling, next)).toBe(true);
    expect(JSON.stringify(next)).toContain('PUBLIC-TOOL-ARG');
    expect(JSON.stringify(expanded)).not.toContain(privateDir);
    expect(JSON.stringify(expanded)).toContain('printf PUBLIC-COMMAND');
  });

  it('carries known directories only within the same request and detects same-revision source edits', () => {
    const first = crossToolHistory(a);
    const previous = projectOrcaThoughtHistory(first.source, a, true);
    if (previous.kind !== 'own') throw new Error('Fixture must have an owned turn');
    const anotherRead = crossToolHistory(a, false);
    anotherRead.shell.revision++;
    const continued = projectOrcaThoughtHistory(anotherRead.source, a, true, false, undefined, { previous });
    expect(JSON.stringify(continued)).not.toContain(privateDir);
    expect(JSON.stringify(continued)).toContain('PUBLIC-TOOL-ARG');
    anotherRead.tool.body.input.args.push('injected later');
    const altered = projectOrcaThoughtHistory(anotherRead.source, a, true, false, undefined, { previous });
    if (altered.kind !== 'own') throw new Error('Fixture still has the same turn owner');
    expect(followsOrcaProgress(previous.items.find(row => row.itemId === first.tool.itemId)!,
      altered.items.find(row => row.itemId === first.tool.itemId))).toBe(false);
    const other = crossToolHistory(b, false);
    expect(JSON.stringify(projectOrcaThoughtHistory(other.source, b, true, false, undefined, { previous }))).toContain(privateDir);
  });

  it('accepts the exact queued handoff and rejects a source edit', () => {
    const sample = thoughtHistory(a, 3, 'running');
    const handoff = 'resolved-agent-operation';
    const submission = { ...sample.page.submissions[0]!, clientMessageId: handoff, queuedMessageId: a.chat!.operationId };
    sample.page.submissions = [submission];
    sample.page.items[2]!.itemId = 'orca:' + handoff;
    sample.page.latestTurn.turn.userItemId = 'orca:' + handoff;
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('own');
    submission.payloadFingerprint = b.chat!.fingerprint;
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('fenced');
  });

  it('rejects a shared handoff, provider steer and a manual input in the same root turn', () => {
    const sample = thoughtHistory(a, 3, 'running');
    const shared = { ...thoughtHistory(b, 3, 'running').page.submissions[0]!,
      answeredInTurn: { turnItemId: sample.page.latestTurn.itemId, via: 'steer' } };
    sample.page.submissions.push(shared);
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('fenced');
    sample.page.submissions.pop();
    Object.assign(sample.page.latestTurn.turn, { steered: true });
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('fenced');
    delete (sample.page.latestTurn.turn as { steered?: boolean }).steered;
    sample.page.items.push({ ...sample.page.items[2]!, itemId: 'manual', sequence: 18 });
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('fenced');
  });

  it('rejects a truncated page even when it still contains the opener and previous settled turn', () => {
    const sample = thoughtHistory(a, 4, 'completed');
    expect(projectOrcaThoughtHistory(sample, { ...a, chat: { ...a.chat!, epoch: 'other' } }).kind).toBe('fenced');
    expect(projectOrcaThoughtHistory(sample, { ...a, chat: { ...a.chat!, sessionId: 'other' } }).kind).toBe('fenced');
    expect(projectOrcaThoughtHistory({ ...sample, ok: false }, a).kind).toBe('generic');
    sample.page.hasOlder = true;
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('generic');
    sample.page.hasOlder = false;
    sample.page.items.splice(2, 1);
    expect(projectOrcaThoughtHistory(sample, a).kind).toBe('generic');
  });

  it.each([[false, 32], [true, 280]] as const)('keeps the per-turn display cap (rich=%s, cap=%i)', (rich, cap) => {
    const sample = thoughtHistory(a, 4, 'completed');
    const row = sample.page.items.pop()!;
    const items = Array.from({ length: cap + 1 }, (_, index) => ({ ...row, itemId: `current-${index}`, sequence: 17 + index }));
    sample.page.liveCursor.sequence = items.at(-1)!.sequence;
    sample.page.items.push(...items.slice(0, cap));
    const accepted = projectOrcaThoughtHistory(sample, a, rich);
    expect(accepted.kind === 'own' && accepted.items.length).toBe(cap);
    sample.page.items.push(items[cap]!);
    expect(projectOrcaThoughtHistory(sample, a, rich).kind).toBe('generic');
  });

  it('keeps the plain completed label whenever the recorded time interval is unproven', () => {
    const sample = thoughtHistory(a, 4, 'completed');
    Object.assign(sample.page.items.at(-1)!.body, { completedAt: 899 });
    expect(projectOrcaThoughtHistory(sample, a)).toMatchObject({ kind: 'own', items: [
      { itemId: 'codex:root-reasoning', sequence: 17, revision: 4, state: 'completed' },
    ] });
    expect(JSON.stringify(projectOrcaThoughtHistory(sample, a))).not.toContain('durationMs');
  });

  it('checks missing Thought against the actual tail and exclusive before coverage', () => {
    const source = thoughtHistory(a, 4, 'completed');
    const previous = projectOrcaThoughtHistory(source, a);
    if (previous.kind !== 'own') throw new Error('Fixture must have a trusted Thought');
    const { page } = source;
    page.items.pop(); // Thought 17 disappeared; the last visible row is 16.
    page.hasOlder = true;
    const supports = (first: number, last: number, before?: number) =>
      supportsThoughtAcrossGap(page, a, previous, 22, previous.provider, { first, last, before });
    expect(supports(12, 16)).toBe(false); // Tail still covers through head 22.
    expect(supports(12, 16, 18)).toBe(false); // Before 18 covers the hole at 17.
    expect(supports(12, 16, 17)).toBe(true); // The cursor is exclusive.

    page.items = [{ ...page.items[1]!, sequence: 18 }];
    page.submissions = [];
    expect(supports(18, 18, 20)).toBe(true); // Older rows are genuinely outside the page.
    page.hasOlder = false;
    expect(supports(18, 18, 20)).toBe(false); // This before reaches the beginning.
    expect(supports(18, 18)).toBe(false); // The full tail reaches the beginning as well.
  });

  it('recognizes only safe tool lifecycle facts and checks the call identity across revisions', () => {
    const source = toolHistory(a, 1, 'running');
    const rawTool = source.page.items.at(-1)!;
    const running = projectOrcaThoughtHistory(source, a);
    if (running.kind !== 'own') throw new Error('Fixture must be exclusively owned');
    const item = running.items[1]!;
    expect(item).toMatchObject({ tool: 'shell', state: 'running', sequence: 17, sequenceIndex: 1 });
    expect(JSON.stringify(running)).not.toMatch(/PRIVATE-HISTORY|PRIVATE-THOUGHT/u);
    const failed = toolHistory(a, 2, 'failed');
    expect(projectOrcaThoughtHistory(failed, a)).toMatchObject({ kind: 'own', items: [{ state: 'completed' }, { tool: 'shell', state: 'failed' }] });
    Object.assign(failed.page.items.at(-1)!.body, { endedAs: 'interrupted' });
    const result = projectOrcaThoughtHistory(failed, a);
    if (result.kind !== 'own') throw new Error('Fixture must be exclusively owned');
    expect(result.items[1]).toMatchObject({ tool: 'shell', state: 'interrupted', durationMs: 5902 });
    expect(followsOrcaProgress(item, result.items[1])).toBe(true);
    expect(followsOrcaProgress(result.items[1]!, item)).toBe(false);
    expect(followsOrcaProgress(item, { ...result.items[1]!, tool: 'shell', callId: 'other' })).toBe(false);
    Object.assign(failed.page.items.at(-1)!.body, { endedAs: 'unverifiable' });
    const gap = projectOrcaThoughtHistory(failed, a);
    expect(gap.kind === 'own' && gap.items).toHaveLength(1);
    Object.assign(rawTool.body, { name: 'read', durationMs: -1 });
    expect(projectOrcaThoughtHistory(source, a)).toMatchObject({ kind: 'own', items: [{ state: 'completed' }, { tool: 'read', state: 'running' }] });
    source.page.items.push({ ...rawTool, itemId: 'duplicate', sequenceIndex: 2 });
    expect(projectOrcaThoughtHistory(source, a)).toEqual({ kind: 'fenced' });
    source.page.items.pop();
    Object.assign(rawTool.body, { mcpIdentity: { server: 'PRIVATE-SERVER', tool: 'read' } });
    const mcp = projectOrcaThoughtHistory(source, a);
    expect(mcp.kind === 'own' && mcp.items).toHaveLength(1);
  });
});
