import { randomUUID } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentPreflightError } from '../agent/preflight';
import { createDefaultProfileConfig, normalizeOrcaConfig, type OrcaBootstrapConfig, type AgentKind, type ProfileConfig } from '../config/profile-schema';
import type { AppConfig } from '../config/schema';
import { resolveWorkingDirectory } from '../policy/workspace';
import { resolveExecutablePath } from './agent-detection';

export interface BootstrapProfileInput {
  agentKind: AgentKind;
  accounts: AppConfig['accounts'];
  preferences?: AppConfig['preferences'];
  secrets?: AppConfig['secrets'];
  workspace?: string;
  defaultWorkspace?: string;
  codexBinaryPath?: string;
  orca?: OrcaBootstrapConfig;
  profileDir?: string;
}

export async function createBootstrapProfileConfig(
  input: BootstrapProfileInput,
): Promise<ProfileConfig> {
  const workspace = input.workspace
    ? await resolveBootstrapWorkspace(input.workspace)
    : input.defaultWorkspace
      ? await ensureManagedDefaultWorkspace(input.defaultWorkspace)
      : undefined;
  const codex =
    input.agentKind === 'codex'
      ? await createBootstrapCodexConfig(input.codexBinaryPath)
      : undefined;
  const profile = createDefaultProfileConfig({
    agentKind: input.agentKind,
    accounts: input.accounts,
    preferences: input.preferences,
    secrets: input.secrets,
    ...(input.orca ? { orca: input.orca } : {}),
    ...(codex ? { codex } : {}),
  });
  if (workspace) {
    profile.workspaces = {
      ...profile.workspaces,
      default: workspace,
    };
  }
  if (input.profileDir && profile.codex?.inheritCodexHome === false) {
    await mkdir(join(input.profileDir, 'codex-home'), { recursive: true });
  }
  return profile;
}

export interface OrcaProfileCreateFlags {
  dmOnly?: boolean;
  allowUser?: readonly string[];
  mentionGroup?: readonly string[];
  pairOwner?: boolean;
}

export function bootstrapOrcaConfig(
  kind: AgentKind | undefined,
  session: unknown,
  { dmOnly, allowUser, mentionGroup, pairOwner }: OrcaProfileCreateFlags = {},
): OrcaBootstrapConfig | undefined {
  if (kind !== 'orca') {
    if (session !== undefined) throw new Error('--orca-session requires --agent orca.');
    if (dmOnly) throw new Error('--dm-only requires --agent orca.');
    if (allowUser !== undefined) throw new Error('--allow-user requires --agent orca.');
    if (mentionGroup !== undefined) throw new Error('--mention-group requires --agent orca.');
    if (pairOwner) throw new Error('--pair-owner requires --agent orca.');
    return undefined;
  }
  if (pairOwner) {
    if (allowUser !== undefined || mentionGroup !== undefined) {
      throw new Error('--pair-owner requires an empty DM allowlist and no group grants.');
    }
    const orca = normalizeOrcaConfig({ session, dmOnly: true, ownerBinding: { phase: 'ready', profileId: randomUUID() } });
    return { ...orca, allowedUsers: [] };
  }
  const orca = normalizeOrcaConfig({ session, dmOnly, mentionGroups: mentionGroup });
  if (allowUser?.some(id => !/^ou_\S+$/u.test(id))) {
    throw new Error('--allow-user requires a user open ID beginning with ou_.');
  }
  if (dmOnly || allowUser !== undefined || mentionGroup !== undefined) {
    return { ...orca, allowedUsers: [...new Set(allowUser)] };
  }
  return orca;
}

export async function resolveBootstrapWorkspace(workspace: string): Promise<string> {
  const resolved = await resolveWorkingDirectory(workspace);
  if (!resolved.ok) throw new Error(resolved.userVisible);
  return resolved.cwdRealpath;
}

async function ensureManagedDefaultWorkspace(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return realpath(path);
}

export async function createBootstrapCodexConfig(binaryPath: string | undefined) {
  const command = binaryPath ?? process.env.LARK_CHANNEL_CODEX_BIN ?? 'codex';
  let resolvedBinary: string;
  try {
    resolvedBinary = await resolveExecutablePath(command);
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    throw new AgentPreflightError({
      code: codexBootstrapBinaryErrorCode(errno),
      agentId: 'codex',
      agentName: 'Codex CLI',
      command,
      binaryPath: command,
      errno,
    });
  }
  return { binaryPath: resolvedBinary };
}

function codexBootstrapBinaryErrorCode(errno: string | undefined) {
  if (errno === 'EACCES' || errno === 'EPERM') return 'agent-binary-not-executable';
  if (errno === 'ELOOP' || errno === 'ENOTDIR' || errno === 'EINVAL') {
    return 'agent-binary-resolve-failed';
  }
  return 'agent-binary-not-found';
}
