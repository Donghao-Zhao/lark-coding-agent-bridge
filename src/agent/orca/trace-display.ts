import { redactDiagnosticText } from '../../core/logger';
import { isRecord } from './prepared';

const sensitive = /(?:password|passwd|passphrase|secret|token|credential|authorization|cookie|oauth2?[_-]?bearer|proxy[_-]?user|api[_-]?key|private[_-]?key|client[_-]?key|access[_-]?key|session[_-]?key|doc[_-]?id)/iu;
const sensitiveValue = new RegExp(`([-\\w]*${sensitive.source}[-\\w]*["']?\\s*(?:[=:]\\s*|\\s+))(?:(?:"(?:\\\\.|[^"\\\\\\r\\n])*")|(?:'(?:\\\\.|[^'\\\\\\r\\n])*')|[^\\s,;&}]+)`, 'giu');
const credentialFormat = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gu;
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu;
const headerValue = /(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*)[^\r\n]+/giu;
const shortCredentialOptions = new Set(['H', 'u', 'U', 'E', 'e']);
const longCredentialOptions = new Set([
  '--auth', '--header', '--proxy-header', '--user', '--proxy-user', '--env', '--env-file',
  '--cert', '--proxy-cert', '--pass', '--proxy-pass', '--key', '--proxy-key', '--netrc-file',
  '--tlsuser', '--proxy-tlsuser', '--mail-auth', '--sasl-authzid',
]);
const singleDashCredentialAlias = new RegExp(`^-${sensitive.source}$`, 'iu');
// A value-taking option ends a curl short group. An unrecognized prefix does
// not prove a value boundary. Keep scanning for credential flags and withhold
// the whole token if that prefix makes its layout ambiguous.
const valueTakingShortOptions = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'F', 'h', 'K', 'm', 'o', 'P', 'Q', 'r', 't', 'T', 'w', 'x', 'X', 'y', 'Y', 'z',
]);
const valuelessShortOptions = new Set([
  '#', ':', '0', '1', '2', '3', '4', '6', 'a', 'B', 'f', 'G', 'g', 'I', 'i', 'j', 'k', 'L', 'l',
  'M', 'N', 'n', 'O', 'p', 'q', 'R', 's', 'S', 'v', 'V', 'Z',
]);
const withoutControls = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
const hasCurlWord = (text: string) => /(?:^|[\s"'`;&|(<])(?:[^\s"'`;&|()<>]+[/\\])?curl(?:\.exe)?(?=$|[\s"'`;&|()<>])/iu.test(text);
const hasCurlArgv = (args: unknown[]) => args.some(arg => typeof arg === 'string' && /^(?:.+[/\\])?curl(?:\.exe)?$/iu.test(withoutControls(arg)));

function credentialOption(raw: string, curl: boolean): { prefix?: string; attached: boolean } | undefined {
  const word = withoutControls(raw);
  const [option, assigned] = word.split('=', 2);
  if (option && (singleDashCredentialAlias.test(option) || /^--[\w-]+$/u.test(option) &&
      (longCredentialOptions.has(option.toLowerCase()) || sensitive.test(option)))) {
    return assigned === undefined ? { prefix: option, attached: false } : { prefix: `${option}=`, attached: true };
  }
  if (!word.startsWith('-') || word.startsWith('--')) return;
  let uncertainPrefix = false;
  for (let at = 1; at < word.length; at++) {
    const flag = word[at]!;
    // curl's -b passes cookies. Other commands use -b for unrelated options.
    if (shortCredentialOptions.has(flag) || curl && flag === 'b') {
      const end = at + 1;
      const prefix = uncertainPrefix ? undefined : word.slice(0, word[end] === '=' ? end + 1 : end);
      return { prefix, attached: end < word.length };
    }
    if (valueTakingShortOptions.has(flag)) return;
    if (!valuelessShortOptions.has(flag)) uncertainPrefix = true;
  }
}

function hasShellCredentialFlag(text: string, curl = false) {
  const shell = withoutControls(text).replace(/\\\r?\n/gu, '');
  const curlOptions = curl || hasCurlWord(shell);
  for (const [, option] of shell.matchAll(/(?:^|[\s"'`;&|(<])(-{1,2}(?:[^\s"'`;&|()<>]|"[A-Za-z\d#:_?+-]+"|'[A-Za-z\d#:_?+-]+')+)/gu)) {
    if (option && credentialOption(option.replace(/\\([A-Za-z\d#:])|["']/gu, '$1'), curlOptions)) return true;
  }
  return false;
}

export const ORCA_TRACE_TEXT_LIMIT = 32_768;

export function redactOrcaTraceText(text: string, curl = false): string {
  const visible = withoutControls(text);
  // Free-form shell text can combine quoting, attached values and expansion.
  // Keep the provenance and tool status while withholding the sensitive text.
  if (hasShellCredentialFlag(visible, curl)) return '[REDACTED]';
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

function redactInput(input: unknown, depth = 0, curl = false): unknown {
  if (depth > 12) return '[内容超出显示层级]';
  if (typeof input === 'string') {
    const parsed = orcaToolInput(input);
    return parsed === input ? redactOrcaTraceText(input, curl) : redactInput(parsed, depth + 1, curl);
  }
  if (Array.isArray(input)) {
    const curlOptions = curl || hasCurlArgv(input);
    let redactNext = false;
    return input.map(value => {
      const option = typeof value === 'string' ? credentialOption(value, curlOptions) : undefined;
      if (option) {
        redactNext = !option.attached;
        if (option.prefix === undefined) return '[REDACTED]';
        return option.attached ? `${option.prefix}[REDACTED]` : option.prefix;
      }
      if (redactNext) { redactNext = false; return '[REDACTED]'; }
      return redactInput(value, depth + 1, curlOptions);
    });
  }
  if (!isRecord(input)) return input;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [redactOrcaTraceText(key),
    sensitive.test(key) || /^(?:env|environment|headers)$/iu.test(key) ? '[REDACTED]' : redactInput(value, depth + 1, curl)]));
}

// Keep the 1.4.298 command names and its classified Codex shell rows. MCP and
// Monitor supply their own identities even when their arguments carry commands.
const commands = new Set(['bash', 'shell', 'powershell', 'terminal', 'execute', 'run_command', 'run_commands',
  'run_shell_command', 'shell_command', 'exec_command', 'run_terminal_cmd', 'run_terminal_command', 'exec', 'local_shell']);
const classified = new Set(['read', 'search', 'list']);

function visibleText(value: unknown, curl = false): string | undefined {
  if (value === undefined || value === null) return;
  return typeof value === 'string' ? redactOrcaTraceText(value, curl) : JSON.stringify(redactInput(value, 0, curl), null, 2);
}

function hasCredentialArguments(input: unknown, curl: boolean) {
  // Top-level argument vectors describe the command. Other nested parameter
  // values are sanitized as metadata without hiding an unrelated tool result.
  const fields = isRecord(input) ? [input.argv, input.args, input.arguments] : [input];
  return fields.some(field => {
    const args = orcaToolInput(field);
    if (!Array.isArray(args)) return typeof args === 'string' && hasShellCredentialFlag(args, curl);
    const curlOptions = curl || hasCurlArgv(args);
    return args.some(value => typeof value === 'string' &&
      (credentialOption(value, curlOptions) !== undefined || hasShellCredentialFlag(value, curlOptions)));
  });
}

export function orcaTraceTool(body: Record<string, unknown>, shortened: boolean) {
  const input = orcaToolInput(body.input);
  const name = (body.name as string).trim().toLowerCase();
  const command = isRecord(input) ? [input.command, input.cmd].find(v => typeof v === 'string' && v.trim()) as string | undefined :
    commands.has(name) && typeof input === 'string' ? input : undefined;
  const category = body.mcpIdentity !== undefined || name.startsWith('mcp__') || name === 'monitor' ? 'tool' :
    commands.has(name) || classified.has(name) && command ? 'command' : 'tool';
  const curl = !!command && hasCurlWord(withoutControls(command));
  const visibleInput = visibleText(input, curl);
  const output = isRecord(body.output) && typeof body.output.head === 'string' ? body.output : undefined;
  const secretSource = /(?:^|[|;&]\s*|\s)(?:printenv|env\s*$|set\s*$)|\.(?:env|netrc|npmrc)\b|\bid_(?:rsa|ed25519)\b|\$\{?\w*(?:SECRET|TOKEN|PASSWORD|API_KEY)\w*\}?/iu;
  const outputText = output && (secretSource.test(command ?? '') || hasShellCredentialFlag(command ?? '', curl) || hasCredentialArguments(input, curl))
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
