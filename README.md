# @cortex/miniapp-cli-sdk

Open `docs.html` for the self-contained developer and coding-agent reference.

Standalone Mini Apps can call a locally installed agent CLI without launching
or authenticating through Cortex. Version **0.7.0** provides one normalized
contract for every Cortex CLI provider except Local LLM.

| Provider | Native stream | Qualified authority | Ephemeral provider session |
| --- | --- | --- | --- |
| `codex` | `codex exec --json` | read-only, workspace-write | yes |
| `claude` | Claude `stream-json` | restricted read-only, file-edit workspace-write | yes |
| `meta` | Muse Code `exec --json` | read-only | yes |
| `antigravity` | `agy` `stream-json` | read-only Plan + terminal sandbox | no; persistent by default |
| `grok` | Grok `streaming-json` | strict read-only, strict file-edit workspace-write | no; persistent by default |
| `kimi` | Kimi print `stream-json` | read-only Plan | no; persistent by default |

`listCliProviders()` returns this static capability catalog without launching a
CLI. `agent.status()` resolves the chosen executable and reports its real
version and capabilities. Authentication remains owned by that CLI; for Claude
and Codex an app can start that CLI's sign-in itself (see **Sign-in**).

## Process-side core

Use this only in an Electron main process, Node/Bun sidecar, worker, or other
trusted native process:

```js
import { createCliAgent } from '@cortex/miniapp-cli-sdk';

const agent = createCliAgent({
  provider: 'claude',
  cwd: appProjectDirectory,
  sandbox: 'read-only', // or workspace-write after your own native approval
  persistSession: true,
  // sessionId: savedSessionId, // restore after an app relaunch
});

const result = await agent.run(
  { prompt: 'Summarize the current project.' },
  { signal, onEvent: event => nativeWindow.send('miniapp-cli:event', event) },
);
console.log(result.text);
console.log(agent.session()); // provider-owned ID for app persistence
```

The SDK resolves the user's existing provider executable and uses that CLI's own
login. It does not need Cortex, a Cortex token, or the Cortex App SDK. Prompts
go through stdin/NDJSON or an owner-only temporary prompt file, never argv. The default is `read-only`; adapters disable
or narrow custom tools, MCPs, memory and imported compatibility configuration
where the provider exposes such controls. It launches with no shell, bounds
prompt/output/event sizes, normalizes events, redacts errors, refuses
danger-full-access, permits one owned run at a time, and Stop terminates the
process group.

`workspace-write` is native authority. Each qualified adapter fixes its own
bounded policy: Codex sandbox review, Claude restricted file-edit tools, or
Grok's strict sandbox with an explicit file-edit toolset. Muse Code,
Antigravity and Kimi fail closed if `workspace-write` is requested. A Mini App
should expose write authority only after its own explicit OS-native disclosure
and bind the decision to the exact app revision/cwd. Never accept provider,
`cwd`, executable, argv, environment, or sandbox from renderer/model output.

Codex, Claude and Muse Code sessions remain ephemeral by default.
`persistSession:true` omits the provider's no-session flag, remembers the
provider ID from the first turn, and automatically resumes that same ID on
later `run()` calls. Antigravity, Grok and Kimi do not expose a qualified
no-session mode, so they default to persistent and reject `ephemeral:true` or
`persistSession:false`. Save `result.sessionId` in app-owned native storage and
pass it back as process-side `sessionId` after relaunch. The renderer can
observe an ID returned by the provider but cannot choose which session is resumed.

Persistent turns use the provider's ordinary transcript/session store. Cortex
already indexes those stores, so the chat appears under the same provider and
cwd and can be continued there without importing or copying history. The SDK
calls no Cortex API and writes no Cortex session state. If a running Cortex
process is only keeping the same Codex thread warm, the SDK uses its owner-only
local writer-lock protocol to request an idle handoff before resume; Cortex
remains optional.

An app opened from Finder or the Dock gets a bare `PATH`. When the executable is
not on it and the host passed no `environment` or `executable`, the SDK also
searches the login-shell `PATH` and the usual user install folders.

## Electron and Tauri

- **Electron:** import the process core in main, fix the provider and authority
  there, then expose only `status`, `run`, `cancel`, and normalized events
  through a context-isolated preload.
- **Tauri:** ship `sidecar.mjs` with Node 20+ or compile it with Bun. Set fixed
  `MINIAPP_CLI_PROVIDER`, `MINIAPP_CLI_CWD`, and `MINIAPP_CLI_SANDBOX` from Rust.
  Set `MINIAPP_CLI_PERSIST_SESSION=1` and optionally
  `MINIAPP_CLI_SESSION_ID=<provider-id>` for a resumable session,
  then exchange newline-delimited JSON over stdio. The page never receives the
  child process, executable path, environment, or provider auth.

Sidecar requests are:

```json
{"id":"run-1","method":"status","params":{}}
{"id":"run-2","method":"run","params":{"prompt":"Reply briefly."}}
{"id":"cancel-1","method":"cancel","params":{"requestId":"run-2"}}
```

Events arrive as `{"id":"run-2","type":"event","event":{...}}`, followed by
one `ok:true` result or bounded `ok:false` error.

## Sign-in (v0.6, native only)

A standalone app cannot assume the user has ever run `claude` or `codex` in a
terminal. `@cortex/miniapp-cli-sdk/auth` gives it a sign-in button:

```js
import { createCliAuth } from '@cortex/miniapp-cli-sdk/auth';

const auth = createCliAuth({ provider: 'claude', credentialDir, openUrl: url => shell.openExternal(url) });
const state = await auth.status(); // { installed, loggedIn, method, email, plan }
if (state.installed && !state.loggedIn) {
  await auth.login({ onUpdate: update => window.webContents.send('auth', update) });
}
// Claude: if the page shows a code instead of returning, auth.submitCode(code).
```
A local web page cannot hold a request open while the user signs in, so wrap it in
`createCliAuthSession(auth)`: `start()` returns at once, `snapshot()` reports the
URL, device code and error, `cancel()` stops it. An app that ships without
`node_modules` copies the code with
`node scripts/vendor-auth.mjs <app>/vendor/miniapp-cli-sdk`.


- Updates are `auth.url` and, after `submitCode`, `auth.message` with the CLI's
  answer (a truncated code is refused but the sign-in stays open).
- The provider CLI must already be installed; `installed: false` means it is not.
- The CLI performs the OAuth exchange and stores the credential. The SDK reads
  only its status and never a token.
- `login()` returns an existing login unchanged. `force: true` replaces it.
- `credentialDir` (Claude only, absolute, owner-only) is the app's own login
  store. Refresh tokens are single-use, so a login shared by several tools can
  sign all of them out. Pass the same `credentialDir` to `createCliAgent`. It
  also hides the terminal's Claude login from the app, so users sign in once more.
- Codex always uses the user's `~/.codex` login. If the browser flow cannot
  start (port 1455 busy), a device code is offered in `update.deviceCode`.

Sidecar hosts use the `auth.status`, `auth.login`, `auth.code` and `auth.cancel`
methods (`connectCli(...).auth` in the page); `auth.login` emits an `auth.url`
event and the sidecar opens the system browser (set
`MINIAPP_CLI_OPEN_BROWSER=0` when the host opens the URL itself).

## Computer use (v0.5, native only)

`@cortex/miniapp-cli-sdk/computer-use` installs a pinned, hash-verified
`cua-driver` into your app's data folder; `createCliAgent({ computerUse })`
then attaches one `computer_use` tool to Codex or Claude for the length of a
run. The host owns every decision: which running apps, whether the AI may click
and type (`mutation`), a native confirmation (`confirmMutation`), an indicator
(`onActiveChange`) and the kill switch (`agent.stopComputer()`). The page can
only call `stopComputer()`. See `docs.html` for the full contract.

```js
import { ensureCuaDriver } from '@cortex/miniapp-cli-sdk/computer-use';
const install = await ensureCuaDriver({ dataDir });
const agent = createCliAgent({ provider: 'codex', cwd, computerUse: {
  install, dataDir, apps: [{ bundleId: 'com.apple.TextEdit' }], mutation: true } });
```

macOS Accessibility and Screen Recording are granted to your app, not to
Cortex. Tauri sidecars receive the same grant through
`MINIAPP_CLI_COMPUTER_USE` / `MINIAPP_CLI_COMPUTER_DATA_DIR`.

## Browser client

`@cortex/miniapp-cli-sdk/browser` is Node-free. Give it an app-owned transport
implemented by Electron preload or Tauri commands:

```js
import { connectCli } from '@cortex/miniapp-cli-sdk/browser';

const cli = connectCli(window.miniAppCli);
if (!cli) throw new Error('Native CLI bridge unavailable');
const result = await cli.run({ prompt: 'Reply exactly OK.' }, { onEvent });
```

The browser contract rejects native-only fields, including a renderer-supplied
provider. The SDK never invokes a Cortex API or silently falls back to a Cortex
bridge; its only optional coordination is the local Codex writer-lock handoff.

## Installing and releasing

This repository is the source of truth. Consumers pin one immutable tag:

```json
"@cortex/miniapp-cli-sdk": "git+https://github.com/thisiscortex/cortex-miniapp-sdk.git#v0.7.0"
```

To release: bump `package.json`, the version strings in `docs.html`, the
README version line and add a `CHANGELOG.md` entry, run `npm test`
(`scripts/check-version.mjs` fails on any mismatch), commit to `main`, then
`git tag vX.Y.Z && git push origin vX.Y.Z`. The `release` workflow re-checks the
tag against `package.json`, runs the tests and publishes a GitHub Release with
the `npm pack` tarball. Never move or reuse a published tag. Pre-1.0 semver:
new provider/option = minor, provider flag or parser fix = patch, any change to
the event schema or exports = breaking (minor bump, called out in the changelog).
