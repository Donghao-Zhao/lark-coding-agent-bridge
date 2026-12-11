import { Command } from 'commander';
import pkg from '../../package.json';
import { askOrcaText } from '../agent/orca/ask';
import { sendOrcaText } from '../agent/orca/send';
import { runOrcaAnswerRecovery } from './commands/orca-answer-recovery';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../agent/preflight';
import { runMigrate } from './commands/migrate';
import { runPairOwner, runPairOwnerCancel, runPairOwnerConfirm, runPairOwnerStatus } from './commands/orca-owner-pairing';
import { runKillCli, runPs } from './commands/ps';
import {
  runSecretsGet,
  runSecretsList,
  runSecretsRemove,
  runSecretsSet,
} from './commands/secrets';
import {
  runProfileCreate,
  runProfileExport,
  runProfileList,
  runProfileMentionGroups,
  runProfileRemove,
  runProfileUse,
} from './commands/profile';
import {
  runServiceRestart,
  runServiceStart,
  runServiceStatus,
  runServiceStop,
  runServiceUnregister,
} from './commands/service';
import { runStart } from './commands/start';
import { runUi } from './commands/ui';

const program = new Command();

program
  .name('lark-channel-bridge')
  .description('Bridge Feishu/Lark messenger with local CLI coding agents')
  .version(pkg.version, '-v, --version');

// === process-level commands (work directly on bridge processes) ===

program
  .command('orca-send')
  .description('Send text to a local Orca chat and print its acceptance receipt')
  .requiredOption('--session <address>', 'explicit orca_session_id:<id> of a non-group chat')
  .requiredOption('--text <text>', 'message text')
  .allowExcessArguments(false)
  .action(async (opts: { session: string; text: string }) => {
    console.log(JSON.stringify(await sendOrcaText(opts.session, opts.text)));
  });

program
  .command('orca-ask')
  .description('Ask a dedicated local Orca Home chat and print its verified answer')
  .requiredOption('--session <address>', 'explicit orca_session_id:<id> of the dedicated Home chat')
  .requiredOption('--text <text>', 'question text')
  .option('--timeout-ms <milliseconds>', 'total time budget (default 120000)')
  .allowExcessArguments(false)
  .addHelpText('after', [
    '',
    'Use a dedicated Home with a completed turn. The owner must keep other writers out.',
    'Success prints JSON with answer, requestId and orcaSessionId. An incomplete or ambiguous read exits 1.',
    'A deadline stops local waiting. Check the original request ID with agent wait before another send.',
    'An unresolved ask keeps ~/.lark-channel/registry/locks/orca-ask/<bare-session-id>.lock.',
    'Check the prior bridge process and request before clearing an unresolved lock.',
  ].join('\n'))
  .action(async (opts: { session: string; text: string; timeoutMs?: string }) => {
    console.log(JSON.stringify(await askOrcaText(opts.session, opts.text,
      opts.timeoutMs === undefined ? undefined : Number(opts.timeoutMs))));
  });

program
  .command('orca-recover-answer')
  .description('Ask the running bridge service to recover one exact Orca source message')
  .requiredOption('--profile <name>', 'running Orca profile name')
  .requiredOption('--app-id <id>', 'exact Feishu/Lark app ID for the ledger row')
  .requiredOption('--source-message-id <id>', 'exact original Feishu/Lark message ID')
  .option('--root-dir <path>', 'LARK_CHANNEL_HOME root used by the running service')
  .option('--timeout-ms <milliseconds>', 'wait for the live service result (default 180000)')
  .allowExcessArguments(false)
  .addHelpText('after', [
    '',
    'This command only queues a single exact recovery request to a running matching profile.',
    'The service resumes the accepted Orca request; it never submits a new request.',
    'If the result is deferred, inspect the exact ledger row and Home lease before retrying.',
  ].join('\n'))
  .action(async (opts: { profile: string; appId: string; sourceMessageId: string; rootDir?: string; timeoutMs?: string }) => {
    await runOrcaAnswerRecovery({ profile: opts.profile, appId: opts.appId, sourceMessageId: opts.sourceMessageId,
      ...(opts.rootDir === undefined ? {} : { rootDir: opts.rootDir }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: Number(opts.timeoutMs) }) });
  });

program
  .command('run')
  .description('Run the bridge in the foreground (was `start` in older versions)')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'profile name to run')
  .option('--web-ui', 'run the machine-wide supervisor + local web console (hosts all profiles); default is a single-profile headless run')
  .option('--agent <kind>', 'agent kind for a new profile (claude, codex or orca)')
  .option('--orca-session <address>', 'fixed local Orca chat address for a new Orca profile')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    config?: string;
    profile?: string;
    webUi?: boolean;
    agent?: string;
    orcaSession?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runStart(opts);
  });

program
  .command('migrate')
  .description('Migrate legacy bridge config/state into the current profile layout')
  .option('-c, --config <path>', 'path to config file')
  .option('--profile <name>', 'target profile name for legacy v1 config migration')
  .option('--agent <kind>', 'agent kind for legacy v1 profile migration (claude, codex or orca)')
  .option('--orca-session <address>', 'fixed local Orca chat address for a new Orca profile')
  .action(async (opts: { config?: string; profile?: string; agent?: string; orcaSession?: string }) => {
    await runMigrate(opts);
  });

const profile = program
  .command('profile')
  .description('Manage local bridge profiles');

profile
  .command('list')
  .description('List configured profiles')
  .action(async () => {
    await runProfileList();
  });

profile
  .command('create <name>')
  .description('Create a profile from QR registration or existing app credentials')
  .option('--agent <kind>', 'agent kind (claude, codex or orca)')
  .option('--orca-session <address>', 'fixed local Orca chat address for a new Orca profile')
  .option('--dm-only', 'admit only DMs from --allow-user entries, denying everyone if empty (Orca only)')
  .option('--pair-owner', 'create a DM-only Orca profile for local, single-owner pairing')
  .option('--allow-user <open-id>', 'add a DM sender (Orca only, repeatable). Use --dm-only or --mention-group for strict DM access',
    (id: string, users: string[] = []) => [...users, id])
  .option('--mention-group <chat-id>', 'allow direct mentions by members of this chat; DMs use only --allow-user (Orca only, repeatable)',
    (id: string, groups: string[] = []) => [...groups, id])
  .option('--workspace <path>', 'initial working directory for this profile')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .action(runProfileCreate);

for (const [name, description, action] of [
  ['pair-owner', 'Show a short-lived owner pairing code in a local terminal', runPairOwner],
  ['pair-owner-status', 'Show this profile’s local owner pairing state', runPairOwnerStatus],
  ['pair-owner-confirm', 'Review and approve the first verified DM claim', runPairOwnerConfirm],
  ['pair-owner-cancel', 'Cancel the current unapproved pairing attempt', runPairOwnerCancel],
] as const) {
  profile.command(`${name} <name>`)
    .description(description)
    .requiredOption('--app-id <id>', 'App ID of the selected profile')
    .requiredOption('--orca-session <address>', 'dedicated Orca Home of the selected profile')
    .action(action);
}

profile
  .command('mention-groups <name> [chat-ids...]')
  .description('Replace the personal Orca profile’s direct-mention groups, keeping its explicit DM allowlist')
  .option('--clear', 'revoke all group access and keep strict DM access')
  .action(runProfileMentionGroups);

profile
  .command('use <name>')
  .description('Set the active profile')
  .action(async (name: string) => {
    await runProfileUse(name);
  });

profile
  .command('remove <name>')
  .description('Archive a profile and its local state')
  .option('--purge', 'permanently delete profile state instead of archiving')
  .option('--yes', 'confirm destructive profile deletion')
  .action(async (name: string, opts: { purge?: boolean; yes?: boolean }) => {
    await runProfileRemove(name, { purge: opts.purge, yes: opts.yes });
  });

profile
  .command('export <name>')
  .description('Export one profile as JSON')
  .option('--output <path>', 'write export JSON to a file instead of stdout')
  .option('--force', 'overwrite an existing output file')
  .option('--include-secrets', 'include secret provider configuration and app secret values')
  .option('--yes', 'confirm exporting secrets')
  .action(async (name: string, opts: {
    output?: string;
    force?: boolean;
    includeSecrets?: boolean;
    yes?: boolean;
  }) => {
    await runProfileExport(name, {
      output: opts.output,
      force: opts.force,
      includeSecrets: opts.includeSecrets,
      yes: opts.yes,
    });
  });

program
  .command('ui')
  .description('Open the local web console (config, profiles, online bots) in your browser')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--print', 'print the URL instead of opening a browser')
  .action(async (opts: { profile?: string; print?: boolean }) => {
    await runUi(opts);
  });

program
  .command('ps')
  .description('List running bridge processes on this machine')
  .action(() => {
    runPs();
  });

program
  .command('kill <target>')
  .description('Kill a running bridge process by short id or list index (SIGTERM, then SIGKILL after 2s). Was `stop <target>` in older versions.')
  .action(async (target: string) => {
    await runKillCli(target);
  });

// === service-level commands (OS-managed daemon: launchd/systemd/schtasks) ===

program
  .command('start')
  .description('Install (if needed) and start the bridge as an OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'run the supervisor + web console as the background service (hosts all profiles) instead of a single profile')
  .option('--agent <kind>', 'agent kind for first-run profile bootstrap (claude, codex or orca)')
  .option('--orca-session <address>', 'fixed local Orca chat address for a new Orca profile')
  .option('--workspace <path>', 'initial working directory for first-run profile bootstrap')
  .option('--app-id <id>', 'use an existing Lark/Feishu app instead of QR app creation')
  .option('--app-secret <secret>', 'App Secret for --app-id; prefer interactive input on shared machines')
  .option('--tenant <tenant>', 'tenant for --app-id (feishu or lark; default feishu)')
  .option('--skip-check-lark-cli', 'skip lark-cli pre-flight check (auto-install + bind)')
  .action(async (opts: {
    profile?: string;
    webUi?: boolean;
    agent?: string;
    orcaSession?: string;
    workspace?: string;
    appId?: string;
    appSecret?: string;
    tenant?: string;
    skipCheckLarkCli?: boolean;
  }) => {
    await runServiceStart(opts);
  });

program
  .command('stop')
  .description('Stop the OS-managed daemon and disable autostart (service definition stays)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service (auto-detected when no per-profile service exists)')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStop({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('restart')
  .description('Restart the OS-managed daemon')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceRestart({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('status')
  .description('Show OS service status (pid, last exit, log paths)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceStatus({ profile: opts.profile, webUi: opts.webUi });
  });

program
  .command('unregister')
  .description('Remove the OS service registration (bootout + delete plist)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .option('--web-ui', 'target the supervisor service instead of a per-profile one')
  .action(async (opts: { profile?: string; webUi?: boolean }) => {
    await runServiceUnregister({ profile: opts.profile, webUi: opts.webUi });
  });

const secrets = program
  .command('secrets')
  .description('Manage the bridge\'s encrypted secret keystore (~/.lark-channel/secrets.enc)');

secrets
  .command('get')
  .description('Exec-provider protocol: read JSON request from stdin, write JSON response to stdout. Used by lark-cli config bind --source lark-channel.')
  .action(async () => {
    await runSecretsGet();
  });

secrets
  .command('set')
  .description('Encrypt and store an App Secret. Prompts for the secret without echoing.')
  .requiredOption('--app-id <id>', 'App ID (e.g. cli_xxxxxxxxxxxx)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsSet(opts.appId, { profile: opts.profile });
  });

secrets
  .command('list')
  .description('List the IDs of secrets in the encrypted keystore (no secrets shown)')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { profile?: string }) => {
    await runSecretsList({ profile: opts.profile });
  });

secrets
  .command('remove')
  .description('Delete an entry from the encrypted keystore')
  .requiredOption('--app-id <id>', 'App ID to remove')
  .option('--profile <name>', 'profile name (defaults to active profile)')
  .action(async (opts: { appId: string; profile?: string }) => {
    await runSecretsRemove(opts.appId, { profile: opts.profile });
  });

const orcaCommand = process.argv[2];
if (orcaCommand === 'orca-send' || orcaCommand === 'orca-ask') {
  // Let --text consume even a root option like --version. Parser errors can contain raw argv.
  program.enablePositionalOptions().configureOutput({
    outputError: (_message, write) => write(`Invalid ${orcaCommand} arguments. See ${orcaCommand} --help.\n`),
  });
}
if (orcaCommand === 'profile' && /^pair-owner(?:-(status|confirm|cancel))?$/u.test(process.argv[3] ?? '')) {
  program.configureOutput({
    outputError: (_message, write) => write('Invalid owner pairing arguments. Use --help for command options.\n'),
  });
}
program.parseAsync(process.argv).catch((err: unknown) => {
  const diagnostic = getAgentPreflightDiagnostic(err);
  if (diagnostic) {
    console.error(formatAgentPreflightDiagnostic(diagnostic));
    process.exit(1);
  }
  if (err instanceof Error) {
    if (err.name === 'UserCancelledError') {
      console.log(err.message);
      process.exit(0);
    }
    console.error(`Error: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
