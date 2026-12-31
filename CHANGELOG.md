# Changelog

Versions follow semver (0.x: a minor bump may break; the CHANGELOG says so).
A published tag is immutable. Cortex pins exactly one tag.

## 0.7.0

For apps that serve their UI over HTTP (additive).

- `createCliAuthSession(auth, { onSettled })`: a sign-in that runs in the
  background and is polled with `snapshot()`.
- `scripts/vendor-auth.mjs`: copies the sign-in code, with a digest stamp, into an
  app that ships without `node_modules`.

## 0.6.0

Sign-in for standalone apps (additive; no existing export or event changed).

- `@cortex/miniapp-cli-sdk/auth`: `createCliAuth({ provider: 'claude' | 'codex' })`
  with `status()`, `login()`, `submitCode()` and `cancel()`. The provider CLI does
  the OAuth exchange and keeps the credential; the SDK never touches a token.
- `credentialDir` (Claude) on `createCliAuth` and `createCliAgent` gives an app its
  own login store, so other tools cannot rotate its refresh token.
- Sidecar methods `auth.status|login|code|cancel` (`MINIAPP_CLI_CREDENTIAL_DIR`)
  and the matching `connectCli(...).auth` browser client.

## 0.5.2

Windows fix (found by a Windows ARM64 run of the mini app kit; no change on macOS or Linux).

- Windows: a granted app now matches a running app the driver lists by process name only
  (packaged apps such as Notepad, or apps without a launch path), by executable file name.
  Before, such grants always failed with `app_not_running`. An entry that reports its own
  path or bundle id is still matched only by that.

## 0.5.1

Fixes Claude computer use (found by a live packaged-app run; 0.5.0 attached the tool
but Claude could not call it). Codex was unaffected.

- Claude read-only runs with computer use no longer use `--permission-mode plan`, which
  lists the MCP tool but denies every call. They use `default`; `--tools` still offers
  only Read/Glob/Grep and `--allowedTools` only the one `computer_use` tool.
- Claude computer-use runs no longer pass `--safe-mode`, which dropped the run's own MCP
  server. They pass `--setting-sources=` and `--disable-slash-commands` with
  `--strict-mcp-config` instead. Runs without computer use are unchanged.

## 0.5.0

Computer use (additive; no existing export or event changed).

- New export `./computer-use`: `cuaDriverStatus`, `ensureCuaDriver`, `removeCuaDriver`,
  `checkComputerPermissions`, `listRunningApps`, `openComputerPermissionSettings`.
- `createCliAgent({ computerUse })` attaches a host-brokered `computer_use` MCP tool
  (Codex and Claude). New `capabilities.computerUse`, `status().computerUse`,
  `agent.stopComputer()` and the arg-free `computer.action` event.
- Sidecar: `MINIAPP_CLI_COMPUTER_USE`, `MINIAPP_CLI_COMPUTER_DATA_DIR` and a
  `computerStop` method. Browser client: `stopComputer()` (lowers authority only).
- The driver is the pinned cua-driver-rs 0.19.3 (hash-verified, signature-checked on
  macOS), started bounded and embedded as a direct child of the host process.

## 0.4.0

First release from this repository. Content is identical to
`packages/miniapp-cli-sdk` at Cortex `6ff6b38c` (extracted with history).
Six providers (codex, claude, meta, antigravity, grok, kimi), process core,
browser transport and fixed-authority sidecar.
