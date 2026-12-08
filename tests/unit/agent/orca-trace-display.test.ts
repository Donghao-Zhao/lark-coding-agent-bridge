import { expect, it } from 'vitest';
import { orcaTraceTool } from '../../../src/agent/orca/trace-display';

const canary = 'EXAMPLE-LOCAL-109-CANARY';

it.each([
  `curl -ufixture:${canary} https://fixture.invalid`,
  `curl -Ufixture:${canary} https://fixture.invalid`,
  `curl --proxy-user fixture:${canary} https://fixture.invalid`,
  `curl --oauth2-bearer="${canary}" https://fixture.invalid`,
])('removes credential-capable shell text from command, parameters and output projections', command => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input: { command }, output: { head: canary } }, false);
  expect(trace.command).toBe('[REDACTED]');
  expect(trace.output).toBe('[REDACTED]');
  expect(JSON.stringify(trace)).not.toContain(canary);
});

it('keeps other argv values while masking both joined and separated credential options', () => {
  const trace = orcaTraceTool({ name: 'shell', state: 'completed', input: { argv: ['curl', '--oauth2-bearer', canary,
    '--proxy-user=fixture:' + canary, '-ufixture:' + canary, 'https://fixture.invalid'] } }, false);
  expect(JSON.parse(trace.input!).argv).toEqual(['curl', '--oauth2-bearer', '[REDACTED]',
    '--proxy-user=[REDACTED]', '-u[REDACTED]', 'https://fixture.invalid']);
});
