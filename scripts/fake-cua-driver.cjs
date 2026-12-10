// Test-only stand-in for the cua-driver binary. It speaks the same command line
// and MCP/JSON-RPC surface the SDK uses (`--version`, `serve --embedded
// --socket`, `mcp --socket`, `mcp --direct`) with canned apps and windows, and
// records every call in `<executable>.log` so tests can assert what reached it.
// Response shapes were copied from a real cua-driver-rs 0.19.3.
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');

const args = process.argv.slice(2);
const LOG = `${process.argv[1]}.log`;
const log = (entry) => fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
const flag = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const APPS = [
  { name: 'TextEdit', bundle_id: 'com.apple.TextEdit', pid: 111, running: true, launch_path: '/Applications/TextEdit.app', active: false, kind: 'desktop', windows: [] },
  { name: 'Finder', bundle_id: 'com.apple.finder', pid: 222, running: true, launch_path: '/System/Library/CoreServices/Finder.app', active: false, kind: 'desktop', windows: [] },
  { name: 'Calculator', bundle_id: 'com.apple.calculator', pid: 0, running: false, launch_path: '/Applications/Calculator.app', active: false, kind: 'desktop', windows: [] },
];
const WINDOWS = [
  { app_name: 'TextEdit', pid: 111, window_id: 11, title: 'Untitled secret-title', bounds: { x: 10, y: 10, width: 400, height: 300 }, is_on_screen: true },
  { app_name: 'Finder', pid: 222, window_id: 22, title: 'Downloads', bounds: { x: 0, y: 0, width: 500, height: 400 }, is_on_screen: true },
];

function result(structuredContent, text = 'ok', content) {
  return { content: content || [{ type: 'text', text }], structuredContent };
}

function callTool(name, toolArgs) {
  log({ tool: name, args: toolArgs });
  switch (name) {
    case 'list_apps': return result({ apps: APPS }, 'apps');
    case 'list_windows': return result({ current_space_id: 1, windows: WINDOWS }, 'windows');
    case 'get_window_state': {
      if (toolArgs.screenshot_out_file) fs.writeFileSync(toolArgs.screenshot_out_file, PNG);
      return result({
        pid: toolArgs.pid, window_id: toolArgs.window_id, window_bounds: { x: 10, y: 10, width: 400, height: 300 },
        elements: [
          { element_index: 1, element_token: 'tok-body', role: 'AXTextArea', label: 'Body' },
          { element_index: 2, element_token: 'tok-close', role: 'AXButton', label: 'Close' },
        ],
        tree_markdown: '- AXWindow "Untitled"',
      });
    }
    case 'bring_to_front': return result({ activated: true, exact_window_effect: { verified: true } });
    case 'click': case 'type_text': case 'press_key': case 'scroll': case 'drag':
      return result({ verified: true, effect: 'confirmed', path: 'fake' });
    case 'check_permissions': return result({ accessibility: true, screen_recording: true });
    case 'health_report': return result({ checks: [] });
    default: return result({ ok: true });
  }
}

function dispatch(message, reply) {
  if (message.method === 'initialize') {
    reply({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-cua-driver', version: '0.19.3' } } });
  } else if (message.method === 'tools/list') {
    reply({ jsonrpc: '2.0', id: message.id, result: { tools: [] } });
  } else if (message.method === 'tools/call') {
    reply({ jsonrpc: '2.0', id: message.id, result: callTool(message.params.name, message.params.arguments || {}) });
  } else if (message.id !== undefined) {
    reply({ jsonrpc: '2.0', id: message.id, result: {} });
  }
}

function serveLines(input, write) {
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  reader.on('line', (line) => { if (line.trim()) dispatch(JSON.parse(line), write); });
  return reader;
}

if (args[0] === '--version') {
  console.log('cua-driver 0.19.3');
} else if (args[0] === 'serve') {
  const socketPath = flag('--socket');
  const policyPath = flag('--session-policy');
  log({ serve: args, policy: policyPath ? fs.readFileSync(policyPath, 'utf8') : null, embedded: process.env.CUA_DRIVER_EMBEDDED });
  const server = net.createServer((socket) => serveLines(socket, (value) => socket.write(`${JSON.stringify(value)}\n`)));
  server.listen(socketPath, () => console.log(`Cua Driver daemon listening on ${socketPath}`));
  process.stdin.resume();
  process.stdin.on('end', () => { server.close(); process.exit(0); });
} else if (args[0] === 'mcp' && args.includes('--socket')) {
  const socket = net.connect(flag('--socket'));
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on('close', () => process.exit(0));
} else if (args[0] === 'mcp') {
  serveLines(process.stdin, (value) => process.stdout.write(`${JSON.stringify(value)}\n`));
} else {
  process.exit(2);
}
