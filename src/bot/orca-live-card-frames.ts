import { ORCA_THOUGHT_LIMIT, safeOrcaToolName, validOrcaToolDuration,
  type OrcaProgressDisplay, type OrcaThoughtDisplay, type OrcaToolDisplay } from '../agent/orca/thought-history';
import { isRecord } from '../agent/orca/prepared';
import type { OrcaCardTrace } from './orca-execution-card';

export const liveCardLabels = {
  received: '已收到，准备处理',
  accepted: 'Orca 已受理',
  queued: '已排队',
  submitted: '已提交',
  running: '正在处理',
  human_wait: '等待人工处理',
  verifying: '正在核验结果',
  unavailable: '暂时无法确认处理状态',
  accepted_unavailable: 'Orca 已受理，当前状态待确认',
  completed: '执行完成',
  stopped: '已停止发送答案',
  failed: '未能取得可发送的答案',
  unverified_history: 'Orca 已完成，无法确认本轮正文的历史边界',
  unverified_frame: 'Orca 已完成，正式正文缺少完整的校验标记',
} as const;

export type LiveCardFrame = keyof typeof liveCardLabels | 'answer';
export type LiveCardPayload = { frame: LiveCardFrame; content: string; uuid: string };
type LiveCardProgress = { thoughts?: OrcaThoughtDisplay[]; progress?: OrcaProgressDisplay[]; trace?: OrcaCardTrace; execution?: true };
export type LiveCardUpdate = LiveCardPayload & LiveCardProgress & { sequence: number; applied?: true };
export type LiveCardIntent = LiveCardProgress & { frame: LiveCardFrame };
export type LiveCardViewWrite = {
  sequence: number; uuid: string; payloadSha256: string; proof: string; eventSha256: string;
  retried?: true; outcome?: 'interaction_busy' | 'unknown';
};
export interface OrcaLiveCardState {
  splitAnswer?: true;
  mountStarted?: true;
  initial?: LiveCardPayload;
  cardId?: string;
  replyId?: string;
  update?: LiveCardUpdate;
  viewSequence?: number;
  seenViews?: string[];
  viewWrite?: LiveCardViewWrite;
  completedTrace?: OrcaCardTrace;
}

export function renderLiveCard(frame: LiveCardFrame, answer?: string, progress: OrcaProgressDisplay[] = []): string | undefined {
  const content = frame === 'answer' ? answer : Object.hasOwn(liveCardLabels, frame) ? liveCardLabels[frame] : undefined;
  if (!content?.trim()) return;
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: frame === 'answer' ? 'Orca 回复' : 'Orca' } },
    body: { elements: [content, ...progress.map(item => 'tool' in item ? toolLabel(item) : thoughtLabel(frame, item))]
      .map(text => ({ tag: 'div', text: { tag: 'plain_text', content: text } })) },
  });
}

const toolState: Record<OrcaToolDisplay['state'], string> = {
  running: '运行中', completed: '已完成', failed: '失败', interrupted: '已中断',
};

function toolLabel(item: OrcaToolDisplay): string {
  const duration = item.durationMs === undefined ? '' : ` · ${item.durationMs < 1000
    ? `${Math.round(item.durationMs)}ms` : durationLabel(item.durationMs)}`;
  return `工具 · ${item.tool} ${toolState[item.state]}${duration}`;
}

function thoughtLabel(frame: LiveCardFrame, thought: OrcaThoughtDisplay): string {
  if (thought.state === 'running' && frame !== 'answer') return '思考中';
  const ms = thought.durationMs;
  if (ms === undefined) return 'Thought';
  return `Thought for ${durationLabel(ms)}`;
}

function durationLabel(ms: number): string {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const tail = `${minutes % 60}m ${seconds % 60}s`;
  return minutes < 60 ? tail : `${Math.floor(minutes / 60)}h ${tail}`;
}

function validThought(thought: unknown): thought is OrcaThoughtDisplay {
  return isRecord(thought) && (thought.state === 'running' || thought.state === 'completed') &&
    Object.keys(thought).every(k => k === 'state' || k === 'durationMs') &&
    (thought.durationMs === undefined || thought.state === 'completed' && typeof thought.durationMs === 'number' &&
      Number.isSafeInteger(thought.durationMs) && thought.durationMs >= 0);
}

export function validLiveCardThoughts(thoughts: unknown): thoughts is OrcaThoughtDisplay[] {
  return Array.isArray(thoughts) && thoughts.length > 0 && thoughts.length <= ORCA_THOUGHT_LIMIT && thoughts.every(validThought);
}

export function validLiveCardProgress(progress: unknown, frame: LiveCardFrame): progress is OrcaProgressDisplay[] {
  return Array.isArray(progress) && progress.length <= ORCA_THOUGHT_LIMIT && progress.some(item => isRecord(item) && safeOrcaToolName(item.tool)) &&
    progress.every((item: unknown) => isRecord(item) && (frame === 'running' || item.state !== 'running') && (validThought(item) ||
      safeOrcaToolName(item.tool) && typeof item.state === 'string' && Object.hasOwn(toolState, item.state) &&
      Object.keys(item).every(key => key === 'tool' || key === 'state' || key === 'durationMs') &&
      (item.durationMs === undefined || item.state !== 'running' && validOrcaToolDuration(item.durationMs))));
}

export function failedLiveFrame(frame: LiveCardFrame): boolean {
  return frame === 'failed' || frame === 'unverified_history' || frame === 'unverified_frame';
}

export function terminalLiveFrame(frame: LiveCardFrame): boolean {
  return frame === 'answer' || frame === 'completed' || frame === 'stopped' || failedLiveFrame(frame);
}

export function hasCompletedExecutionCard(card?: OrcaLiveCardState): boolean {
  return !!card?.splitAnswer && !!card.replyId && (card.update
    ? card.update.frame === 'completed' && card.update.applied === true
    : card.initial?.frame === 'completed');
}
