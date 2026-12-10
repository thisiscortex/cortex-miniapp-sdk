export type CuaTargetId = 'darwin-arm64' | 'darwin-x64' | 'win32-x64' | 'win32-arm64' | 'linux-x64';

/** A verified, activated driver install. Pass it to createCliAgent({ computerUse }). */
export interface CuaDriverInstall {
  readonly descriptorId: string;
  readonly target: CuaTargetId;
  /** Real path inside `<dataDir>/computer-use`. */
  readonly root: string;
  /** The binary that is launched. */
  readonly executable: string;
  readonly version: string;
  readonly sha256: string;
}

export interface CuaDriverStatus {
  supported: boolean;
  reason?: 'platform_unqualified' | 'os_too_old';
  installed: boolean;
  install?: CuaDriverInstall;
  /** The pinned runtime changed since the active install was made. */
  update: boolean;
  estimatedDownloadBytes: number;
}

export interface CuaInstallProgress {
  phase: 'download' | 'verify' | 'extract' | 'sign-check' | 'probe' | 'activate';
  bytes?: number;
  total?: number;
}

export declare function currentCuaTarget(): CuaTargetId | null;
export declare function cuaDriverStatus(options: { dataDir: string }): Promise<CuaDriverStatus>;
export declare function ensureCuaDriver(options: {
  dataDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: CuaInstallProgress) => void;
}): Promise<CuaDriverInstall>;
export declare function removeCuaDriver(options: { dataDir: string }): Promise<void>;

export interface ComputerPermissions {
  platform: string;
  /** `null` where the OS has no such permission. */
  accessibility: boolean | null;
  screenRecording: boolean | null;
  ready: boolean;
}
/** Reads the permission state the driver sees as a direct child of this process. */
export declare function checkComputerPermissions(options: { install: CuaDriverInstall; prompt?: boolean }): Promise<ComputerPermissions>;
/** Opens the matching OS settings pane (macOS); a no-op elsewhere. */
export declare function openComputerPermissionSettings(kind: 'accessibility' | 'screen-recording'): Promise<void>;
export declare function listRunningApps(options: { install: CuaDriverInstall }): Promise<Array<{ name: string; bundleId?: string; executable?: string; pid: number }>>;

export declare class ComputerInstallError extends Error { readonly code: string; readonly status: number; }
export declare class ComputerDriverError extends Error { readonly code: string; readonly status: number; }
