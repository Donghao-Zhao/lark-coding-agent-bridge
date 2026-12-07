import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { claimNextOrcaAnswerRecoveryRequest, createOrcaAnswerRecoveryRequest, finishOrcaAnswerRecoveryRequest,
  waitForOrcaAnswerRecoveryRequest } from '../../../src/bot/orca-recovery-control';

let root: string;
const ledgerFile = () => join(root, 'orca-ledger', 'messages.json');
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'orca-recovery-control-')); });
afterEach(async () => rm(root, { recursive: true, force: true }));

it('claims one exact operator request once and returns its final outcome', async () => {
  const created = await createOrcaAnswerRecoveryRequest(ledgerFile(), 'cli_synthetic', 'om_source_A');
  const claims = await Promise.all([
    claimNextOrcaAnswerRecoveryRequest(ledgerFile()),
    claimNextOrcaAnswerRecoveryRequest(ledgerFile()),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const claimed = claims.find(Boolean)!;
  expect(claimed.request).toMatchObject({ requestId: created.requestId, appId: 'cli_synthetic',
    sourceMessageId: 'om_source_A', state: 'claimed' });
  expect(await claimNextOrcaAnswerRecoveryRequest(ledgerFile())).toBeUndefined();
  await finishOrcaAnswerRecoveryRequest(claimed.file, created.requestId, 'recovered');
  expect(await waitForOrcaAnswerRecoveryRequest(created.file, 100)).toEqual({ requestId: created.requestId,
    outcome: 'recovered' });
  expect(JSON.parse(await readFile(created.file, 'utf8'))).toMatchObject({ state: 'completed', outcome: 'recovered' });
});

it('expires one pending request without leaving work for a later service start', async () => {
  const created = await createOrcaAnswerRecoveryRequest(ledgerFile(), 'cli_synthetic', 'om_source_B');
  expect(await waitForOrcaAnswerRecoveryRequest(created.file, 5)).toEqual({ requestId: created.requestId, outcome: 'deferred' });
  expect(await claimNextOrcaAnswerRecoveryRequest(ledgerFile())).toBeUndefined();
  expect(JSON.parse(await readFile(created.file, 'utf8'))).toMatchObject({ state: 'completed', outcome: 'deferred' });
});

it('persists a confirmed no-body terminal recovery outcome', async () => {
  const created = await createOrcaAnswerRecoveryRequest(ledgerFile(), 'cli_synthetic', 'om_terminal');
  const claimed = await claimNextOrcaAnswerRecoveryRequest(ledgerFile());
  expect(claimed?.request.requestId).toBe(created.requestId);
  await finishOrcaAnswerRecoveryRequest(claimed!.file, created.requestId, 'terminal');
  expect(await waitForOrcaAnswerRecoveryRequest(created.file, 100)).toEqual({ requestId: created.requestId,
    outcome: 'terminal' });
});
