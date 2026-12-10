// Public, native-only entry point: `@cortex/miniapp-cli-sdk/computer-use`.
// Install the pinned driver, read its permission state and list running apps.
// Granting the AI control of those apps happens only through
// `createCliAgent({ computerUse })` in the host process.
import { execFile } from 'node:child_process';
import { currentCuaTarget, cuaDriverStatus, ensureCuaDriver, removeCuaDriver, ComputerInstallError } from './computer-install.mjs';
import { checkComputerPermissions, listRunningApps, ComputerDriverError } from './computer-driver.mjs';

const SETTINGS_URLS = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  'screen-recording': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
};

/** Opens the matching OS settings pane. A no-op where the OS has no such pane. */
export function openComputerPermissionSettings(kind) {
  const url = SETTINGS_URLS[kind];
  if (!url) return Promise.reject(new TypeError('kind must be "accessibility" or "screen-recording".'));
  if (process.platform !== 'darwin') return Promise.resolve();
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', [url], (error) => (error ? reject(error) : resolve()));
  });
}

export {
  currentCuaTarget, cuaDriverStatus, ensureCuaDriver, removeCuaDriver,
  checkComputerPermissions, listRunningApps, ComputerInstallError, ComputerDriverError,
};

export default {
  cuaDriverStatus, ensureCuaDriver, removeCuaDriver, checkComputerPermissions, listRunningApps, openComputerPermissionSettings,
};
