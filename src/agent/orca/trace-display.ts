import { posix, win32 } from 'node:path';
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
const redacted = '[REDACTED]';
const maxRedactionDepth = 12;
const sensitiveField = (key: string) => sensitive.test(key) || /^(?:env|environment|headers)$/iu.test(key);

function privateWorkingDirectory(key: string, value: unknown): boolean {
  if (typeof value !== 'string' ||
      !/^(?:cwd|workdir|workingdir|workingdirectory)$/iu.test(withoutControls(key).replace(/[\s_-]/gu, ''))) return false;
  const directory = withoutControls(value).trim();
  // A filesystem root by itself does not identify a workspace. Including it
  // in the echo set would mask otherwise unrelated paths.
  if (/^(?:[A-Za-z]:)?[/\\]+$/u.test(directory)) return false;
  return posix.isAbsolute(directory) || win32.isAbsolute(directory);
}
type KnownValues = { values: Set<string>; characters: number; incomplete?: true };
type RedactionContext = { curl?: boolean; known?: KnownValues; echoes?: RegExp };

export type OrcaTracePrivacy = { directories: KnownValues; incomplete: boolean };

function copyKnownValues(known?: KnownValues): KnownValues {
  return { values: new Set(known?.values), characters: known?.characters ?? 0, incomplete: known?.incomplete };
}

function rememberSensitiveValues(known: KnownValues | undefined, value: unknown, depth: number): void {
  if (!known || known.incomplete) return;
  if (depth > maxRedactionDepth) { known.incomplete = true; return; }
  if (Array.isArray(value) || isRecord(value)) {
    for (const entry of Object.values(value)) rememberSensitiveValues(known, entry, depth + 1);
    return;
  }
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value);
  if (!text.trim()) return;
  for (const literal of [text, withoutControls(text).trim(), JSON.stringify(text).slice(1, -1)]) {
    if (!literal || known.values.has(literal)) continue;
    if (known.values.size >= 128 || known.characters + literal.length > ORCA_TRACE_TEXT_LIMIT) {
      known.incomplete = true;
      return;
    }
    known.values.add(literal);
    known.characters += literal.length;
  }
}

function echoPattern(known: KnownValues): RegExp | undefined {
  if (!known.values.size || known.incomplete) return;
  const literals = [...known.values].sort((a, b) => b.length - a.length);
  return new RegExp(literals.map(literal => literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'gu');
}

function maskEchoes(text: string, echoes?: RegExp) {
  return echoes ? text.replace(echoes, redacted) : text;
}

export function redactOrcaTraceText(text: string, curl = false, echoes?: RegExp): string {
  const visible = withoutControls(text);
  // Free-form shell text can combine quoting, attached values and expansion.
  // Keep the provenance and tool status while withholding the sensitive text.
  if (hasShellCredentialFlag(visible, curl)) return '[REDACTED]';
  const labelled = visible.replace(privateKey, '[REDACTED]').replace(headerValue, '$1[REDACTED]')
    .replace(sensitiveValue, '$1[REDACTED]').replace(credentialFormat, '[REDACTED]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/giu, '$1[REDACTED]@');
  return redactDiagnosticText(maskEchoes(labelled, echoes));
}

export function orcaToolInput(input: unknown): unknown {
  if (typeof input === 'string' && /^\s*[\[{]/u.test(input)) {
    try { return JSON.parse(input) as unknown; }
    catch { return input; }
  }
  return input;
}

function redactInput(input: unknown, context: RedactionContext, depth = 0): unknown {
  if (depth > maxRedactionDepth) {
    if (context.known) context.known.incomplete = true;
    return '[内容超出显示层级]';
  }
  if (typeof input === 'string') {
    const parsed = orcaToolInput(input);
    return parsed === input ? redactOrcaTraceText(input, context.curl, context.echoes) : redactInput(parsed, context, depth + 1);
  }
  if (Array.isArray(input)) {
    const curl = context.curl || hasCurlArgv(input);
    const next = { ...context, curl };
    let redactNext = false;
    return input.map(value => {
      const option = typeof value === 'string' ? credentialOption(value, curl) : undefined;
      if (option) {
        redactNext = !option.attached;
        if (option.prefix === undefined) return redacted;
        const prefix = maskEchoes(option.prefix, context.echoes);
        return option.attached ? prefix + redacted : prefix;
      }
      if (redactNext) { redactNext = false; return redacted; }
      return redactInput(value, next, depth + 1);
    });
  }
  if (typeof input === 'number') {
    const text = String(input);
    const masked = maskEchoes(text, context.echoes);
    return masked === text ? input : masked;
  }
  if (!isRecord(input)) return input;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    const visibleKey = redactOrcaTraceText(key, false, context.echoes);
    if (!sensitiveField(key) && !privateWorkingDirectory(key, value)) return [visibleKey, redactInput(value, context, depth + 1)];
    rememberSensitiveValues(context.known, value, depth + 1);
    return [visibleKey, redacted];
  }));
}

// Keep the 1.4.298 command names and its classified Codex shell rows. MCP and
// Monitor supply their own identities even when their arguments carry commands.
const commands = new Set(['bash', 'shell', 'powershell', 'terminal', 'execute', 'run_command', 'run_commands',
  'run_shell_command', 'shell_command', 'exec_command', 'run_terminal_cmd', 'run_terminal_command', 'exec', 'local_shell']);
const classified = new Set(['read', 'search', 'list']);

function visibleText(value: unknown, context: RedactionContext = {}): string | undefined {
  if (value === undefined || value === null) return;
  return typeof value === 'string' ? redactOrcaTraceText(value, context.curl, context.echoes) :
    JSON.stringify(redactInput(value, context), null, 2);
}

const sensitiveSourceValue = /\.(?:env|netrc|npmrc)\b|\bid_(?:rsa|ed25519)\b|\$\{?\w*(?:SECRET|TOKEN|PASSWORD|API_KEY)\w*\}?/iu;
const shellBoundary = /^[;&|()\r\n]$/u;
const assignment = /^[A-Za-z_]\w*=/u;
const shellPrograms = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const envWrappers = new Set(['sudo', 'command', 'exec', 'time', 'nohup']);
const programName = (word: string | undefined) => word?.split(/[/\\]/u).at(-1)?.toLowerCase().replace(/\.exe$/u, '');

function shellCommands(text: string): string[][] {
  const commands: string[][] = [[]];
  let skipTarget = false;
  // Keep quoted words together so a literal path in printf data never takes
  // the executable position. Redirections do not become command arguments.
  const tokens = text.matchAll(/\d*(?:>>?|<<?)|[;&|()\r\n]|(?:[^\s"'\\;&|()<>]+|\\[^\r\n]|"(?:\\.|[^"\\])*"|'[^']*')+/gu);
  for (const [token] of tokens) {
    if (shellBoundary.test(token)) { commands.push([]); skipTarget = false; continue; }
    if (skipTarget) { skipTarget = false; continue; }
    if (/^\d*[<>]/u.test(token)) { skipTarget = true; continue; }
    commands.at(-1)!.push(token.replace(/\\(.)|"([^"]*)"|'([^']*)'/gu,
      (_match, escaped: string | undefined, double: string | undefined, single: string | undefined) => escaped ?? double ?? single ?? ''));
  }
  return commands;
}

function readsEnvironment(words: string[], depth = 0): boolean {
  const start = words.findIndex(word => !assignment.test(word));
  if (start < 0) return false;
  const executable = programName(words[start]);
  const args = words.slice(start + 1);
  if (executable === 'printenv') {
    const variables = args.filter(word => word !== '--' && word !== '-0' && word !== '--null');
    return !variables.length || variables.some(word => !/^[A-Za-z_]\w*$/u.test(word) || sensitive.test(word));
  }
  if (executable === 'set') return args.length === 0;
  if (depth >= 8) return executable === 'env' || shellPrograms.has(executable ?? '') || envWrappers.has(executable ?? '');
  if (executable === 'env') {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === '--') return index + 1 === args.length || readsEnvironment(args.slice(index + 1), depth + 1);
      if (arg === '-u' || arg === '--unset' || arg === '-C' || arg === '--chdir') { index++; continue; }
      if (arg === '-S' || arg === '--split-string') {
        const split = args[index + 1];
        return !split || readsShellEnvironment(split, depth + 1);
      }
      if (/^(?:--(?:unset|chdir)=.+|--ignore-environment|--null|--debug|-[i0v]*)$/u.test(arg) || assignment.test(arg)) continue;
      return arg.startsWith('-') || readsEnvironment(args.slice(index), depth + 1);
    }
    return true;
  }
  if (executable && shellPrograms.has(executable)) {
    const command = args.findIndex(arg => /^-[A-Za-z]*c[A-Za-z]*$/u.test(arg));
    return command >= 0 && !!args[command + 1] && readsShellEnvironment(args[command + 1]!, depth + 1);
  }
  if (executable && envWrappers.has(executable)) {
    const target = args.findIndex(arg => !arg.startsWith('-') && !assignment.test(arg));
    return target >= 0 && readsEnvironment(args.slice(target), depth + 1);
  }
  return false;
}

function readsShellEnvironment(text: string, depth = 0): boolean {
  if (shellCommands(text).some(words => readsEnvironment(words, depth))) return true;
  if (depth >= 8) return false;
  // Unquoted $() is split by the command boundaries above. A double-quoted
  // substitution and legacy backticks are executable rather than argv data.
  for (const [segment] of text.matchAll(/\\.|'[^']*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/gu)) {
    if (segment.startsWith('`') && readsShellEnvironment(segment.slice(1, -1), depth + 1)) return true;
    if (!segment.startsWith('"')) continue;
    for (const [, expansion, legacy] of segment.matchAll(/(?<!\\)\$\(([^()]*)\)|(?<!\\)`([^`]*)`/gu)) {
      if (readsShellEnvironment(expansion ?? legacy ?? '', depth + 1)) return true;
    }
  }
  return false;
}

function hasSensitiveShellSource(text: string, curl: boolean) {
  const command = withoutControls(text).replace(/\\\r?\n/gu, '');
  return sensitiveSourceValue.test(command) || hasShellCredentialFlag(command, curl) ||
    readsShellEnvironment(command);
}

function hasSensitiveArgv(args: unknown[], curl: boolean) {
  const curlOptions = curl || hasCurlArgv(args);
  const words = args.map(value => typeof value === 'string' ? withoutControls(value) : '');
  return readsEnvironment(words) || words.some(argument =>
    sensitiveSourceValue.test(argument) ||
    credentialOption(argument, curlOptions) !== undefined || hasShellCredentialFlag(argument, curlOptions));
}

function hasSensitiveExecutionSource(input: unknown, command: string | undefined, curl: boolean, shellParameters: boolean) {
  const sourceCommands = isRecord(input) ? [input.command, input.cmd] : [command];
  if (sourceCommands.some(value => typeof value === 'string' && hasSensitiveShellSource(value, curl))) return true;
  // A vector describes executable input. Other structured tool parameters
  // are data unless a command or command tool supplies the shell context.
  const fields = isRecord(input) ? [input.argv, input.args, input.arguments] : Array.isArray(input) ? [input] : [];
  return fields.some(field => {
    const argv = orcaToolInput(field);
    return Array.isArray(argv) ? hasSensitiveArgv(argv, curl) :
      shellParameters && typeof argv === 'string' && hasSensitiveShellSource(argv, curl);
  });
}

function boundedInputHead(input: unknown) {
  return isRecord(input) && input.truncated === true && typeof input.head === 'string' &&
    typeof input.byteLength === 'number' && Number.isSafeInteger(input.byteLength) && input.byteLength >= 0 &&
    typeof input.digest === 'string' && /^[a-f0-9]{64}$/u.test(input.digest);
}

function structuredTextPrefix(text: string) {
  return /^\s*(?:\{\s*(?:"|$)|\[\s*(?:["{\[\d-]|true|false|null|$))/u.test(text);
}

function collectWorkingDirectories(input: unknown, known: KnownValues, depth: number): boolean {
  if (depth > maxRedactionDepth) return false;
  const parsed = orcaToolInput(input);
  if (boundedInputHead(parsed) || typeof parsed === 'string' && structuredTextPrefix(parsed)) return false;
  if (Array.isArray(parsed)) return parsed.every(value => collectWorkingDirectories(value, known, depth + 1));
  if (!isRecord(parsed)) return true;
  return Object.entries(parsed).every(([key, value]) => {
    if (privateWorkingDirectory(key, value)) {
      rememberSensitiveValues(known, value, depth + 1);
      return true;
    }
    return collectWorkingDirectories(value, known, depth + 1);
  });
}

export function orcaTurnTracePrivacy(rows: readonly { body: Record<string, unknown>; shortened?: unknown }[],
  previous?: OrcaTracePrivacy): OrcaTracePrivacy {
  const directories = copyKnownValues(previous?.directories);
  let incomplete = false;
  for (const row of rows) {
    // A shortened row may have lost its cwd, even if a surviving input
    // field still parses. Resolve the exact item before showing free text.
    if (row.shortened === true) { incomplete = true; continue; }
    if (!collectWorkingDirectories(row.body.input, directories, 0)) incomplete = true;
    const output = isRecord(row.body.output) ? orcaToolInput(row.body.output.head) : undefined;
    if ((isRecord(output) || Array.isArray(output)) && !collectWorkingDirectories(output, directories, 0)) incomplete = true;
  }
  return { directories, incomplete: incomplete || directories.incomplete === true };
}

export function orcaTraceName(name: string, privacy?: OrcaTracePrivacy): string {
  return redactOrcaTraceText(name, false, privacy && echoPattern(privacy.directories)).trim() || redacted;
}

export function orcaTraceTool(body: Record<string, unknown>, shortened: boolean, privacy?: OrcaTracePrivacy) {
  const input = orcaToolInput(body.input);
  const name = (body.name as string).trim().toLowerCase();
  const command = isRecord(input) ? [input.command, input.cmd].find(v => typeof v === 'string' && v.trim()) as string | undefined :
    commands.has(name) && typeof input === 'string' ? input : undefined;
  const category = body.mcpIdentity !== undefined || name.startsWith('mcp__') || name === 'monitor' ? 'tool' :
    commands.has(name) || classified.has(name) && command ? 'command' : 'tool';
  const curl = !!command && hasCurlWord(withoutControls(command));
  // A bounded JSON head may cut through a credential value or omit the input
  // from which a tool echoes one. Its wrapper is display metadata.
  const inputHead = boundedInputHead(input) || typeof input === 'string' && structuredTextPrefix(input);
  const known = copyKnownValues(privacy?.directories);
  const inputText = inputHead ? undefined : visibleText(input, { curl, known });
  const output = isRecord(body.output) && typeof body.output.head === 'string' ?
    { head: body.output.head, truncated: body.output.truncated } : undefined;
  const echoes = echoPattern(known);
  const outputValue = output && orcaToolInput(output.head);
  const incompleteOutput = !!output && (body.state === 'running' || shortened || output.truncated === true) &&
    typeof outputValue === 'string' && structuredTextPrefix(outputValue);
  const outputText = output && (inputHead || incompleteOutput || known.incomplete ||
    hasSensitiveExecutionSource(input, command, curl, !!command || category === 'command'))
    ? redacted : visibleText(outputValue, { echoes });
  const clipped = (value?: string) => value === undefined ? undefined : Array.from(value).length > ORCA_TRACE_TEXT_LIMIT;
  const cap = (value: string) => Array.from(value).slice(0, ORCA_TRACE_TEXT_LIMIT).join('');
  const visibleCommand = !inputHead && command ? known.incomplete ? redacted : redactOrcaTraceText(command, curl, echoes) : undefined;
  const visibleInput = inputText === undefined ? undefined : known.incomplete ? redacted :
    echoes ? visibleText(input, { curl, echoes }) : inputText;
  return { category: category as 'command' | 'tool',
    ...(!privacy?.incomplete && category === 'command' && visibleCommand && { command: cap(visibleCommand) }),
    ...(!privacy?.incomplete && visibleInput !== undefined && { input: cap(visibleInput) }),
    ...(!privacy?.incomplete && outputText !== undefined && { output: cap(outputText) }),
    ...(body.state === 'failed' && typeof body.exitCode === 'number' && Number.isSafeInteger(body.exitCode) && { exitCode: body.exitCode }),
    ...(shortened || inputHead || output?.truncated === true || clipped(visibleCommand) || clipped(visibleInput) || clipped(outputText) ? { partial: true as const } : {}),
  };
}
