import { resolveAppPaths } from '../../src/config/app-paths';
import { RuntimeLockConflictError } from '../../src/runtime/locks';
import { Supervisor } from '../../src/runtime/supervisor';
import { deliver } from './supervisor-sdk';

// Only the SDK transport is replaced in the test bundle. Keep both production
// agent factories, their subprocess protocols, and the channel dispatch paths.
const supervisor = new Supervisor({ configPath: resolveAppPaths().configFile, runPreflight: false });
globalThis.fetch = async () => { throw Error('network access in offline supervisor fixture'); };
process.on('message', async ({ op, target, marker }: { op: string; target: string; marker: string }) => {
  try {
    if (op === 'start') await supervisor.startProfile(target);
    else if (op === 'message') await deliver(target, marker);
    else if (op === 'shutdown') await supervisor.shutdown();
    else throw Error('unexpected test command');
    process.send!({ online: supervisor.list() });
    if (op === 'shutdown') process.disconnect();
  } catch (error) {
    process.send!(error instanceof RuntimeLockConflictError
      ? { kind: error.kind, holder: error.meta }
      : { error: error instanceof Error ? error.stack : String(error) });
  }
});
process.on('disconnect', () => void supervisor.shutdown());
