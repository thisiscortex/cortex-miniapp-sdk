// Process-side helpers shared by the agent runner and the sign-in flow.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const SAFE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TMPDIR', 'TEMP', 'TMP',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'NO_COLOR',
  'CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
];

export class CliSdkError extends Error {
  constructor(message, code = 'cli_error', status = 500) {
    super(message);
    this.name = 'CliSdkError';
    this.code = code;
    this.status = status;
  }
}

function executableFromPath(name, environment) {
  const windowsExtensions = process.platform === 'win32'
    ? String(environment.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  for (const directory of String(environment.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of windowsExtensions) {
      const candidate = path.join(directory, process.platform === 'win32' ? `${name}${extension.toLowerCase()}` : name);
      const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!stat || (!stat.isFile() && !stat.isSymbolicLink())) continue;
      const resolved = fs.realpathSync(candidate);
      const real = fs.lstatSync(resolved);
      if (real.isFile() && !real.isSymbolicLink()) return resolved;
    }
  }
  return null;
}

export function resolveExecutable(adapter, override, environment) {
  if (override !== undefined) {
    if (typeof override !== 'string' || !path.isAbsolute(override)) {
      throw new CliSdkError('The CLI executable override must be absolute.', 'invalid_executable', 400);
    }
    let resolved;
    try { resolved = fs.realpathSync(override); }
    catch { throw new CliSdkError('The CLI executable is unavailable.', 'cli_unavailable', 503); }
    const stat = fs.lstatSync(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new CliSdkError('The CLI executable is unsafe.', 'invalid_executable', 400);
    return resolved;
  }
  const resolved = executableFromPath(adapter.executable, environment);
  if (!resolved) throw new CliSdkError(`${adapter.label} CLI is not installed or is not on PATH.`, 'cli_unavailable', 503);
  return resolved;
}

let loginShellPath = null;

/**
 * An app opened from Finder or the Dock gets a bare PATH without the folders a
 * CLI (and the Node it may run on) is installed in. This adds the user's login
 * shell PATH and the usual install folders, after what is already there.
 */
function desktopEnvironment(base) {
  if (process.platform === 'win32') return base;
  const home = base.HOME || os.homedir();
  if (loginShellPath === null) {
    try {
      const output = execFileSync(base.SHELL || '/bin/zsh', ['-ilc', 'printf "\\n__PATH__%s" "$PATH"'], {
        encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      loginShellPath = /\n__PATH__([^\n]*)/.exec(output)?.[1] || '';
    } catch { loginShellPath = ''; }
  }
  const folders = [
    ...String(base.PATH || '').split(path.delimiter),
    ...loginShellPath.split(path.delimiter),
    path.join(home, '.local', 'bin'), path.join(home, '.bun', 'bin'), path.join(home, '.npm-global', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin',
  ];
  return { ...base, PATH: [...new Set(folders.filter(folder => path.isAbsolute(folder)))].join(path.delimiter) };
}

export function childEnvironment(base) {
  const result = {};
  for (const key of SAFE_ENV_KEYS) if (typeof base[key] === 'string') result[key] = base[key];
  return result;
}

/**
 * `spawn` without a shell cannot start the `.cmd` shim npm installs on Windows.
 * Only for fixed, SDK-authored arguments: never pass user or model text here.
 */
export function spawnCli(executable, args, options) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(executable)) return spawn(executable, args, options);
  return spawn(options.env?.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${executable}" ${args.join(' ')}"`], {
    ...options, windowsVerbatimArguments: true,
  });
}

export function redactor(home) {
  return value => String(value || '')
    .replaceAll(home || '\u0000', '<home>')
    .replace(/((?:token|secret|password|api[_-]?key)[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[redacted]@');
}

export function stopTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.unref();
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch { try { child.kill(signal); } catch { /* already exited */ } }
}

/**
 * Finds the provider CLI. An explicit environment or executable is the host's
 * own choice and is never widened to the login-shell PATH.
 */
export function locateCli(adapter, { executable, environment } = {}) {
  const base = environment || process.env;
  try { return { baseEnv: base, executable: resolveExecutable(adapter, executable, base) }; }
  catch (error) {
    if (error.code !== 'cli_unavailable' || environment || executable !== undefined) throw error;
    const widened = desktopEnvironment(base);
    return { baseEnv: widened, executable: resolveExecutable(adapter, undefined, widened) };
  }
}

/** The app's own Claude login store: the CLI keeps only the credential and its refresh lock there. */
export function credentialEnvironment(provider, credentialDir) {
  if (credentialDir === undefined) return {};
  if (provider !== 'claude') {
    throw new CliSdkError('credentialDir is supported for Claude only.', 'invalid_request', 400);
  }
  if (typeof credentialDir !== 'string' || !path.isAbsolute(credentialDir) || /[\0\r\n]/.test(credentialDir)) {
    throw new CliSdkError('credentialDir must be an absolute path.', 'invalid_request', 400);
  }
  fs.mkdirSync(credentialDir, { recursive: true, mode: 0o700 });
  return { CLAUDE_SECURESTORAGE_CONFIG_DIR: credentialDir };
}
