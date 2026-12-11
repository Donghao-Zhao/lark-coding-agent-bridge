import { createInterface } from 'node:readline/promises';
import { validateOrcaSession } from '../../agent/orca/send';
import { resolveAppPaths } from '../../config/app-paths';
import {
  beginOrcaOwnerPairing, cancelOrcaOwnerPairing, confirmOrcaOwnerPairing, orcaOwnerPairCommand,
  orcaOwnerStatus, type OrcaOwnerSelection,
} from '../../config/orca-owner-binding';

export interface OwnerPairOptions {
  appId: string;
  orcaSession: string;
}

function selected(name: string, opts: OwnerPairOptions): OrcaOwnerSelection {
  const paths = resolveAppPaths({ profile: name });
  validateOrcaSession(opts.orcaSession);
  if (!/^cli_[A-Za-z0-9_-]+$/u.test(opts.appId)) throw new Error('Supply the selected Feishu/Lark App ID.');
  return { configPath: paths.configFile, profile: paths.profile, appId: opts.appId, session: opts.orcaSession };
}

function localTty(): void {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('Open an interactive local terminal for owner pairing.');
}

function targetLine({ profile, appId, session }: OrcaOwnerSelection): string {
  return `App ${appId} · profile ${profile} · Home ${session}`;
}

export async function runPairOwner(name: string, opts: OwnerPairOptions): Promise<void> {
  localTty();
  const selection = selected(name, opts);
  const { code, expiresAt } = await beginOrcaOwnerPairing(selection);
  process.stderr.write(`${targetLine(selection)}\nSend the following line in your own private chat with this App before ${new Date(expiresAt).toISOString()}. The bot sends no reply.\n`);
  process.stderr.write(`${orcaOwnerPairCommand} ${code}\n`);
}

export async function runPairOwnerStatus(name: string, opts: OwnerPairOptions): Promise<void> {
  const selection = selected(name, opts);
  const status = await orcaOwnerStatus(selection);
  console.log(targetLine(selection));
  console.log(`Owner binding: ${status.phase}`);
  if ('expiresAt' in status) console.log(`Expires: ${new Date(status.expiresAt).toISOString()}`);
  if (status.phase === 'claimed') {
    const { openId, chatId, messageId } = status.candidate;
    console.log(`Candidate: ${openId} · chat ${chatId} · message ${messageId}`);
  }
  if (status.phase === 'bound') console.log(`Approved DM user: ${status.openId}. Restart this profile to load the saved grant.`);
}

export async function runPairOwnerConfirm(name: string, opts: OwnerPairOptions): Promise<void> {
  localTty();
  const selection = selected(name, opts);
  const status = await orcaOwnerStatus(selection);
  if (status.phase !== 'claimed') throw new Error(`Expected a claim awaiting review. Current state is ${status.phase}.`);
  const { openId, chatId, messageId } = status.candidate;
  const prompt = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  let answer: string;
  try {
    prompt.once('SIGINT', () => prompt.close());
    answer = await prompt.question(`${targetLine(selection)}\nCandidate: ${openId} · chat ${chatId} · message ${messageId}\nVerify this is your claim, then type yes to approve this DM user: `);
  } finally {
    prompt.close();
  }
  if (answer !== 'yes') {
    console.log('No approval saved. Use profile pair-owner-cancel to discard this attempt.');
    return;
  }
  await confirmOrcaOwnerPairing(selection, status.attempt);
  console.log(`Owner binding saved for ${openId}. Restart this profile to load the grant.`);
}

export async function runPairOwnerCancel(name: string, opts: OwnerPairOptions): Promise<void> {
  await cancelOrcaOwnerPairing(selected(name, opts));
  console.log('Owner pairing cancelled.');
}
