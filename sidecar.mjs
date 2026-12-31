#!/usr/bin/env node
import readline from 'node:readline';
import { createCliAgent, CliSdkError } from './index.mjs';
import { cuaDriverStatus } from './computer-install.mjs';
import { AUTH_PROVIDERS, createCliAuth } from './auth.mjs';

const MAX_REQUEST_BYTES = 320 * 1024;
const provider = process.env.MINIAPP_CLI_PROVIDER || 'codex';
const cwd = process.env.MINIAPP_CLI_CWD;
const sandbox = process.env.MINIAPP_CLI_SANDBOX || 'read-only';
const persistSession = process.env.MINIAPP_CLI_PERSIST_SESSION === undefined
  ? undefined
  : process.env.MINIAPP_CLI_PERSIST_SESSION === '1';
const sessionId = process.env.MINIAPP_CLI_SESSION_ID || undefined;
const credentialDir = process.env.MINIAPP_CLI_CREDENTIAL_DIR || undefined;
// Computer control is granted by the native host through the environment only,
// exactly like the folder and sandbox. A page can lower it (computerStop) but
// can never raise it.
const computerEnvironment = process.env.MINIAPP_CLI_COMPUTER_USE;
const computerDataDir = process.env.MINIAPP_CLI_COMPUTER_DATA_DIR;
let agent = null;
let startupError = null;
let auth = null;
const ready = (async () => {
  try {
    let computerUse;
    if (computerEnvironment) {
      let grant;
      try { grant = JSON.parse(computerEnvironment); }
      catch { throw new CliSdkError('MINIAPP_CLI_COMPUTER_USE is not valid JSON.', 'invalid_request', 400); }
      const driver = await cuaDriverStatus({ dataDir: computerDataDir });
      if (!driver.installed) throw new CliSdkError('The computer-control driver is not installed.', 'driver_not_installed', 409);
      computerUse = { apps: grant.apps, mutation: grant.mutation === true, dataDir: computerDataDir, install: driver.install };
    }
    agent = createCliAgent({ provider, cwd, sandbox, persistSession, sessionId, credentialDir, ...(computerUse ? { computerUse } : {}) });
  } catch (error) { startupError = error; }
})();

const active = new Map();
const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const failure = error => ({
  message: error?.message || 'The CLI sidecar failed.',
  code: error?.code || 'cli_error',
  status: error?.status || 500,
});

async function handle(request) {
  await ready;
  const id = typeof request?.id === 'string' && request.id.length <= 128 ? request.id : null;
  if (!id || typeof request.method !== 'string' || !request.params || typeof request.params !== 'object' || Array.isArray(request.params)) {
    return write({ id, ok: false, error: failure(new CliSdkError('Invalid sidecar request.', 'invalid_request', 400)) });
  }
  if (request.method === 'status') {
    if (startupError) return write({ id, ok: true, result: { provider, available: false, error: failure(startupError) } });
    try { return write({ id, ok: true, result: await agent.status() }); }
    catch (error) { return write({ id, ok: false, error: failure(error) }); }
  }
  if (request.method === 'computerStop') {
    return write({ id, ok: true, result: { stopped: !!agent?.stopComputer?.() } });
  }
  if (request.method === 'cancel') {
    const target = typeof request.params.requestId === 'string' ? request.params.requestId : '';
    const controller = active.get(target);
    if (controller) controller.abort();
    return write({ id, ok: true, result: { cancelled: !!controller } });
  }
  // Sign-in works even when the agent could not start (for example signed out).
  if (request.method.startsWith('auth.')) return handleAuth(id, request);
  if (request.method !== 'run') return write({ id, ok: false, error: failure(new CliSdkError('Unknown sidecar method.', 'method_not_found', 404)) });
  if (startupError) return write({ id, ok: false, error: failure(startupError) });
  if (Object.keys(request.params).some(key => !['prompt', 'model'].includes(key))) {
    return write({ id, ok: false, error: failure(new CliSdkError('Run request contains a native-only field.', 'invalid_request', 400)) });
  }
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const result = await agent.run(request.params, {
      signal: controller.signal,
      onEvent: event => write({ id, type: 'event', event }),
    });
    write({ id, ok: true, result });
  } catch (error) {
    write({ id, ok: false, error: failure(error) });
  } finally { active.delete(id); }
}

async function handleAuth(id, { method, params }) {
  try {
    if (!AUTH_PROVIDERS.includes(provider)) throw new CliSdkError(`Sign-in is not available for ${provider}.`, 'provider_unsupported', 409);
    // A host that opens `auth.url` itself (Tauri) sets MINIAPP_CLI_OPEN_BROWSER=0.
    auth ||= createCliAuth({ provider, credentialDir, ...(process.env.MINIAPP_CLI_OPEN_BROWSER === '0' ? { openUrl: () => {} } : {}) });
    let result;
    if (method === 'auth.status') result = await auth.status();
    else if (method === 'auth.code') result = { submitted: auth.submitCode(params.code) };
    else if (method === 'auth.cancel') result = { cancelled: auth.cancel() };
    else if (method === 'auth.login') result = await auth.login({ force: params.force === true, onUpdate: event => write({ id, type: 'event', event }) });
    else throw new CliSdkError('Unknown sidecar method.', 'method_not_found', 404);
    write({ id, ok: true, result });
  } catch (error) { write({ id, ok: false, error: failure(error) }); }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  if (!line || Buffer.byteLength(line) > MAX_REQUEST_BYTES) return write({ id: null, ok: false, error: failure(new CliSdkError('Sidecar request exceeds its limit.', 'invalid_request', 400)) });
  let request;
  try { request = JSON.parse(line); }
  catch { return write({ id: null, ok: false, error: failure(new CliSdkError('Invalid sidecar JSON.', 'invalid_json', 400)) }); }
  void handle(request);
});
input.on('close', () => { auth?.cancel(); for (const controller of active.values()) controller.abort(); });
