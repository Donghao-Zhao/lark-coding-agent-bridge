import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import * as checkpoints from '../../src/agent/orca/checkpoint';
import { acquireOrcaHome } from '../../src/agent/orca/home-lock';
import type { OrcaAccepted, OrcaPrepared } from '../../src/agent/orca/checkpoint';

const [mode, name] = process.argv.slice(2);
const prepared: OrcaPrepared = JSON.parse(await fs.readFile('prepared.json', 'utf8'));
async function waitFile(path: string) {
  while (!await fs.access(path).then(() => true, () => false)) await delay(10);
}
if (mode === 'inspect') {
  if (name === 'pid-denied') {
    process.kill = () => { throw Object.assign(new Error('fixture denied PID probe'), { code: 'EPERM' }); };
  }
  if (name === 'barrier') {
    // Freeze this reader after its FIRST directory enumeration. Another process
    // can replace the lease or append an owner before inspection resumes.
    const original = fs.readdir.bind(fs);
    let observed = false;
    fs.readdir = (async (...args: Parameters<typeof fs.readdir>) => {
      const result = await original(...args);
      if (!observed) {
        observed = true;
        await fs.writeFile('inspector-sampled', '');
        await waitFile('inspector-continue');
      }
      return result;
    }) as typeof fs.readdir;
    syncBuiltinESMExports();
  }
  console.log(JSON.stringify(await checkpoints.inspectPreparedOrcaHome(prepared)));
} else {
  const accepted: OrcaAccepted = { ...prepared, orcaSessionId: prepared.session.slice('orca_session_id:'.length),
    requestId: '01234567-89ab-4123-8123-0123456789ab', delivery: 'admitted_queued' };
  const lease = await acquireOrcaHome(accepted.orcaSessionId, prepared.nonce, mode === 'recover' ? accepted : undefined);
  if (mode === 'seed-recovery') await lease.recordAcceptance(accepted);
  await fs.writeFile('held-' + name, String(process.pid));
  await waitFile('command-' + name);
  const action = await fs.readFile('command-' + name, 'utf8');
  if (action === 'crash') process.exit(44);
  if (action === 'relinquish') {
    await lease.preserve();
    await fs.writeFile('idle-' + name, '');
    await waitFile('exit-' + name);
  } else {
    await lease.release();
  }
}
