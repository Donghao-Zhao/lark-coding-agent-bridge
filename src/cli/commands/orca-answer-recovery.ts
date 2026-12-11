import { join } from 'node:path';
import { resolveAppPaths } from '../../config/app-paths';
import { loadRootConfig, runtimeProfileConfig } from '../../config/profile-store';
import { orcaLedgerRootDir } from '../../bot/orca-ledger';
import { createOrcaAnswerRecoveryRequest, discardCompletedOrcaAnswerRecoveryRequest, waitForOrcaAnswerRecoveryRequest,
  type OrcaAnswerRecoveryResult } from '../../bot/orca-recovery-control';
import { readAndPrune, isAlive } from '../../runtime/registry';

export interface OrcaAnswerRecoveryOptions {
  profile: string;
  appId: string;
  sourceMessageId: string;
  rootDir?: string;
  timeoutMs?: number;
}

/** Submit one explicit request to the already-running bridge dispatcher. */
export async function runOrcaAnswerRecovery(options: OrcaAnswerRecoveryOptions): Promise<OrcaAnswerRecoveryResult> {
  const { profile, appId, sourceMessageId } = options;
  if (!profile.trim() || !appId.trim() || !sourceMessageId.trim() || sourceMessageId.includes('\0')) {
    throw new Error('profile, app ID and source message ID are required');
  }
  const timeoutMs = options.timeoutMs ?? 180_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
    throw new Error('timeout must be an integer from 1 to 600000 milliseconds');
  }
  const paths = resolveAppPaths({ profile, rootDir: options.rootDir });
  const root = await loadRootConfig(paths.configFile);
  if (!root || !root.profiles[profile]) throw new Error('target profile is not configured');
  const config = runtimeProfileConfig(root, profile);
  if (config.agentKind !== 'orca' || config.accounts.app.id !== appId || !config.orca?.session) {
    throw new Error('profile, app ID and Orca Home do not match');
  }
  const ownerBinding = (config.orca as typeof config.orca & { ownerBinding?: { phase?: string; profileId?: string } }).ownerBinding;
  if (ownerBinding && (ownerBinding.phase !== 'bound' || !ownerBinding.profileId)) {
    throw new Error('Orca owner binding is not complete');
  }
  const active = readAndPrune(paths.userRegistryFile).some(entry => entry.profileName === profile &&
    entry.appId === appId && isAlive(entry.pid));
  if (!active) throw new Error('matching bridge service is not running; no recovery request was queued');

  const ledgerRoot = orcaLedgerRootDir(paths.rootDir, appId, ownerBinding?.profileId);
  const { requestId, file } = await createOrcaAnswerRecoveryRequest(join(ledgerRoot, 'orca-ledger', 'messages.json'), appId, sourceMessageId);
  const result = await waitForOrcaAnswerRecoveryRequest(file, timeoutMs);
  await discardCompletedOrcaAnswerRecoveryRequest(file, requestId);
  console.log(JSON.stringify({ requestId: result.requestId, outcome: result.outcome, sourceMessageId }));
  return result.outcome;
}
