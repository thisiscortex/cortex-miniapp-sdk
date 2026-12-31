export type CliAuthProvider = 'claude' | 'codex';
export declare const AUTH_PROVIDERS: readonly CliAuthProvider[];

export interface CliAuthStatus {
  provider: CliAuthProvider;
  installed: boolean;
  loggedIn: boolean;
  method: string | null;
  email: string | null;
  plan: string | null;
}

export type CliAuthUpdate =
  | {
    type: 'auth.url';
    provider: CliAuthProvider;
    /** Already opened in the browser; show it as a fallback link. */
    url: string;
    /** Claude: offer a field for the code its page may show. */
    acceptsCode: boolean;
    /** Codex device-code flow: the user types this on the page. */
    deviceCode?: string;
  }
  /** What the CLI answered to a submitted code; the sign-in is still open. */
  | { type: 'auth.message'; provider: CliAuthProvider; message: string };

/** Native host only. Never accept any option from renderer or model input. */
export interface CreateCliAuthOptions {
  provider?: CliAuthProvider;
  /** Claude only: the app's own login store. Pass the same value to createCliAgent. */
  credentialDir?: string;
  executable?: string;
  environment?: Record<string, string | undefined>;
  /** Defaults to the system browser. */
  openUrl?: (url: string) => unknown;
}

export declare function createCliAuth(options?: CreateCliAuthOptions): {
  readonly provider: CliAuthProvider;
  status(): Promise<CliAuthStatus>;
  login(options?: {
    /** Codex only. Default: browser, falling back to the device code. */
    method?: 'browser' | 'deviceCode';
    /** Replace an existing login. */
    force?: boolean;
    signal?: AbortSignal;
    timeoutMs?: number;
    onUpdate?: (update: CliAuthUpdate) => void;
  }): Promise<CliAuthStatus>;
  submitCode(code: string): boolean;
  cancel(): boolean;
};

export interface CliAuthSnapshot {
  signingIn: boolean;
  url: string | null;
  deviceCode: string | null;
  acceptsCode: boolean;
  message: string | null;
  /** Why the last sign-in failed; null after a cancel. */
  error: string | null;
}

/** A background sign-in for hosts that poll, such as a local web page. */
export declare function createCliAuthSession(
  auth: ReturnType<typeof createCliAuth>,
  options?: { onSettled?: () => unknown },
): {
  start(options?: { method?: 'browser' | 'deviceCode'; force?: boolean; timeoutMs?: number }): CliAuthSnapshot;
  snapshot(): CliAuthSnapshot;
  submitCode(code: string): boolean;
  cancel(): boolean;
  done(): Promise<void>;
};
