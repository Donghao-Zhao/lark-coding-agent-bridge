import { expect, it } from 'vitest';
import { orcaTraceTool } from '../../../src/agent/orca/trace-display';

const canary = 'EXAMPLE-LOCAL-109-CANARY';

it.each([
  `curl -ufixture:${canary} https://fixture.invalid`,
  `curl -Ufixture:${canary} https://fixture.invalid`,
  `curl --proxy-user fixture:${canary} https://fixture.invalid`,
  `curl --oauth2-bearer="${canary}" https://fixture.invalid`,
  `curl -sSu fixture:${canary} https://fixture.invalid`,
  `curl -fsSUfixture:${canary} https://fixture.invalid`,
  `curl -sS'u' fixture:${canary} https://fixture.invalid`,
  `curl -OJsu fixture:${canary} https://fixture.invalid`,
  `curl -OJsufixture:${canary} https://fixture.invalid`,
  `curl -OWsu fixture:${canary} https://fixture.invalid`,
  `curl -'?'su fixture:${canary} https://fixture.invalid`,
])('removes credential-capable shell text from command, parameters and output projections', command => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input: { command }, output: { head: canary } }, false);
  expect(trace.command).toBe('[REDACTED]');
  expect(trace.output).toBe('[REDACTED]');
  expect(JSON.stringify(trace)).not.toContain(canary);
});

it.each([
  { flags: ['-sSu', `fixture:${canary}`], visible: ['-sSu', '[REDACTED]'] },
  { flags: [`-skSUfixture:${canary}`], visible: ['-skSU[REDACTED]'] },
  { flags: [`-sSu=fixture:${canary}`], visible: ['-sSu=[REDACTED]'] },
  { flags: ['-sSH', `Authorization: Bearer ${canary}`], visible: ['-sSH', '[REDACTED]'] },
  { flags: ['-OJsu', `fixture:${canary}`], visible: ['[REDACTED]', '[REDACTED]'] },
  { flags: [`-OJsufixture:${canary}`], visible: ['[REDACTED]'] },
  { flags: [`-OWsUfixture:${canary}`], visible: ['[REDACTED]'] },
])('masks the credential position in grouped argv flags and withholds their output', ({ flags, visible }) => {
  const url = 'https://fixture.invalid';
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input: { argv: ['curl', ...flags, url] },
    output: { head: canary } }, false);
  expect(JSON.parse(trace.input!).argv).toEqual(['curl', ...visible, url]);
  expect(trace.output).toBe('[REDACTED]');
  expect(JSON.stringify(trace)).not.toContain(canary);
});

it.each(['-sS', '-OJ', '-sooutput.txt', '-OJooutput.txt', '-fXGET', '-OJXGET'])(
  'keeps ordinary options readable, including arguments with credential-flag letters', flags => {
    const url = 'https://fixture.invalid';
    const command = `curl ${flags} ${url}`;
    const shell = orcaTraceTool({ name: 'shell', state: 'completed', input: { command }, output: { head: 'public result' } }, false);
    const argv = orcaTraceTool({ name: 'shell', state: 'completed', input: { argv: ['curl', flags, url] },
      output: { head: 'public result' } }, false);
    expect(shell.command).toBe(command);
    expect(JSON.parse(argv.input!).argv).toEqual(['curl', flags, url]);
    expect(shell.output).toBe('public result');
    expect(argv.output).toBe('public result');
  });

it('keeps other argv values while masking both joined and separated credential options', () => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input: { argv: ['curl', '--oauth2-bearer', canary,
    '--proxy-user=fixture:' + canary, '-ufixture:' + canary, 'https://fixture.invalid'] } }, false);
  expect(JSON.parse(trace.input!).argv).toEqual(['curl', '--oauth2-bearer', '[REDACTED]',
    '--proxy-user=[REDACTED]', '-u[REDACTED]', 'https://fixture.invalid']);
});

it.each([
  ['-b', 'session='], ['-OJsb', 'session='], ['--cert', 'fixture.p12:'], ['--proxy-cert', 'fixture.p12:'],
  ['--pass', ''], ['--proxy-pass', ''], ['--key', ''], ['--proxy-key', ''],
])('redacts documented curl credentials and output in both value positions for %s', (flag, prefix) => {
  const value = prefix + canary;
  for (const params of [[flag, value], [flag + (flag.startsWith('--') ? '=' : '') + value]]) {
    const shell = { command: `curl ${params.join(' ')} https://fixture.invalid` };
    const argv = { argv: ['/usr/bin/curl', ...params, 'https://fixture.invalid'] };
    for (const input of [shell, argv]) {
      const trace = orcaTraceTool({ name: 'shell', state: 'completed', input, output: { head: canary } }, false);
      expect(trace.output).toBe('[REDACTED]');
      expect(JSON.stringify(trace)).not.toContain(canary);
    }
  }
});

it.each([
  ['curl', '--proxy-cert-type', 'P12', 'https://fixture.invalid'],
  ['git', 'checkout', '-b', 'public-branch'],
  ['/usr/bin/env', '/bin/echo', 'public sample'],
])('keeps public configuration arguments readable', (...argv) => {
  const command = argv.join(' ');
  const shell = orcaTraceTool({ name: 'shell', state: 'completed', input: { command }, output: { head: 'public result' } }, false);
  const structured = orcaTraceTool({ name: 'shell', state: 'completed', input: { argv }, output: { head: 'public result' } }, false);
  expect(shell.command).toBe(command);
  expect(shell.output).toBe('public result');
  expect(JSON.parse(structured.input!).argv).toEqual(argv);
  expect(structured.output).toBe('public result');
});

it.each([
  { command: 'printenv DEMO_API_KEY' },
  { command: '/usr/bin/printenv DEMO_API_KEY' },
  { cmd: '"/usr/bin/printenv" DEMO_API_KEY' },
  '/usr/bin/printenv DEMO_API_KEY',
  { argv: ['/usr/bin/printenv', 'DEMO_API_KEY'] },
  { argv: ['/bin/cat', '/fixture/.netrc'] },
  { args: ['/bin/cat', '/fixture/.netrc'] },
  { arguments: '["/usr/bin/printenv", "DEMO_API_KEY"]' },
  { command: '/bin/echo public sample', cmd: '/bin/cat /fixture/.netrc' },
  { argv: ['/usr/bin/env'] },
  { argv: ['/usr/bin/env', '/usr/bin/printenv', 'DEMO_API_KEY'] },
  { command: '/usr/bin/printenv' },
  { args: ['/usr/bin/printenv', '--null'] },
  { cmd: '/usr/bin/printf "%s" "$(/usr/bin/printenv DEMO_API_KEY)"' },
])('withholds outputs of known credential sources across execution representations', input => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input, output: { head: canary } }, false);
  expect(trace.output).toBe('[REDACTED]');
  expect(JSON.stringify(trace)).not.toContain(canary);
});

it.each(['plain', 'json', 'unicode-escaped JSON'] as const)('masks a known structured credential echoed in %s output', format => {
  const value = 'EXAMPLE-LOCAL-109-KEY"\\edge';
  const published = 'public before ' + value + ' public after';
  const wire = format === 'plain' ? published : JSON.stringify({ content: published, other: 'public detail' });
  const raw = format === 'unicode-escaped JSON' ? wire.replace('EXAMPLE', '\\u0045XAMPLE') : wire;
  const trace = orcaTraceTool({ name: 'mcp__fixture__read', state: 'completed', input: { params: { api_key: value } },
    output: { head: raw } }, false);
  expect(trace.input).not.toContain('EXAMPLE-LOCAL-109-KEY');
  expect(trace.output).not.toContain('EXAMPLE-LOCAL-109-KEY');
  const visible = 'public before [REDACTED] public after';
  if (format === 'plain') expect(trace.output).toBe(visible);
  else expect(JSON.parse(trace.output!)).toEqual({ content: visible, other: 'public detail' });
});

it('retains a public fetch_doc body and only masks the known identifier when it is echoed', () => {
  const content = 'Public synthetic document about /usr/bin/printenv and .netrc examples. ' + canary;
  const trace = orcaTraceTool({ name: 'feishu-cn/fetch_doc', mcpIdentity: { tool: 'fetch_doc' }, state: 'completed',
    input: { arguments: { doc_id: canary, query: 'examples about .netrc' } }, output: { head: JSON.stringify({ content }) } }, false);
  expect(trace.category).toBe('tool');
  expect(JSON.parse(trace.output!)).toEqual({ content: content.replace(canary, '[REDACTED]') });
});

it('continues displaying public output when program names or options are plain data', () => {
  const cases = [
    { name: 'shell', input: { command: 'printenv PUBLIC_COLOR' } },
    { name: 'shell', input: { argv: ['/usr/bin/printenv', 'PUBLIC_COLOR'] } },
    { name: 'shell', input: { command: '/usr/bin/printf %s /usr/bin/printenv' } },
    { name: 'shell', input: { argv: ['/bin/echo', '/usr/bin/printenv'] } },
    { name: 'feishu-cn/fetch_doc', input: { arguments: 'A document about curl --proxy-user and .netrc.' } },
  ];
  for (const call of cases) {
    const trace = orcaTraceTool({ ...call, state: 'completed', output: { head: 'public result' } }, false);
    expect(trace.output).toBe('public result');
  }
});

it.each(['api_key=LABELLED-SECRET public result', '{"api_key":"LABELLED-SECRET", "content":"public result"}'])(
  'keeps other credential labels effective when they contain a known value', head => {
    const trace = orcaTraceTool({ name: 'mcp__fixture__read', state: 'completed', input: { password: 'key' }, output: { head } }, false);
    expect(trace.output).not.toContain('LABELLED-SECRET');
    expect(trace.output).toContain('public result');
  });

it('withholds a bounded argument head and the output it could have exposed', () => {
  const trace = orcaTraceTool({ name: 'shell', state: 'running', input: {
    head: '{"headers":["' + canary, byteLength: 20_000, digest: 'a'.repeat(64), truncated: true,
  }, output: { head: 'result ' + canary, byteLength: 25, digest: 'b'.repeat(64), truncated: false } }, false);
  expect(trace).toEqual({ category: 'command', output: '[REDACTED]', partial: true });
});

it('withholds an incomplete structured output head before it loses field context', () => {
  const input = { command: 'printf example' };
  const output = { head: '{"headers":["' + canary, byteLength: 48_000, digest: 'b'.repeat(64), truncated: true };
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input, output }, true);
  expect(trace).toMatchObject({ command: input.command, output: '[REDACTED]', partial: true });
  expect(JSON.stringify(trace)).not.toContain(canary);
  const log = orcaTraceTool({ name: 'shell', state: 'running', input, output: { ...output, head: '[INFO] job started' } }, false);
  expect(log.output).toBe('[INFO] job started');
});

it.each([
  ['cwd', '/SYNTHETIC/PRIVATE/PACKAGE/PATH'],
  ['working_directory', '/SYNTHETIC/PRIVATE/WORK DIRECTORY'],
  ['workingDirectory', 'C:\\SYNTHETIC\\PRIVATE\\WORKDIR'],
])('masks an absolute %s and its echoes while retaining unrelated details', (field, directory) => {
  const input = JSON.stringify({ command: 'printf ' + directory, options: { [field]: directory, description: 'public ' + directory },
    path: '/fixture/public.txt' });
  const output = JSON.stringify({ result: 'printed ' + directory, path: '/fixture/public.txt' });
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input, output: { head: output } }, false);
  expect(trace.command).toBe('printf [REDACTED]');
  expect(JSON.parse(trace.input!)).toEqual({ command: 'printf [REDACTED]',
    options: { [field]: '[REDACTED]', description: 'public [REDACTED]' }, path: '/fixture/public.txt' });
  expect(JSON.parse(trace.output!)).toEqual({ result: 'printed [REDACTED]', path: '/fixture/public.txt' });
});

it('keeps relative working directories, null metadata and generic path arguments', () => {
  const input = { command: 'printf public', cwd: 'packages/example', workingDirectory: null, path: '/fixture/public.txt' };
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input, output: { head: 'public result' } }, false);
  expect(JSON.parse(trace.input!)).toEqual(input);
  expect(trace.output).toBe('public result');
});

it('masks a credential echoed into command text, other arguments and output', () => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed',
    input: { command: 'printf ' + canary, environment: { DEMO: canary }, description: 'fixture ' + canary },
    output: { head: 'printed ' + canary } }, false);
  expect(trace.command).toBe('printf [REDACTED]');
  expect(JSON.parse(trace.input!)).toEqual({
    command: 'printf [REDACTED]', environment: '[REDACTED]', description: 'fixture [REDACTED]',
  });
  expect(trace.output).toBe('printed [REDACTED]');
  expect(JSON.stringify(trace)).not.toContain(canary);
});
