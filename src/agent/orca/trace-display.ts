import { redactDiagnosticText } from '../../core/logger';
import { isRecord } from './prepared';

const sensitive = /(?:password|passwd|secret|token|credential|authorization|cookie|oauth2?[_-]?bearer|proxy[_-]?user|api[_-]?key|private[_-]?key|client[_-]?key|access[_-]?key|session[_-]?key|doc[_-]?id)/iu;
const sensitiveValue = new RegExp(`([-\\w]*${sensitive.source}[-\\w]*["']?\\s*(?:[=:]\\s*|\\s+))(?:(?:"(?:\\\\.|[^"\\\\\\r\\n])*")|(?:'(?:\\\\.|[^'\\\\\\r\\n])*')|[^\\s,;&}]+)`, 'giu');
const credentialFormat = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gu;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;
const headerValue = /(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/giu;
const shortCredentialOption = /^-[HuUEe]$/u;
const credentialOption = /^--(?:auth|header|proxy-header|user|proxy-user|env|env-file)$/iu;
const credentialFlag = (option: string) => shortCredentialOption.test(option) || credentialOption.test(option) ||
  /^--?[\w-]+$/u.test(option) && sensitive.test(option);

function hasShellCredentialFlag(text: string) {
  for (const [, option] of text.matchAll(/(?:^|[\s"'`;&|(<])(--[A-Za-z][\w-]*|-[HuUEe])/gu)) {
    if (option && credentialFlag(option)) return true;
  }
  return false;
}

export const ORCA_TRACE_TEXT_LIMIT = 32_768;

export function redactOrcaTraceText(text: string): string {
  const visible = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
  // Free-form shell text can combine quoting, attached values and expansion.
  // Keep the provenance and tool status while withholding the sensitive text.
  if (hasShellCredentialFlag(visible)) return '[REDACTED]';
  return redactDiagnosticText(visible.replace(privateKey, '[REDACTED]').replace(headerValue, '$1[REDACTED]')
    .replace(sensitiveValue, '$1[REDACTED]').replace(credentialFormat, '[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[REDACTED]@'));
}

export function orcaToolInput(input: unknown): unknown {
  if (typeof input === 'string' && /^\s*[\[{]/u.test(input)) {
    try { return JSON.parse(input) as unknown; }
    catch { return input; }
  }
  return input;
}

function redactInput(input: unknown, depth = 0): unknown {
  if (depth > 12) return '[内容超出显示层级]';
  if (typeof input === 'string') {
    const parsed = orcaToolInput(input);
    return parsed === input ? redactOrcaTraceText(input) : redactInput(parsed, depth + 1);
  }
  if (Array.isArray(input)) {
    let redactNext = false;
    return input.map(value => {
      if (typeof value === 'string') {
        const [option, assigned] = value.split('=', 2);
        if (option && credentialFlag(option)) {
          redactNext = assigned === undefined;
          return redactNext ? option : `${option}=[REDACTED]`;
        }
        if (/^-[HuUEe]./u.test(value)) return `${value.slice(0, 2)}[REDACTED]`;
      }
      if (redactNext) { redactNext = false; return '[REDACTED]'; }
      return redactInput(value, depth + 1);
    });
  }
  if (!isRecord(input)) return input;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [redactOrcaTraceText(key),
    sensitive.test(key) || /^(?:env|environment|headers)$/iu.test(key) ? '[REDACTED]' : redactInput(value, depth + 1)]));
}

// Keep the 1.4.298 command names and its classified Codex shell rows. MCP and
// Monitor supply their own identities even when their arguments carry commands.
const commands = new Set(['bash', 'shell', 'powershell', 'terminal', 'execute', 'run_command', 'run_commands',
  'run_shell_command', 'shell_command', 'exec_command', 'run_terminal_cmd', 'run_terminal_command', 'exec', 'local_shell']);
const classified = new Set(['read', 'search', 'list']);

function visibleText(value: unknown): string | undefined {
  if (value === undefined || value === null) return;
  return typeof value === 'string' ? redactOrcaTraceText(value) : JSON.stringify(redactInput(value), null, 2);
}

export function orcaTraceTool(body: Record<string, unknown>, shortened: boolean) {
  const input = orcaToolInput(body.input);
  const name = (body.name as string).trim().toLowerCase();
  const command = isRecord(input) ? [input.command, input.cmd].find(v => typeof v === 'string' && v.trim()) as string | undefined :
    commands.has(name) && typeof input === 'string' ? input : undefined;
  const category = body.mcpIdentity !== undefined || name.startsWith('mcp__') || name === 'monitor' ? 'tool' :
    commands.has(name) || classified.has(name) && command ? 'command' : 'tool';
  const visibleInput = visibleText(input);
  const output = isRecord(body.output) && typeof body.output.head === 'string' ? body.output : undefined;
  const secretSource = /(?:^|[|;&]\s*|\s)(?:printenv|env\s*$|set\s*$)|\.(?:env|netrc|npmrc)\b|\bid_(?:rsa|ed25519)\b|\$\{?\w*(?:SECRET|TOKEN|PASSWORD|API_KEY)\w*\}?/iu;
  const outputText = output && (secretSource.test(command ?? '') || hasShellCredentialFlag(command ?? ''))
    ? '[REDACTED]' : output && visibleText(orcaToolInput(output.head));
  const clipped = (value?: string) => value === undefined ? undefined : Array.from(value).length > ORCA_TRACE_TEXT_LIMIT;
  const cap = (value: string) => Array.from(value).slice(0, ORCA_TRACE_TEXT_LIMIT).join('');
  const visibleCommand = command && redactOrcaTraceText(command);
  return { category: category as 'command' | 'tool',
    ...(category === 'command' && visibleCommand && { command: cap(visibleCommand) }),
    ...(visibleInput !== undefined && { input: cap(visibleInput) }),
    ...(outputText !== undefined && { output: cap(outputText) }),
    ...(body.state === 'failed' && typeof body.exitCode === 'number' && Number.isSafeInteger(body.exitCode) && { exitCode: body.exitCode }),
    ...(shortened || output?.truncated === true || clipped(visibleCommand) || clipped(visibleInput) || clipped(outputText) ? { partial: true as const } : {}),
  };
}
