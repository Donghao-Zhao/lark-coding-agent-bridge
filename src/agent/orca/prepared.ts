import type { OrcaPrepared } from './checkpoint';
import { isRequestId } from './send';
import { toolTrialCommand, toolTrialIdFromText } from './tool-trial';

export const readLimit = 100;
// Reserve the whole suffix before sending so a count-limited read can retain
// every baseline entry. Only the one-tool trial expects a third entry.
export const orcaBaselineReadLimit = (toolTrial: boolean) => readLimit - (toolTrial ? 3 : 2);
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
type Entry = Record<string, unknown>;

const toolNamePattern = /^[a-z][a-z0-9_-]{0,31}$/u;
const maxToolEntries = 24;
const maxDistinctTools = 8;
const maxToolSummaryLength = 512;

export function validCompletedTool(value: unknown): value is Entry & { kind: 'tool'; name: string; state: 'completed' } {
  return isRecord(value) && value.kind === 'tool' && typeof value.name === 'string' &&
    value.name.length <= 32 && toolNamePattern.test(value.name) && value.state === 'completed' &&
    Object.keys(value).length === 3 && Object.keys(value).every(key => ['kind', 'name', 'state'].includes(key));
}

export function validEntry(value: unknown): value is Entry {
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
      // Historical entries remain opaque baseline data. The new-turn suffix
      // uses validCompletedTool() before any tool name reaches the summary.
      return typeof value.name === 'string';
    default:
      return false;
  }
}

function escapeMarkdownToolName(name: string) {
  return name.replace(/[\\`*_{}\[\]()#+\-.!|>]/gu, '\\$&');
}

export function toolSummary(entries: readonly unknown[]): string | undefined {
  if (!entries.length) return;
  if (entries.length > maxToolEntries || !entries.every(validCompletedTool)) {
    throw new Error('Orca tool interval is invalid or exceeds its safe summary bound.');
  }
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  if (counts.size > maxDistinctTools || [...counts.values()].some(count => count > maxToolEntries)) {
    throw new Error('Orca tool summary exceeds its safe count bound.');
  }
  const summary = '工具 · ' + [...counts.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, count]) => `${escapeMarkdownToolName(name)} 已完成（${count} 次）`).join('；');
  if (summary.length > maxToolSummaryLength) throw new Error('Orca tool summary exceeds its safe output bound.');
  return summary;
}

const questionEnd = '\nEnd of question.';

function framePrefix(nonce: string, trial?: string) {
  return [
    'Answer the question below. In your final reply put these exact markers on the first and last lines.',
    trial ? [
      'Put only your answer between the markers. Use no outer code fence.',
      'Call one foreground shell tool exactly once with this read-only command:',
      toolTrialCommand(trial),
      'Wait for the tool in that call (yield_time_ms at least 15000 if available). Use no other tools and send no commentary.',
      'After a successful read, reply with ACK- followed by the question marker. Do not include the command, path or file contents.',
    ].join('\n') : 'Put only your answer between the markers. Use no outer code fence or tools.',
    '[bridge-reply ' + nonce + ']', '[/bridge-reply ' + nonce + ']', 'Question:', '',
  ].join('\n');
}

export function frame(text: string, nonce: string, trial?: string) {
  if (trial && trial !== toolTrialIdFromText(text)) throw new Error('Invalid Orca trial marker.');
  return framePrefix(nonce, trial) + text + questionEnd;
}

function validBaseline(value: unknown): value is OrcaPrepared['baseline'] {
  if (!isRecord(value) || !Array.isArray(value.entries) || typeof value.limited !== 'boolean') return false;
  const e = value.entries;
  return e.length <= orcaBaselineReadLimit(false) && e.every(validEntry) && e.at(-1)?.kind === 'message' &&
    e.at(-1)?.role === 'assistant' && (value.limited || !e.some(entry => entry.shortened === true));
}

// Check the persisted envelope's grammar. Only session and nonce can be
// independently matched to a local lease before an acceptance exists.
export function validPrepared(prepared: OrcaPrepared) {
  if (!isRecord(prepared) || prepared.version !== 1 || !isRequestId(prepared.nonce) ||
      typeof prepared.dispatchToken !== 'string' || !prepared.dispatchToken.trim() ||
      typeof prepared.runtimeId !== 'string' || !prepared.runtimeId.trim() ||
      typeof prepared.prompt !== 'string' || !validBaseline(prepared.baseline)) return false;
  const trial = /\nQuestion:\n(GATE3-TOOL-[a-f0-9]{32})\nEnd of question\.$/u.exec(prepared.prompt)?.[1];
  if (trial && prepared.prompt === frame(trial, prepared.nonce, toolTrialIdFromText(trial))) {
    return !JSON.stringify(prepared.baseline.entries).includes(prepared.nonce);
  }
  const prefix = framePrefix(prepared.nonce);
  if (!prepared.prompt.startsWith(prefix) || !prepared.prompt.endsWith(questionEnd)) return false;
  const question = prepared.prompt.slice(prefix.length, -questionEnd.length);
  return question.length > 0 && !question.includes('\0') && !question.includes(prepared.nonce) &&
    !JSON.stringify(prepared.baseline.entries).includes(prepared.nonce);
}
