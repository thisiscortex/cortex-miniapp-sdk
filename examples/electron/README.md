# Electron standalone example

From the Cortex monorepo, run:

```sh
node_modules/.bin/electron packages/miniapp-cli-sdk/examples/electron
```

To exercise another native-host-selected adapter:

```sh
MINIAPP_CLI_PROVIDER=meta node_modules/.bin/electron packages/miniapp-cli-sdk/examples/electron
```

The page has no Node access. It uses the SDK's browser entrypoint over a fixed
preload transport; Electron main fixes the provider from native process state
and runs a persistent direct read-only CLI session through the process core.
Later clicks automatically resume the same provider session, and Cortex lists
the provider-owned transcript like any other chat from that provider. The renderer
cannot select an executable, provider, cwd or sandbox. Cortex does not need to
be open.
