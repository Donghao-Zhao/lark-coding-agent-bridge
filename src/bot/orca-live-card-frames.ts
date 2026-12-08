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
export type LiveCardUpdate = LiveCardPayload & { sequence: number; applied?: true };
export interface OrcaLiveCardState {
  initial?: LiveCardPayload;
  cardId?: string;
  replyId?: string;
  update?: LiveCardUpdate;
}

export function renderLiveCard(frame: LiveCardFrame, answer?: string): string | undefined {
  const content = frame === 'answer' ? answer : Object.hasOwn(labels, frame) ? labels[frame] : undefined;
  if (!content?.trim()) return;
  return JSON.stringify({
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: frame === 'answer' ? 'Orca 回复' : 'Orca' } },
    body: { elements: [{ tag: 'div', text: { tag: 'plain_text', content } }] },
  });
}

export function terminalLiveFrame(frame: LiveCardFrame): boolean {
  return frame === 'answer' || frame === 'stopped' || frame === 'failed';
}
