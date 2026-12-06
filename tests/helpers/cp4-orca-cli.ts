import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// With ORCA_CLI_COMMAND=process.execPath, Node opens "agent" in the bridge cwd.
// Put the consumed subcommand back in argv for the real-process CLI fixture.
export function writeCp4OrcaAgent(cwd: string) {
  const fixture = fileURLToPath(new URL('../fixtures/cp4-acceptance-orca.cjs', import.meta.url));
  return writeFile(join(cwd, 'agent'), `process.argv.splice(2, 0, 'agent');\nrequire(${JSON.stringify(fixture)});\n`);
}
