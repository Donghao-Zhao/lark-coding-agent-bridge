import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { orcaTraceTool } from '../../../src/agent/orca/trace-display';
import { orcaCardViewProof, readOrcaCardAction, renderOrcaExecutionCard, validOrcaCardTrace,
  type OrcaCardTrace, type OrcaCardView } from '../../../src/bot/orca-execution-card';

type Element = { element_id?: string; text?: { content: string }; expanded?: boolean; elements?: Element[];
  behaviors?: Array<{ value: unknown }> };
const payload = (head: string) => ({ head, byteLength: Buffer.byteLength(head),
  digest: createHash('sha256').update(head).digest('hex'), truncated: false });
const id = (index: number) => index.toString(16).padStart(15, '0');
const token = 'a'.repeat(32);
const signingKey = 'synthetic-execution-card-signing-key';
const sequence = 4;

function render(trace: OrcaCardTrace, view?: OrcaCardView) {
  const content = renderOrcaExecutionCard('running', undefined, trace, token, view, sequence, signingKey);
  expect(content).toBeDefined();
  return JSON.parse(content!).body.elements as Element[];
}

function follow(elements: Element[], label: string): OrcaCardView {
  const button = flatten(elements).find(element => element.text?.content === label);
  const action = readOrcaCardAction(button?.behaviors?.[0]?.value);
  if (!action || 'stop' in action) throw new Error('Expected a signed execution view');
  expect(action).toMatchObject({ token, version: sequence, proof: orcaCardViewProof(signingKey, action.view, sequence) });
  return action.view;
}

function flatten(elements: Element[]): Element[] {
  return elements.flatMap(element => [element, ...flatten(element.elements ?? [])]);
}

it('renders projected command and tool details outside the collapsed record on the live first screen', () => {
  // Same tool-call fields as the 1.4.298 commandItem and mcpToolCallItem.
  // The prior whitelisted sample observed a running shell and a fetch_doc call.
  const cwd = '/SYNTHETIC/PRIVATE/PACKAGE/PATH';
  const command = 'printf public-command ' + '中😀'.repeat(1_500);
  const output = 'public output segment\n'.repeat(450) + 'public tail ' + cwd;
  const source = [
    { name: 'shell', state: 'running' as const, input: { command, cwd }, output: payload(output) },
    { name: 'feishu/fetch-doc', state: 'completed' as const, mcpIdentity: { server: 'feishu', tool: 'fetch-doc' },
      input: { doc_id: 'SYNTHETIC-HIDDEN-DOC-124', limit: 200 }, output: payload('public tool result SYNTHETIC-HIDDEN-DOC-124') },
  ];
  const [shell, doc] = source.map((body, index) => ({ id: id(index + 10), tool: body.name, state: body.state,
    ...orcaTraceTool(body, false) }));
  const trace: OrcaCardTrace = { complete: false, durationMs: 2900,
    rows: [...Array.from({ length: 10 }, (_, index) => ({ id: id(index), state: 'completed' as const, durationMs: 50 })), shell!, doc!] };
  expect(validOrcaCardTrace(trace)).toBe(true);
  const first = render(trace);
  expect(first.find(element => element.element_id === 'run_phase')?.text?.content).toContain('耗时 2.9s');
  expect(first.find(element => element.element_id === 'latest_command')?.text?.content)
    .toMatch(/^命令 · shell · 运行中\nprintf public-command .+…$/u);
  expect(first.find(element => element.element_id === 'latest_tool')?.text?.content)
    .toBe('工具 · feishu/fetch-doc · 已完成\npublic tool result [REDACTED]');
  expect(first.find(element => element.element_id === 'execution_trace')?.expanded).toBe(false);
  expect(JSON.stringify(first)).not.toContain('SYNTHETIC-HIDDEN-DOC-124');
  expect(JSON.stringify(first)).not.toContain(cwd);
  const callbackHome = render(trace, { page: 0 });
  expect(JSON.stringify(callbackHome)).not.toContain(cwd);
  expect(callbackHome.some(element => element.element_id === 'latest_command' || element.element_id === 'latest_tool')).toBe(false);

  const page = render(trace, follow(first, '下一页记录'));
  expect(JSON.stringify(page)).not.toContain(cwd);
  expect(flatten(page).find(element => element.element_id === `call_${id(10)}`)).toBeDefined();
  const view = follow(page, '查看完整可见详情');
  let detail = render(trace, view);
  let segments = 1;
  expect(JSON.stringify(detail)).not.toContain(cwd);
  while (flatten(detail).some(element => element.text?.content === '下一段')) {
    detail = render(trace, follow(detail, '下一段'));
    expect(JSON.stringify(detail)).not.toContain(cwd);
    segments++;
  }
  expect(segments).toBeGreaterThan(2);
  expect(JSON.stringify(detail)).toContain('public tail');
  expect(JSON.stringify(detail)).not.toContain('SYNTHETIC-HIDDEN-DOC-124');
  expect(follow(detail, '上一页记录')).toMatchObject({ page: 0 });
});

it('renders old metadata-only trace rows with their existing view and schema', () => {
  const stored = JSON.parse(JSON.stringify({ complete: true, rows: [
    { id: id(0), state: 'completed', durationMs: 2200 }, { id: id(1), state: 'completed' },
  ] }));
  expect(validOrcaCardTrace(stored)).toBe(true);
  expect(validOrcaCardTrace({ ...stored, rows: [{ ...stored.rows[0], summary: 'synthetic private data' }] })).toBe(false);
  const all = flatten(render(stored));
  expect(all.find(element => element.element_id === `t_${id(0)}`)?.text?.content).toBe('Thought · 2.2s');
  expect(all.find(element => element.element_id === `t_${id(1)}`)?.text?.content).toBe('Thought');
  expect(all.some(element => element.element_id === 'latest_command' || element.element_id === 'latest_tool')).toBe(false);
});

it('keeps a safe preview for a credential-capable running command', () => {
  const marker = 'SYNTHETIC-SECRET-124';
  const body = { name: 'shell', state: 'running' as const, input: { command: `curl -u fixture:${marker} https://fixture.invalid` },
    output: payload(marker) };
  const rows = [{ id: id(0), tool: body.name, state: body.state, ...orcaTraceTool(body, false) }];
  const card = render({ complete: false, rows });
  expect(card.find(element => element.element_id === 'latest_command')?.text?.content)
    .toBe('命令 · shell · 运行中\n[REDACTED]');
  expect(JSON.stringify(card)).not.toContain(marker);
});
