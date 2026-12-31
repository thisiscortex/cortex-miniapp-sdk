// Sign-in for a standalone app: the provider CLI performs the whole OAuth
// exchange and stores the credential. The SDK never reads or writes a token.
// Process-side only (Electron main, sidecar, worker) — never a renderer.
import os from 'node:os';
import { spawn } from 'node:child_process';
import { providerAdapter } from './provider-adapters.mjs';
import { childEnvironment, CliSdkError, credentialEnvironment, locateCli, redactor, spawnCli, stopTree } from './cli-env.mjs';

export const AUTH_PROVIDERS = Object.freeze(['claude', 'codex']);

const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
const STATUS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 64 * 1024;
// A sign-in URL comes from a child process: only these HTTPS hosts reach a browser.
const SIGN_IN_HOSTS = {
  claude: ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com'],
  codex: ['auth.openai.com'],
};

function trustedUrl(provider, raw) {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && SIGN_IN_HOSTS[provider].includes(url.hostname) ? url.href : null;
  } catch { return null; }
}

function openInSystemBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['/usr/bin/open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, detached: true });
  child.on('error', () => { /* the app still shows the URL */ });
  child.unref();
}

/** A minimal `codex app-server` JSON-RPC client over stdio. */
function appServer(executable, env, onNotification) {
  const child = spawnCli(executable, ['app-server'], {
    cwd: os.tmpdir(), env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  let buffer = '';
  let nextId = 0;
  let closed = false;
  let onClose = () => {};
  const shut = () => {
    if (closed) return;
    closed = true;
    for (const { reject } of pending.values()) reject(new CliSdkError('Codex exited before answering.', 'auth_failed', 502));
    pending.clear();
    onClose();
  };
  child.on('error', shut);
  child.on('close', shut);
  child.stdin.on('error', shut);
  child.stdout.on('data', chunk => {
    buffer += chunk.toString('utf8');
    if (buffer.length > MAX_OUTPUT * 16) { stopTree(child); return; }
    let boundary;
    while ((boundary = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.method && message.id === undefined) { onNotification?.(message.method, message.params || {}); continue; }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      if (message.error) waiter.reject(new CliSdkError(String(message.error.message || 'Codex refused the request.'), 'auth_failed', 502));
      else waiter.resolve(message.result);
    }
  });
  const send = message => { if (!closed) child.stdin.write(`${JSON.stringify(message)}\n`); };
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) { reject(new CliSdkError('Codex is not running.', 'auth_failed', 502)); return; }
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new CliSdkError('Codex did not answer in time.', 'timeout', 504));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    send({ id, method, params });
  });
  return {
    request,
    set onClose(listener) { onClose = listener; },
    async initialize() {
      await request('initialize', { clientInfo: { name: 'miniapp-cli-sdk', title: 'Mini App CLI SDK', version: '0.7.0' } });
      send({ method: 'initialized' });
    },
    close() { stopTree(child); },
  };
}

function claudeStatus(executable, env, redact) {
  return new Promise((resolve, reject) => {
    const child = spawnCli(executable, ['auth', 'status'], {
      cwd: os.tmpdir(), env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stopTree(child);
      reject(new CliSdkError('The Claude login check timed out.', 'timeout', 504));
    }, STATUS_TIMEOUT_MS);
    child.stdout.on('data', chunk => { if (stdout.length < MAX_OUTPUT) stdout += chunk; });
    child.stderr.on('data', chunk => { if (stderr.length < MAX_OUTPUT) stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(new CliSdkError(redact(error.message), 'cli_unavailable', 503)); });
    child.once('close', () => {
      clearTimeout(timer);
      // Signed out exits 1 and still prints the JSON.
      let data;
      try { data = JSON.parse(stdout); }
      catch { reject(new CliSdkError(`Claude did not report its login status. ${redact(stderr).slice(-500)}`.trim(), 'auth_unknown', 502)); return; }
      resolve({
        loggedIn: data.loggedIn === true,
        method: data.loggedIn === true ? String(data.authMethod || 'unknown') : null,
        email: typeof data.email === 'string' ? data.email : null,
        plan: typeof data.subscriptionType === 'string' ? data.subscriptionType : null,
      });
    });
  });
}

async function codexStatus(executable, env) {
  const server = appServer(executable, env);
  try {
    await server.initialize();
    const result = await server.request('account/read', { refreshToken: false });
    const account = result?.account || null;
    return {
      loggedIn: !!account || result?.requiresOpenaiAuth === false,
      method: account?.type || null,
      email: typeof account?.email === 'string' ? account.email : null,
      plan: typeof account?.planType === 'string' ? account.planType : null,
    };
  } finally { server.close(); }
}

/**
 * Sign-in for one provider. `login()` resolves with the new status once the CLI
 * has stored the credential.
 */
export function createCliAuth(options = {}) {
  const provider = options.provider || 'codex';
  if (!AUTH_PROVIDERS.includes(provider)) {
    throw new CliSdkError(`Sign-in is not available for ${provider}.`, 'provider_unsupported', 409);
  }
  const adapter = providerAdapter(provider);
  const openUrl = options.openUrl || openInSystemBrowser;
  // Found on demand, so status() can report "not installed" and recover once it is.
  const locate = () => {
    const { baseEnv, executable } = locateCli(adapter, options);
    const env = { ...childEnvironment(baseEnv), ...credentialEnvironment(provider, options.credentialDir), NO_COLOR: '1' };
    return { executable, env, redact: redactor(baseEnv.HOME) };
  };
  let active = null;

  const status = async () => {
    let cli;
    try { cli = locate(); }
    catch (error) {
      if (error.code !== 'cli_unavailable') throw error;
      return { provider, installed: false, loggedIn: false, method: null, email: null, plan: null };
    }
    const account = provider === 'claude'
      ? await claudeStatus(cli.executable, cli.env, cli.redact)
      : await codexStatus(cli.executable, cli.env);
    return { provider, installed: true, ...account };
  };

  const announce = async (flow, onUpdate, raw, extra) => {
    const url = trustedUrl(provider, raw);
    if (!url) throw new CliSdkError(`${adapter.label} returned an unexpected sign-in URL.`, 'auth_failed', 502);
    if (flow.cancelled) return;
    onUpdate?.({ type: 'auth.url', provider, url, ...extra });
    try { await openUrl(url); }
    catch { /* the app still shows the URL */ }
  };

  const loginClaude = (flow, cli, onUpdate) => new Promise((resolve, reject) => {
    const child = spawnCli(cli.executable, ['auth', 'login'], {
      cwd: os.tmpdir(), shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      // This SDK opens the URL itself, so the CLI's own opener is silenced.
      env: { ...cli.env, BROWSER: process.platform === 'win32' ? 'cmd /c exit 0' : '/usr/bin/true' },
    });
    let output = '';
    let announced = false;
    let codeSent = false;
    const read = chunk => {
      output = `${output}${chunk}`.slice(-MAX_OUTPUT);
      // A truncated code is only answered with a line of text, and the CLI keeps waiting.
      const reply = codeSent ? cli.redact(String(chunk)).replace(/https?:\/\/\S+/g, '<url>').trim().slice(-300) : '';
      if (reply) onUpdate?.({ type: 'auth.message', provider, message: reply });
      if (announced) return;
      // Wait for a delimiter so a chunk ending mid-URL is never used.
      const match = output.match(/https:\/\/[^\s\x00-\x1f\x7f"'<>]+(?=[\s\x07\x1b"'<>])/);
      if (!match) return;
      announced = true;
      announce(flow, onUpdate, match[0], { acceptsCode: true }).catch(error => { flow.fail(error); });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.stdin.on('error', () => { /* the close handler reports the outcome */ });
    flow.stop = () => stopTree(child);
    flow.submitCode = code => { codeSent = true; child.stdin.write(`${code}\n`); };
    child.once('error', error => reject(new CliSdkError(cli.redact(error.message), 'cli_unavailable', 503)));
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new CliSdkError(`Claude sign-in failed. ${cli.redact(output.split('\n').filter(Boolean).slice(-2).join(' ')).replace(/https:\/\/\S+/g, '<url>')}`.trim(), 'auth_failed', 502));
    });
  });

  const loginCodex = async (flow, cli, onUpdate, method) => {
    let loginId = null;
    let settle;
    const completed = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    completed.catch(() => {});
    const server = appServer(cli.executable, cli.env, (name, params) => {
      if (name !== 'account/login/completed' || (params.loginId && loginId && params.loginId !== loginId)) return;
      if (params.success) settle.resolve();
      else settle.reject(new CliSdkError(String(params.error || 'Codex sign-in failed.'), 'auth_failed', 502));
    });
    server.onClose = () => settle.reject(new CliSdkError('Codex sign-in stopped.', 'auth_failed', 502));
    flow.stop = () => {
      const close = () => server.close();
      if (loginId) server.request('account/login/cancel', { loginId }).then(close, close);
      else close();
      settle.reject(new CliSdkError('Sign-in was cancelled.', 'cancelled', 499));
    };
    const start = type => server.request('account/login/start', { type });
    try {
      await server.initialize();
      let result;
      let device = method === 'deviceCode';
      try { result = await start(device ? 'chatgptDeviceCode' : 'chatgpt'); }
      catch (error) {
        // The browser flow needs localhost:1455; the device code has no listener.
        if (method !== undefined) throw error;
        device = true;
        result = await start('chatgptDeviceCode');
      }
      loginId = result?.loginId || null;
      await announce(flow, onUpdate, device ? result?.verificationUrl : result?.authUrl,
        device ? { acceptsCode: false, deviceCode: String(result?.userCode || '') } : { acceptsCode: false });
      await completed;
    } finally { server.close(); }
  };

  /**
   * A signed-in account is returned as is: signing in again replaces the stored
   * login, so it needs `force: true`.
   */
  const login = async ({ method, force = false, signal, timeoutMs = LOGIN_TIMEOUT_MS, onUpdate } = {}) => {
    if (method !== undefined && (provider !== 'codex' || !['browser', 'deviceCode'].includes(method))) {
      throw new CliSdkError('The sign-in method is invalid.', 'invalid_request', 400);
    }
    if (active) throw new CliSdkError('A sign-in is already running.', 'busy', 409);
    const flow = { cancelled: false, error: null, stop: null, submitCode: null };
    flow.fail = error => {
      flow.error ||= error;
      flow.cancelled = true;
      flow.stop?.();
    };
    active = flow;
    const abort = () => flow.fail(new CliSdkError('Sign-in was cancelled.', 'cancelled', 499));
    const timer = setTimeout(() => flow.fail(new CliSdkError('Sign-in timed out.', 'timeout', 504)), timeoutMs);
    timer.unref?.();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    try {
      const current = await status();
      if (flow.error) throw flow.error;
      if (!current.installed) throw new CliSdkError(`${adapter.label} CLI is not installed or is not on PATH.`, 'cli_unavailable', 503);
      if (current.loggedIn && !force) return current;
      const cli = locate();
      try {
        if (provider === 'claude') await loginClaude(flow, cli, onUpdate);
        else await loginCodex(flow, cli, onUpdate, method);
      } catch (error) { throw flow.error || error; }
      if (flow.error) throw flow.error;
      const next = await status();
      if (!next.loggedIn) throw new CliSdkError(`${adapter.label} finished but is still signed out.`, 'auth_failed', 502);
      return next;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      active = null;
    }
  };

  /** The code Claude's page shows when it cannot redirect back to this computer. */
  const submitCode = code => {
    if (typeof code !== 'string' || !code.trim() || code.length > 4096 || /[\0\r\n]/.test(code.trim())) {
      throw new CliSdkError('The sign-in code is invalid.', 'invalid_request', 400);
    }
    if (!active?.submitCode) return false;
    active.submitCode(code.trim());
    return true;
  };

  const cancel = () => {
    if (!active) return false;
    active.fail(new CliSdkError('Sign-in was cancelled.', 'cancelled', 499));
    return true;
  };

  return Object.freeze({ provider, status, login, submitCode, cancel });
}

/**
 * A sign-in that runs in the background, for hosts whose UI asks how it is going
 * instead of holding a call open (a local web page over HTTP, for example).
 */
export function createCliAuthSession(auth, { onSettled } = {}) {
  let pending = null;
  let update = {};
  let error = null;
  const snapshot = () => ({
    signingIn: Boolean(pending),
    url: update.url ?? null,
    deviceCode: update.deviceCode ?? null,
    acceptsCode: update.acceptsCode ?? false,
    message: update.message ?? null,
    error,
  });
  /** Starts a sign-in unless one is running, and returns at once. */
  const start = (options = {}) => {
    if (pending) return snapshot();
    error = null;
    update = {};
    pending = auth.login({ ...options, onUpdate: next => { update = { ...update, ...next }; } })
      .catch(failure => { if (failure.code !== 'cancelled') error = failure.message; })
      // Still "signing in" until the host has caught up, so a poll never sees a
      // finished sign-in next to the old signed-out state.
      .then(() => onSettled?.())
      .catch(() => { /* the host's follow-up must not become an unhandled rejection */ })
      .then(() => {
        pending = null;
        update = {};
      });
    return snapshot();
  };
  return Object.freeze({
    start,
    snapshot,
    submitCode: code => auth.submitCode(code),
    cancel: () => auth.cancel(),
    /** Resolves once the running sign-in and its follow-up are over. */
    done: () => pending || Promise.resolve(),
  });
}

export default { createCliAuth, createCliAuthSession, AUTH_PROVIDERS };
