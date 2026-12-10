import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createCliAgent } from '../../index.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const provider = process.env.MINIAPP_CLI_PROVIDER || 'codex';
const projectDirectory = process.env.MINIAPP_CLI_CWD || directory;
const agent = createCliAgent({
  provider,
  cwd: projectDirectory,
  sandbox: 'read-only',
  persistSession: true,
  sessionId: process.env.MINIAPP_CLI_SESSION_ID || undefined,
  timeoutMs: 180_000,
});

ipcMain.handle('miniapp-cli:status', () => agent.status());
ipcMain.handle('miniapp-cli:run', (_event, input) => agent.run(input));

app.whenReady().then(async () => {
  app.setName('MiniApp CLI SDK E2E');
  const window = new BrowserWindow({
    width: 760,
    height: 520,
    minWidth: 520,
    minHeight: 400,
    title: `MiniApp CLI SDK E2E — ${provider}`,
    backgroundColor: '#090d16',
    webPreferences: {
      preload: path.join(directory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setMenu(null);
  await window.loadFile(path.join(directory, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
