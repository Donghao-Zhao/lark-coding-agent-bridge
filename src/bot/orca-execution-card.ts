import { createHash, createHmac } from 'node:crypto';
import { ORCA_TRACE_LIMIT, type OrcaThoughtDisplay, type OrcaThoughtSnapshot, type OrcaTraceCall } from '../agent/orca/thought-history';
import { isRecord } from '../agent/orca/prepared';
import { ORCA_TRACE_TEXT_LIMIT } from '../agent/orca/trace-display';
import { liveCardLabels, terminalLiveFrame, type LiveCardFrame } from './orca-live-card-frames';

type TraceRow = (OrcaThoughtDisplay | OrcaTraceCall) & { id: string };
export type OrcaCardTrace = { rows: TraceRow[]; durationMs?: number; complete: boolean };
export type OrcaCardView = { page: number; entry?: string; chunk?: number; answer?: number };
export type OrcaCardGesture = { view: OrcaCardView; version: number; proof: string };
export type OrcaCardAction = { token: string; stop: true } | { token: string } & OrcaCardGesture;

const perPage = 10;
const safeNumber = (n: unknown, max = Number.MAX_SAFE_INTEGER): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
const duration = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const states = { running: '运行中', completed: '已完成', failed: '失败', interrupted: '已中断' } as const;
const traceIdentity = /^[a-f0-9]{15}$/u;

export function cardTrace(sample: OrcaThoughtSnapshot | undefined, terminal: boolean, trusted: boolean, binding: string): OrcaCardTrace {
  return { rows: (sample?.items ?? []).flatMap<TraceRow>(item => {
    const { state, durationMs, ...rest } = item;
    if (terminal && state === 'running') return [];
    const id = createHash('sha256').update(JSON.stringify([binding, sample!.turnId, item.itemId,
      'callId' in item ? item.callId : null])).digest('hex').slice(0, 15);
    const timing = durationMs === undefined ? {} : { durationMs };
    if (!('tool' in rest)) return [{ id, state: state as OrcaThoughtDisplay['state'], ...timing }];
    const { tool, category, command, input, output, partial, exitCode } = rest;
    return [{ id, tool, category, state, ...timing, ...(command !== undefined && { command }), ...(input !== undefined && { input }),
      ...(output !== undefined && { output }), ...(partial && { partial }), ...(exitCode !== undefined && { exitCode }) }];
  }), ...(sample?.durationMs !== undefined && (!terminal || sample.ended) && { durationMs: sample.durationMs }),
    complete: trusted && sample?.ended === true && !sample.partial && sample.items.every(item => item.state !== 'running') };
}

export function validOrcaCardTrace(trace: unknown): trace is OrcaCardTrace {
  if (!isRecord(trace) || typeof trace.complete !== 'boolean' ||
      !Object.keys(trace).every(key => ['rows', 'durationMs', 'complete'].includes(key)) ||
      trace.durationMs !== undefined && !duration(trace.durationMs) || !Array.isArray(trace.rows) ||
      trace.rows.length > ORCA_TRACE_LIMIT) return false;
  const ids = new Set<string>();
  return Buffer.byteLength(JSON.stringify(trace)) < 3_000_000 && trace.rows.every((row: unknown) => {
    if (!isRecord(row) || typeof row.id !== 'string' || !traceIdentity.test(row.id) || ids.has(row.id) ||
        typeof row.state !== 'string' || !Object.hasOwn(states, row.state) ||
        row.durationMs !== undefined && (!duration(row.durationMs) || row.state === 'running')) return false;
    ids.add(row.id);
    if (!Object.hasOwn(row, 'tool')) return (row.state === 'running' || row.state === 'completed') &&
      Object.keys(row).every(key => key === 'id' || key === 'state' || key === 'durationMs');
    return typeof row.tool === 'string' && row.tool.length > 0 && row.tool.length <= 512 &&
      (row.category === 'command' || row.category === 'tool') && (row.partial === undefined || row.partial === true) &&
      (row.exitCode === undefined || row.state === 'failed' && Number.isSafeInteger(row.exitCode)) &&
      Object.keys(row).every(key => ['id', 'tool', 'category', 'state', 'durationMs', 'command', 'input', 'output', 'partial', 'exitCode'].includes(key)) &&
      [row.command, row.input, row.output].every(value => value === undefined || typeof value === 'string' &&
        value.length <= ORCA_TRACE_TEXT_LIMIT * 2);
  });
}

export const orcaCardToken = (token: string, app: string, source: string) => createHash('sha256')
  .update(JSON.stringify(['orca-execution-card', token, app, source])).digest('hex').slice(0, 32);
export const orcaCardViewProof = (key: string, view: OrcaCardView, version: number) => createHmac('sha256', key)
  .update(JSON.stringify(['orca-execution-view', version, view.page, view.entry, view.chunk, view.answer])).digest('hex').slice(0, 24);

export function readOrcaCardAction(value: unknown): OrcaCardAction | undefined {
  if (!isRecord(value) || value.orca !== 'execution-v1' || typeof value.token !== 'string' || !/^[a-f0-9]{32}$/u.test(value.token)) return;
  if (value.action === 'stop' && Object.keys(value).length === 3) return { token: value.token, stop: true };
  if (value.action !== 'page' || !safeNumber(value.page, ORCA_TRACE_LIMIT) ||
      !safeNumber(value.v) ||
      typeof value.proof !== 'string' || !/^[a-f0-9]{24}$/u.test(value.proof) ||
      value.entry !== undefined && (typeof value.entry !== 'string' || !traceIdentity.test(value.entry)) ||
      value.chunk !== undefined && (!safeNumber(value.chunk, 128) || value.entry === undefined) ||
      value.answer !== undefined && !safeNumber(value.answer, 100) ||
      !Object.keys(value).every(key => ['orca', 'token', 'action', 'page', 'entry', 'chunk', 'answer', 'v', 'proof'].includes(key))) return;
  return { token: value.token, version: value.v, proof: value.proof,
    view: { page: value.page, entry: value.entry, chunk: value.chunk, answer: value.answer } };
}

function plain(content: string) { return { tag: 'plain_text', content }; }
function text(content: string, elementId?: string) { return { tag: 'div', text: plain(content), ...(elementId && { element_id: elementId }) }; }
function panel(id: string, title: string, elements: object[], expanded = false) {
  return { tag: 'collapsible_panel', element_id: id, header: { title: plain(title) }, expanded, elements };
}
function button(token: string, label: string, view: OrcaCardView | undefined, version: number, signingKey: string) {
  return { tag: 'button', text: plain(label), type: 'default', behaviors: [{ type: 'callback', value: {
    // The SDK deduplicates the first 128 characters. Put all view coordinates
    // before the token so a revisit on a newer CardKit sequence stays usable.
    orca: 'execution-v1', ...(view ? { action: 'page', v: version, ...view, proof: orcaCardViewProof(signingKey, view, version) } : { action: 'stop' }), token,
  } }] };
}

function chunks(value: string, maxJsonBytes: number, maxPages = Infinity): string[] {
  const pages: string[] = [];
  let page = '', size = 0;
  for (const character of value) {
    // The card JSON goes in a string field of the CardKit request.
    const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(character).slice(1, -1))) - 2;
    if (size + bytes > maxJsonBytes) {
      pages.push(page);
      if (pages.length === maxPages) return pages;
      page = '';
      size = 0;
    }
    page += character;
    size += bytes;
  }
  if (page) pages.push(page);
  return pages;
}

function timeLabel(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function preview(value: string, maxJsonBytes: number): string {
  const first = chunks(value, maxJsonBytes, 1)[0] ?? '';
  return first === value ? first : first + '…';
}

function callTitle(row: OrcaTraceCall): string {
  const timing = row.durationMs === undefined ? '' : ` · ${timeLabel(row.durationMs)}`;
  return `${row.category === 'command' ? '命令' : '工具'} · ${preview(row.tool, 96)} · ${states[row.state]}${timing}`;
}

function callDetail(row: OrcaTraceCall): string {
  return [`名称 ${row.tool}`, row.command && `命令\n${row.command}`, row.input && `参数\n${row.input}`,
    row.exitCode !== undefined && `退出码 ${row.exitCode}`,
    row.output !== undefined ? `${row.state === 'failed' || row.state === 'interrupted' ? '错误或输出' : '输出'}\n${row.output}` :
      row.state === 'running' ? '等待输出' : '源记录暂无可显示输出', row.partial && '源记录或输出超出可读取范围。']
    .filter(Boolean).join('\n\n');
}

export function renderOrcaExecutionCard(frame: LiveCardFrame, answer: string | undefined, trace: OrcaCardTrace | undefined,
  token: string, view?: OrcaCardView, version = 0, signingKey = token): string | undefined {
  // A reserved callback may already have a persisted hash of its view.
  const livePreview = view === undefined && (frame === 'running' || frame === 'verifying');
  view ??= { page: 0 };
  const running = !terminalLiveFrame(frame);
  const phase = frame === 'answer' ? '已完成' : liveCardLabels[frame];
  const rows = trace?.rows ?? [];
  const commands = rows.filter(row => 'tool' in row && row.category === 'command').length;
  const other = rows.filter(row => 'tool' in row && row.category === 'tool').length;
  const maxPage = Math.max(0, Math.ceil(rows.length / perPage) - 1);
  const entry = view.entry;
  if (entry !== undefined) {
    const index = rows.findIndex(row => 'tool' in row && row.id === entry);
    if (index < 0) return;
    view = { ...view, page: Math.floor(index / perPage) };
  }
  if (view.page > maxPage) return;
  const elapsed = trace?.durationMs === undefined ? '' : ` · 耗时 ${timeLabel(trace.durationMs)}`;
  const counts = trace ? ` · ${trace.complete ? '' : '可见 '}${commands} 条命令 · ${other} 次工具` : '';
  const elements: object[] = [text(phase + elapsed + counts, 'run_phase')];
  const control = (label: string, view?: OrcaCardView) => button(token, label, view, version, signingKey);
  if (running) elements.push(control('停答'));
  if (livePreview) {
    const calls = rows.filter((row): row is OrcaTraceCall & { id: string } => 'tool' in row).reverse();
    for (const category of ['command', 'tool'] as const) {
      const latest = calls.find(row => row.category === category && row.state === 'running') ??
        calls.find(row => row.category === category);
      if (!latest) continue;
      const detail = category === 'command' ? latest.command ?? latest.input : latest.output ?? latest.input;
      elements.push(text(callTitle(latest) + (detail ? '\n' + preview(detail.trim(), 240) : ''), `latest_${category}`));
    }
  }
  const answerPages = frame === 'answer' && answer ? chunks(answer, 16_000) : [];
  const answerIndex = view.answer ?? 0;
  if (answerIndex > 0 && answerIndex >= answerPages.length) return;
  if (answerPages.length) elements.push(text(answerPages[answerIndex]!, 'final_answer'));
  if (answerPages.length > 1) {
    elements.push(text(`答案 ${answerIndex + 1}/${answerPages.length}`));
    if (answerIndex > 0) elements.push(control('上一页答案', { ...view, answer: answerIndex - 1 }));
    if (answerIndex + 1 < answerPages.length) elements.push(control('下一页答案', { ...view, answer: answerIndex + 1 }));
  }
  if (trace) {
    const summary: object[] = [];
    if (!trace.complete) summary.push(text(running ? '显示当前可确认的记录。' : '仅显示已取得并核实的记录。'));
    const first = view.page * perPage;
    for (const row of rows.slice(first, first + perPage)) {
      if (!('tool' in row)) {
        const timing = row.durationMs === undefined ? '' : ` · ${timeLabel(row.durationMs)}`;
        summary.push(text(row.state === 'running' ? '思考中' : `Thought${timing}`, `t_${row.id}`));
        continue;
      }
      const entry = row.id;
      const title = callTitle(row);
      const details = chunks(callDetail(row), 3_600);
      const selected = view.entry === entry;
      const chunk = selected ? view.chunk ?? 0 : 0;
      if (chunk >= details.length) return;
      const detailPreview = chunks(details[0]!, 240, 1)[0]!;
      const content = [text(selected ? details[chunk]! : detailPreview)];
      if (selected) {
        if (chunk > 0) content.push(control('上一段', { ...view, chunk: chunk - 1 }));
        if (chunk + 1 < details.length) content.push(control('下一段', { ...view, chunk: chunk + 1 }));
      } else if (details.length > 1 || details[0] !== detailPreview) {
        content.push(control('查看完整可见详情', { ...view, entry, chunk: 0 }));
      }
      summary.push(panel(`call_${entry}`, title, content, selected));
    }
    if (maxPage > 0) {
      summary.push(text(`执行记录 ${view.page + 1}/${maxPage + 1}`));
      if (view.page > 0) summary.push(control('上一页记录', { page: view.page - 1, answer: view.answer }));
      if (view.page < maxPage) summary.push(control('下一页记录', { page: view.page + 1, answer: view.answer }));
    }
    if (!summary.length) summary.push(text('本轮没有命令或工具记录。'));
    elements.push(panel('execution_trace', '执行记录', summary, view.page > 0 || view.entry !== undefined));
  }
  // At most ten rows, two nested panels and fewer than 200 tagged nodes.
  const content = JSON.stringify({ schema: '2.0', config: { update_multi: true },
    header: { title: plain(frame === 'answer' ? 'Orca 回复' : frame === 'completed' ? 'Orca 执行记录' : 'Orca') }, body: { elements } });
  const wire = JSON.stringify({ card: { type: 'card_json', data: content }, sequence: Number.MAX_SAFE_INTEGER,
    uuid: '00000000-0000-4000-8000-000000000000' });
  return Buffer.byteLength(wire) <= 30_000 ? content : undefined;
}
