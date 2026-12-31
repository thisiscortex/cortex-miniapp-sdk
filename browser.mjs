export class MiniAppCliError extends Error {
  constructor(message, code = 'cli_error', status = 500) {
    super(message);
    this.name = 'MiniAppCliError';
    this.code = code;
    this.status = status;
  }
}

function runInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MiniAppCliError('CLI input is invalid.', 'invalid_request', 400);
  const keys = Object.keys(value);
  if (keys.some(key => !['prompt', 'model'].includes(key))) throw new MiniAppCliError('CLI input contains a native-only field.', 'invalid_request', 400);
  if (typeof value.prompt !== 'string' || !value.prompt.trim()) throw new MiniAppCliError('Prompt is required.', 'invalid_request', 400);
  return { prompt: value.prompt, ...(typeof value.model === 'string' ? { model: value.model } : {}) };
}

/**
 * Connect a page to the app-owned preload/Tauri transport. The transport owns
 * process identity and IPC; this module has no Node or Cortex dependency.
 */
export function connectCli(transport = globalThis.miniAppCli) {
  if (!transport || typeof transport.request !== 'function') return null;
  const request = async (method, params, options = {}) => {
    try { return await transport.request(method, params, options); }
    catch (error) {
      if (error instanceof MiniAppCliError) throw error;
      throw new MiniAppCliError(error?.message || 'The native CLI bridge failed.', error?.code || 'bridge_error', error?.status || 502);
    }
  };
  return Object.freeze({
    status: () => request('status', {}),
    run: (input, options = {}) => request('run', runInput(input), options),
    cancel: requestId => request('cancel', { requestId }),
    /** Lowers authority only: stops any computer control that is running. It can never grant any. */
    stopComputer: () => request('computerStop', {}),
    /** Sign-in of the provider the host fixed. `onEvent` receives `auth.url`. */
    auth: Object.freeze({
      status: () => request('auth.status', {}),
      login: ({ force, ...options } = {}) => request('auth.login', force === true ? { force: true } : {}, options),
      submitCode: code => request('auth.code', { code }),
      cancel: () => request('auth.cancel', {}),
    }),
  });
}

export default { connectCli, MiniAppCliError };
