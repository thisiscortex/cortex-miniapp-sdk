export type CliProvider = 'codex' | 'claude' | 'meta' | 'antigravity' | 'grok' | 'kimi';
export type CliSandbox = 'read-only' | 'workspace-write';

export interface CliProviderCapabilities {
  sandboxes: readonly CliSandbox[];
  streaming: boolean;
  /** True only when the CLI can avoid provider-owned session persistence. */
  ephemeral: boolean;
  /** True when the SDK can create and resume provider-owned sessions. */
  persistentSessions: boolean;
  /** True when the provider can be granted computer control (Codex and Claude). */
  computerUse: boolean;
}

export interface CliProviderDescriptor extends CliProviderCapabilities {
  id: CliProvider;
  label: string;
  executable: string;
}

export declare const CLI_PROVIDERS: readonly CliProvider[];
export declare function listCliProviders(): CliProviderDescriptor[];

export declare class CliSdkError extends Error {
  readonly code: string;
  readonly status: number;
}

export interface CliEvent {
  type: 'run.started' | 'session.started' | 'turn.started' | 'message.started' | 'message.delta' | 'message.completed' |
    'tool.started' | 'tool.completed' | 'turn.completed' | 'turn.failed' | 'provider.event' | 'run.finished' |
    /** Arg-free: the action name and whether it succeeded, never text, coordinates or images. */
    'computer.action';
  provider?: CliProvider;
  sessionId?: string | null;
  text?: string;
  usage?: Record<string, unknown> | null;
  tool?: { kind: string };
  name?: string;
  message?: string;
  action?: string;
  ok?: boolean;
}

export interface CliRunResult {
  provider: CliProvider;
  sessionId: string | null;
  session: { id: string | null; persistent: boolean; resumed: boolean };
  text: string;
  usage: Record<string, unknown> | null;
  events: CliEvent[];
}

export interface ComputerUseApp {
  /** Exactly one of bundleId (macOS) or executable (absolute path). */
  bundleId?: string;
  executable?: string;
  name?: string;
}

export interface ComputerActionRecord { ts: string; action: string; app?: string; ok: boolean; code?: string }

/** Advanced: supplies the driver instead of an `install` (Cortex's hosted preview). */
export interface DriverTransport {
  start(context: { apps: ComputerUseApp[]; mutation: boolean }): Promise<{ pids?: number[]; appNames?: string[]; bounded?: boolean } | void>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  stop(): Promise<void>;
}

/** Native host only. Never accept any part of this from renderer or model input. */
export interface ComputerUseGrant {
  /** Exactly one of install or transport. */
  install?: import('./computer-use.js').CuaDriverInstall;
  transport?: DriverTransport;
  /** 1 to 16 apps. They must already be running. */
  apps: ComputerUseApp[];
  /** false = list and capture only; the click/type/key/scroll/drag actions do not exist. */
  mutation: boolean;
  /** Absolute folder that contains the install; audit.jsonl is written under it. */
  dataDir: string;
  /** Asked once per run before the first mutating action. Return true to allow. */
  confirmMutation?: (details: { apps: string[]; action: string }) => Promise<boolean>;
  onAction?: (record: ComputerActionRecord) => void;
  /** Drive the native "AI is controlling" indicator. */
  onActiveChange?: (active: boolean) => void;
  nodeExecutable?: string;
}

export interface CreateCliAgentOptions {
  provider?: CliProvider;
  cwd: string;
  sandbox?: CliSandbox;
  timeoutMs?: number;
  /** Persist the provider transcript and automatically resume it on later run() calls. */
  persistSession?: boolean;
  /** Process-side only. Resume this provider-owned session on the first run. */
  sessionId?: string;
  /** @deprecated Prefer persistSession. `false` is equivalent to persistSession:true. */
  ephemeral?: boolean;
  ignoreUserConfig?: boolean;
  /** Claude only, process-side: the app's own login store (see createCliAuth). */
  credentialDir?: string;
  /** Process-side only. Never accept this value from renderer input. */
  executable?: string;
  /** Test/native-host override. Renderer input must never become environment. */
  environment?: Record<string, string | undefined>;
  /** Process-side only; supported by Codex and Claude. */
  computerUse?: ComputerUseGrant;
}

export declare function createCliAgent(options: CreateCliAgentOptions): {
  readonly provider: CliProvider;
  status(): Promise<{
    provider: CliProvider;
    available: true;
    version: string;
    capabilities: CliProviderCapabilities;
    session: { persistent: boolean; sessionId: string | null };
    computerUse: { enabled: boolean; mutation: boolean; apps: string[]; bounded: boolean; driverVersion?: string } | null;
  }>;
  session(): { persistent: boolean; sessionId: string | null };
  run(input: { prompt: string; model?: string }, options?: { signal?: AbortSignal; onEvent?: (event: CliEvent) => void }): Promise<CliRunResult>;
  cancel(): boolean;
  /** Kill switch: refuses further computer actions, ends the driver and cancels the run. */
  stopComputer(): boolean;
};
