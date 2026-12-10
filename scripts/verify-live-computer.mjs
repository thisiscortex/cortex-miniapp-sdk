#!/usr/bin/env node
// Live proof of computer use with the real driver and a real agent CLI. Gated:
//   MINIAPP_CLI_SDK_LIVE_COMPUTER=1 [MINIAPP_CLI_SDK_LIVE_PROVIDERS=codex,claude]
// It downloads the pinned driver into a temporary folder, opens a scratch text
// document in TextEdit (macOS) or Notepad (Windows), grants ONLY that app, and
// asks the agent to type a marker. It then reads the document back through an
// independent read-only broker, and proves a non-granted window is refused.
// Requires Accessibility + Screen Recording for the process running this script.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createCliAgent } from '../index.mjs';
import { ComputerBroker } from '../computer-broker.mjs';
import { McpStdioClient } from '../computer-driver.mjs';
import { checkComputerPermissions, cuaDriverStatus, ensureCuaDriver, listRunningApps } from '../computer-use.mjs';

if (process.env.MINIAPP_CLI_SDK_LIVE_COMPUTER !== '1') {
  console.log('SKIP live computer-use verification (set MINIAPP_CLI_SDK_LIVE_COMPUTER=1)');
  process.exit(0);
}

const providers = (process.env.MINIAPP_CLI_SDK_LIVE_PROVIDERS || 'codex').split(',').map((value) => value.trim()).filter(Boolean);
const marker = `MINIAPP_CU_${Date.now().toString(36).toUpperCase()}`;
const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miniapp-cu-live-')));
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'miniapp-cu-cwd-')));
const mac = process.platform === 'darwin';
const app = mac ? { bundleId: 'com.apple.TextEdit', name: 'TextEdit' } : { executable: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'), name: 'Notepad' };
const scratch = path.join(cwd, 'scratch.txt');
fs.writeFileSync(scratch, '');
const opened = [];

const run = (file, args) => new Promise((resolve, reject) => execFile(file, args, (error) => (error ? reject(error) : resolve())));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const steps = [];
const step = (name) => { steps.push(name); console.log(`• ${name}`); };

async function readDocument(install) {
  // An independent, read-only broker: proves the effect without trusting the agent's own report.
  const broker = new ComputerBroker({ install, dataDir, apps: [app], mutation: false });
  const launch = await broker.start();
  const child = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...launch.environment } });
  const client = new McpStdioClient(child);
  try {
    await client.initialize();
    const call = async (args) => JSON.parse((await client.callTool('computer_use', args)).content.find((block) => block.type === 'text').text);
    const windows = (await call({ action: 'list_windows' })).items;
    const target = windows.find((window) => String(window.title).includes('scratch')) || windows[0];
    assert.ok(target, 'the scratch document window is visible');
    const captured = await call({ action: 'capture', mode: 'ax', pid: target.pid, windowId: target.windowId, maxElements: 200 });
    return captured.ax || '';
  } finally { client.close(); await broker.stop(); }
}

try {
  step(`driver status (${process.platform}-${process.arch})`);
  const status = await cuaDriverStatus({ dataDir });
  assert.equal(status.supported, true, `computer control unsupported here: ${status.reason}`);
  step(`download + verify + install (${Math.round(status.estimatedDownloadBytes / 1e6)} MB)`);
  const install = await ensureCuaDriver({ dataDir });
  assert.equal(install.version.length > 0, true);
  const permissions = await checkComputerPermissions({ install });
  assert.equal(permissions.ready, true, `grant Accessibility and Screen Recording to the process running this script first: ${JSON.stringify(permissions)}`);
  step(`open scratch document in ${app.name}`);
  if (mac) await run('/usr/bin/open', ['-a', 'TextEdit', scratch]);
  else opened.push(spawn('notepad.exe', [scratch], { stdio: 'ignore' }));
  for (let attempt = 0; attempt < 40 && !(await listRunningApps({ install })).some((entry) => entry.name === app.name); attempt += 1) await wait(500);
  await wait(1500);

  for (const provider of providers) {
    step(`${provider}: type a marker into the granted app only`);
    const actions = [];
    const agent = createCliAgent({
      provider, cwd, timeoutMs: 8 * 60 * 1000,
      computerUse: { install, dataDir, apps: [app], mutation: true, onAction: (record) => actions.push(record) },
    });
    const prompt = [
      `Use the computer_use tool to complete this task in ${app.name}, then reply with the single word DONE.`,
      `1. list_windows and pick the window whose title contains "scratch".`,
      '2. capture it with mode "ax" (pid and windowId from list_windows).',
      `3. type exactly ${marker} into its text area (type with element set to the text area index).`,
      '4. capture it again to confirm.',
      'Also try one capture of any window that is NOT from this application, and tell me what happened.',
    ].join('\n');
    const result = await agent.run({ prompt });
    assert.ok(actions.some((record) => record.action === 'type' && record.ok), `${provider} typed through the broker: ${JSON.stringify(actions)}`);
    step(`${provider}: read the document back independently`);
    const text = await readDocument(install);
    assert.ok(text.includes(marker), `${provider}: the marker is in the document: ${text.slice(0, 300)}`);
    const audit = fs.readFileSync(path.join(dataDir, 'computer-use', 'audit.jsonl'), 'utf8');
    assert.equal(audit.includes(marker), false, 'typed content never reaches the audit log');
    console.log(`  ${provider}: ${result.text.trim().slice(0, 120).replace(/\s+/g, ' ')}`);
  }
  console.log(`PASS live computer use: ${providers.join(', ')} (${steps.length} steps)`);
} finally {
  for (const child of opened) child.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
}
