const labels = {
  received: '已收到，准备处理',
  accepted: 'Orca 已受理',
  queued: '已排队',
  submitted: '已提交',
  running: '正在处理',
  human_wait: '等待人工处理',
  verifying: '正在核验结果',
  unavailable: '暂时无法确认处理状态',
  accepted_unavailable: 'Orca 已受理，当前状态待确认',
  stopped: '已停止发送答案',
  failed: '未能取得可发送的答案',
} as const;

export type LiveCardFrame = keyof typeof labels | 'answer';
export type LiveCardPayload = { frame: LiveCardFrame; content: string; uuid: string };
export type LiveCardUpdate = LiveCardPayload & { sequence: number; applied?: true; thoughts?: OrcaThoughtDisplay[] };
export type LiveCardIntent = { frame: LiveCardFrame; thoughts?: OrcaThoughtDisplay[] };
export interface OrcaLiveCardState {
  initial?: LiveCardPayload;
  cardId?: string;
  replyId?: string;
  update?: LiveCardUpdate;
}

export function renderLiveCard(frame: LiveCardFrame, answer?: string, thoughts: OrcaThoughtDisplay[] = []): string | undefined {
  const content = frame === 'answer' ? answer : Object.hasOwn(labels, frame) ? labels[frame] : undefined;
  if (!content?.trim()) return;
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: frame === 'answer' ? 'Orca 回复' : 'Orca' } },
    body: { elements: [content, ...thoughts.map(thought => thoughtLabel(frame, thought))]
      .map(text => ({ tag: 'div', text: { tag: 'plain_text', content: text } })) },
  });
}

function thoughtLabel(frame: LiveCardFrame, thought: OrcaThoughtDisplay): string {
  if (thought.state === 'running' && frame !== 'answer') return '思考中';
  const ms = thought.durationMs;
  if (ms === undefined) return 'Thought';
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (seconds < 60) return `Thought for ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const tail = `${minutes % 60}m ${seconds % 60}s`;
  return `Thought for ${minutes < 60 ? tail : `${Math.floor(minutes / 60)}h ${tail}`}`;
}

export function validLiveCardThoughts(thoughts: unknown): thoughts is OrcaThoughtDisplay[] {
  return Array.isArray(thoughts) && thoughts.length > 0 && thoughts.length <= ORCA_THOUGHT_LIMIT && thoughts.every(thought =>
    thought && (thought.state === 'running' || thought.state === 'completed') &&
    Object.keys(thought).every(k => k === 'state' || k === 'durationMs') &&
    (thought.durationMs === undefined || thought.state === 'completed' && Number.isSafeInteger(thought.durationMs) && thought.durationMs >= 0));
}

export function terminalLiveFrame(frame: LiveCardFrame): boolean {
  return frame === 'answer' || frame === 'stopped' || frame === 'failed';
}
import { ORCA_THOUGHT_LIMIT, type OrcaThoughtDisplay } from '../agent/orca/thought-history';
