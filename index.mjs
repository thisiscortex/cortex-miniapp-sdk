import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { CLI_PROVIDERS, providerAdapter, providerCatalog } from './provider-adapters.mjs';
import { ComputerBroker, validateComputerGrant } from './computer-broker.mjs';

const MAX_PROMPT_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_EVENTS = 2048;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const ALLOWED_SANDBOXES = new Set(['read-only', 'workspace-write']);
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

export { CLI_PROVIDERS };

export class CliSdkError extends Error {
  constructor(message, code = 'cli_error', status = 500) {
    super(message);
    this.name = 'CliSdkError';
    this.code = code;
    this.status = status;
  }
}

export function listCliProviders() {
  return providerCatalog();
}

function cleanText(value, maximum, label) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maximum || /\0/.test(value)) {
    throw new CliSdkError(`${label} is invalid.`, 'invalid_request', 400);
  }
  return value;
}

function boundedToken(value, maximum, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > maximum || /[\0\r\n]/.test(value)) {
    throw new CliSdkError(`${label} is invalid.`, 'invalid_request', 400);
  }
  return value;
}

function realDirectory(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new CliSdkError('A canonical absolute cwd is required.', 'invalid_cwd', 400);
  }
  let resolved;
  try { resolved = fs.realpathSync(value); }
  catch { throw new CliSdkError('The CLI cwd is unavailable.', 'invalid_cwd', 400); }
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new CliSdkError('The CLI cwd is unsafe.', 'invalid_cwd', 400);
  return resolved;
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

function resolveExecutable(adapter, override, environment) {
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

function childEnvironment(base) {
  const result = {};
  for (const key of SAFE_ENV_KEYS) if (typeof base[key] === 'string') result[key] = base[key];
  return result;
}

function redactor(home) {
  return value => String(value || '')
    .replaceAll(home || '\u0000', '<home>')
    .replace(/((?:token|secret|password|api[_-]?key)[=:]\s*)[^\s,;]+/gi, '$1[redacted]')
    .replace(/https?:\/\/[^\s/@:]+:[^\s/@]+@/gi, 'https://[redacted]@');
}

function stopTree(child, signal = 'SIGTERM') {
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

async function commandVersion(executable, cwd, env, redact) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--version'], {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      stopTree(child);
      reject(new CliSdkError('The CLI version probe timed out.', 'timeout', 504));
    }, 10_000);
    const append = chunk => { if (output.length < 4096) output += chunk.toString(); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.once('error', error => {
      clearTimeout(timer);
      reject(new CliSdkError(`The CLI could not start: ${redact(error.message)}`, 'cli_unavailable', 503));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new CliSdkError('The CLI version probe failed.', 'cli_unavailable', 503));
      else resolve(output.trim().slice(0, 200));
    });
  });
}

function sdkError(error, redact) {
  if (error instanceof CliSdkError) return error;
  return new CliSdkError(redact(error?.message || error), error?.code || 'cli_failed', error?.status || 502);
}

export function createCliAgent(options = {}) {
  const provider = options.provider || 'codex';
  const adapter = providerAdapter(provider);
  if (!adapter) {
    throw new CliSdkError(`Provider ${provider} is not qualified by this SDK version.`, 'provider_unsupported', 409);
  }
  const cwd = realDirectory(options.cwd);
  const sandbox = options.sandbox || 'read-only';
  if (!ALLOWED_SANDBOXES.has(sandbox)) {
    throw new CliSdkError('Only read-only and workspace-write sandboxes are supported.', 'sandbox_forbidden', 403);
  }
  if (!adapter.sandboxes.includes(sandbox)) {
    throw new CliSdkError(`${adapter.label} does not qualify the ${sandbox} sandbox.`, 'sandbox_unsupported', 409);
  }
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 15 * 60 * 1000) {
    throw new CliSdkError('The CLI timeout is invalid.', 'invalid_request', 400);
  }
  let computerGrant = null;
  if (options.computerUse !== undefined) {
    if (!adapter.computerUse) {
      throw new CliSdkError(`${adapter.label} does not support computer control.`, 'computer_use_unsupported', 409);
    }
    try { computerGrant = validateComputerGrant(options.computerUse); }
    catch (error) { throw new CliSdkError(error.message, error.code || 'invalid_request', error.status || 400); }
  }
  let baseEnv = options.environment || process.env;
  let executable;
  try { executable = resolveExecutable(adapter, options.executable, baseEnv); }
  catch (error) {
    // An explicit environment or executable is the host's own choice: never widened.
    if (error.code !== 'cli_unavailable' || options.environment || options.executable !== undefined) throw error;
    baseEnv = desktopEnvironment(baseEnv);
    executable = resolveExecutable(adapter, undefined, baseEnv);
  }
  const redact = redactor(baseEnv.HOME || process.env.HOME);
  const ignoreUserConfig = options.ignoreUserConfig !== false;
  if (options.persistSession !== undefined && typeof options.persistSession !== 'boolean') {
    throw new CliSdkError('persistSession must be a boolean.', 'invalid_request', 400);
  }
  if (options.ephemeral !== undefined && typeof options.ephemeral !== 'boolean') {
    throw new CliSdkError('ephemeral must be a boolean.', 'invalid_request', 400);
  }
  if (options.persistSession !== undefined && options.ephemeral !== undefined
    && options.persistSession === options.ephemeral) {
    throw new CliSdkError('persistSession and ephemeral conflict.', 'invalid_request', 400);
  }
  const configuredSessionId = boundedToken(options.sessionId, 512, 'Session ID');
  if (configuredSessionId && (options.persistSession === false || options.ephemeral === true)) {
    throw new CliSdkError('A resumable session ID requires persistent sessions.', 'invalid_request', 400);
  }
  const requestedEphemeral = options.persistSession === false || options.ephemeral === true;
  if (requestedEphemeral && !adapter.ephemeral) {
    throw new CliSdkError(`${adapter.label} CLI cannot guarantee an ephemeral provider session.`, 'ephemeral_unsupported', 409);
  }
  const persistSession = configuredSessionId !== null
    || options.persistSession === true
    || options.ephemeral === false
    || (!adapter.ephemeral && options.persistSession === undefined && options.ephemeral === undefined);
  if (persistSession && !adapter.persistentSessions) {
    throw new CliSdkError(`${adapter.label} does not support resumable provider sessions.`, 'persistence_unsupported', 409);
  }
  const ephemeral = !persistSession;
  let currentSessionId = configuredSessionId;
  const adapterContext = {
    sandbox, timeoutMs, ignoreUserConfig, ephemeral,
    home: typeof baseEnv.HOME === 'string' ? baseEnv.HOME : '', cwd,
  };
  const env = {
    ...childEnvironment(baseEnv),
    ...(adapter.environment?.(adapterContext) || {}),
  };
  let active = null;
  let activeCancel = null;
  let preparing = false;
  let preparationController = null;

  const capabilities = Object.freeze({
    sandboxes: Object.freeze([...adapter.sandboxes]),
    streaming: adapter.streaming,
    ephemeral: adapter.ephemeral,
    persistentSessions: adapter.persistentSessions,
    computerUse: adapter.computerUse,
  });
  let activeBroker = null;
  const computerStatus = () => (computerGrant ? {
    enabled: true,
    mutation: computerGrant.mutation,
    apps: computerGrant.apps.map(app => app.name || app.bundleId || app.executable),
    bounded: activeBroker ? activeBroker.bounded : true,
    ...(computerGrant.install?.version ? { driverVersion: computerGrant.install.version } : {}),
  } : null);
  const status = async () => ({
    provider,
    available: true,
    version: await commandVersion(executable, cwd, env, redact),
    capabilities,
    session: { persistent: persistSession, sessionId: currentSessionId },
    computerUse: computerStatus(),
  });

  const run = async (input = {}, runOptions = {}) => {
    if (active || preparing) throw new CliSdkError('This CLI agent already owns an active run.', 'busy', 409);
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['prompt', 'model'].includes(key))) {
      throw new CliSdkError('CLI input contains an unsupported field.', 'invalid_request', 400);
    }
    const prompt = cleanText(input.prompt, MAX_PROMPT_BYTES, 'Prompt');
    const model = boundedToken(input.model, 160, 'Model');
    try { adapter.validatePrompt?.(prompt); }
    catch (error) { throw sdkError(error, redact); }
    const resumedSessionId = persistSession ? currentSessionId : null;
    preparing = true;
    preparationController = new AbortController();
    const abortPreparation = () => preparationController?.abort();
    if (runOptions.signal?.aborted) abortPreparation();
    else runOptions.signal?.addEventListener('abort', abortPreparation, { once: true });
    try {
      await adapter.beforeRun?.({ sessionId: resumedSessionId, signal: preparationController.signal });
      if (preparationController.signal.aborted) throw new CliSdkError('The CLI run was cancelled.', 'cancelled', 499);
    } catch (error) {
      preparing = false;
      preparationController = null;
      throw sdkError(error, redact);
    } finally {
      runOptions.signal?.removeEventListener('abort', abortPreparation);
    }
    preparationController = null;
    const launchedSessionId = resumedSessionId || (persistSession ? adapter.newSessionId?.() || null : null);
    let broker = null;
    let announce = null;
    let launch = null;
    if (computerGrant) {
      try {
        broker = new ComputerBroker({
          ...computerGrant,
          onAction: record => {
            announce?.({ type: 'computer.action', action: record.action, ok: record.ok });
            computerGrant.onAction?.(record);
          },
        }, { redact });
        launch = await broker.start();
        activeBroker = broker;
      } catch (error) {
        preparing = false;
        await broker?.stop();
        activeBroker = null;
        throw sdkError(error, redact);
      }
    }
    const releaseBroker = () => { if (broker) { void broker.stop(); if (activeBroker === broker) activeBroker = null; } };
    let prepared;
    try {
      const context = { ...adapterContext, model, sessionId: launchedSessionId, resuming: resumedSessionId !== null, computerUse: launch };
      prepared = adapter.prepare?.({ ...context, prompt }) || {
        args: adapter.args(context),
        stdin: adapter.stdin(prompt),
        cleanup: null,
      };
      if (!prepared || !Array.isArray(prepared.args) || typeof prepared.stdin !== 'string') {
        throw new CliSdkError(`${adapter.label} produced an invalid launch plan.`, 'cli_failed', 502);
      }
    }
    catch (error) {
      preparing = false;
      prepared?.cleanup?.();
      releaseBroker();
      throw sdkError(error, redact);
    }
    const events = [];
    const state = {
      sessionId: launchedSessionId,
      text: '',
      usage: null,
      completed: false,
      messageStarted: false,
    };
    let outputBytes = 0;
    let stdoutBuffer = '';
    let stderrTail = '';
    let forcedError = null;

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(executable, prepared.args, {
          cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        preparing = false;
        prepared.cleanup?.();
        releaseBroker();
        reject(sdkError(error, redact));
        return;
      }
      active = child;
      preparing = false;
      const emit = event => {
        if (!event) return;
        if (events.length < MAX_EVENTS) events.push(event);
        runOptions.onEvent?.(event);
        if (event.type === 'turn.failed' && !forcedError) {
          forcedError = new CliSdkError(event.message || `The ${adapter.label} turn failed.`, 'turn_failed', 502);
        }
      };
      announce = emit;
      emit({ type: 'run.started', provider, sessionId: launchedSessionId });

      let killTimer = null;
      const fail = error => {
        if (!forcedError) forcedError = sdkError(error, redact);
        stopTree(child);
        if (!killTimer) {
          killTimer = setTimeout(() => stopTree(child, 'SIGKILL'), 2_000);
          killTimer.unref?.();
        }
      };
      activeCancel = () => fail(new CliSdkError('The CLI run was cancelled.', 'cancelled', 499));
      const parseLine = line => {
        if (!line.trim()) return;
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          fail(new CliSdkError('A CLI event exceeded its size limit.', 'output_too_large', 502));
          return;
        }
        let raw;
        try { raw = JSON.parse(line); }
        catch {
          if (adapter.plainText?.(line, state, emit, redact) === true) return;
          fail(new CliSdkError(`${adapter.label} CLI emitted invalid JSON.`, 'bad_response', 502));
          return;
        }
        try { adapter.normalize(raw, state, emit, redact); }
        catch (error) { fail(error); }
      };
      const timer = setTimeout(() => fail(new CliSdkError('The CLI run timed out.', 'timeout', 504)), timeoutMs);
      const abort = () => fail(new CliSdkError('The CLI run was cancelled.', 'cancelled', 499));
      if (runOptions.signal?.aborted) abort();
      else runOptions.signal?.addEventListener('abort', abort, { once: true });
      child.once('error', error => fail(new CliSdkError(`The CLI could not start: ${redact(error.message)}`, 'cli_unavailable', 503)));
      child.stdout.on('data', chunk => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          fail(new CliSdkError('CLI output exceeded its limit.', 'output_too_large', 502));
          return;
        }
        stdoutBuffer += chunk.toString('utf8');
        let boundary;
        while ((boundary = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, boundary);
          stdoutBuffer = stdoutBuffer.slice(boundary + 1);
          parseLine(line);
        }
      });
      child.stderr.on('data', chunk => {
        outputBytes += chunk.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          fail(new CliSdkError('CLI output exceeded its limit.', 'output_too_large', 502));
          return;
        }
        const clean = redact(chunk.toString('utf8'));
        stderrTail = `${stderrTail}${clean}`.slice(-16 * 1024);
        adapter.stderr?.(clean, state);
      });
      child.once('close', code => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        runOptions.signal?.removeEventListener('abort', abort);
        active = null;
        activeCancel = null;
        prepared.cleanup?.();
        announce = null;
        releaseBroker();
        if (stdoutBuffer && !forcedError) parseLine(stdoutBuffer);
        if (persistSession && state.sessionId) currentSessionId = state.sessionId;
        if (!forcedError && code === 0) {
          try { adapter.finish?.(state, emit); }
          catch (error) { forcedError = sdkError(error, redact); }
        }
        if (forcedError) { reject(forcedError); return; }
        if (code !== 0) {
          const classified = adapter.exitError?.(code, stderrTail, state.sessionId || resumedSessionId);
          reject(classified ? sdkError(classified, redact)
            : new CliSdkError(`${adapter.label} CLI exited with code ${code}.${stderrTail ? `\n${stderrTail}` : ''}`, 'cli_failed', 502));
          return;
        }
        if (!state.completed) {
          reject(new CliSdkError('The CLI stream ended before turn completion.', 'incomplete_stream', 502));
          return;
        }
        if (persistSession && !state.sessionId) {
          reject(new CliSdkError(`${adapter.label} did not return a resumable session ID.`, 'incomplete_session', 502));
          return;
        }
        emit({ type: 'run.finished', provider, sessionId: state.sessionId });
        resolve({
          provider,
          sessionId: state.sessionId,
          session: {
            id: state.sessionId,
            persistent: persistSession,
            resumed: resumedSessionId !== null,
          },
          text: state.text,
          usage: state.usage,
          events,
        });
      });
      child.stdin.on('error', error => fail(error));
      child.stdin.end(prepared.stdin);
    });
  };

  const cancel = () => {
    if (preparationController) {
      preparationController.abort();
      return true;
    }
    if (!active || !activeCancel) return false;
    activeCancel();
    return true;
  };

  const session = () => Object.freeze({ persistent: persistSession, sessionId: currentSessionId });

  /** Kill switch: refuse every further computer action, stop the driver and cancel the run. */
  const stopComputer = () => {
    const broker = activeBroker;
    if (!broker) return false;
    void broker.stop();
    activeBroker = null;
    cancel();
    return true;
  };

  return Object.freeze({ provider, status, session, run, cancel, stopComputer });
}

export default { createCliAgent, listCliProviders, CLI_PROVIDERS, CliSdkError };
