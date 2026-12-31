import type { CliEvent, CliProvider, CliProviderCapabilities, CliRunResult } from './index.mjs';

import type { CliAuthStatus, CliAuthUpdate } from './auth.mjs';

export declare class MiniAppCliError extends Error {
  readonly code: string;
  readonly status: number;
}

export interface MiniAppCliTransport {
  request(method: 'status' | 'run' | 'cancel' | 'computerStop' |
    'auth.status' | 'auth.login' | 'auth.code' | 'auth.cancel', params: Record<string, unknown>, options?: {
    signal?: AbortSignal;
    onEvent?: (event: CliEvent | CliAuthUpdate) => void;
  }): Promise<unknown>;
}

export declare function connectCli(transport?: MiniAppCliTransport): null | {
  status(): Promise<{
    provider: CliProvider;
    available: boolean;
    version?: string;
    capabilities?: CliProviderCapabilities;
    session?: { persistent: boolean; sessionId: string | null };
  }>;
  run(input: { prompt: string; model?: string }, options?: { signal?: AbortSignal; onEvent?: (event: CliEvent) => void }): Promise<CliRunResult>;
  cancel(requestId: string): Promise<unknown>;
  /** Kill switch for a host-granted computer-use run. It can only lower authority. */
  stopComputer(): Promise<unknown>;
  auth: {
    status(): Promise<CliAuthStatus>;
    login(options?: { force?: boolean; signal?: AbortSignal; onEvent?: (update: CliAuthUpdate) => void }): Promise<CliAuthStatus>;
    submitCode(code: string): Promise<{ submitted: boolean }>;
    cancel(): Promise<{ cancelled: boolean }>;
  };
};
