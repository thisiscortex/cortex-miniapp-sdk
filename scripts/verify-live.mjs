import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CLI_PROVIDERS, createCliAgent } from '../index.mjs';

if (process.env.MINIAPP_CLI_SDK_LIVE !== '1') {
  throw new Error('Set MINIAPP_CLI_SDK_LIVE=1 for explicit real provider CLI probes.');
}

const requested = (process.env.MINIAPP_CLI_SDK_LIVE_PROVIDERS || 'codex')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);
for (const provider of requested) assert(CLI_PROVIDERS.includes(provider), `Unknown live provider: ${provider}`);
const persistSession = process.env.MINIAPP_CLI_SDK_LIVE_PERSIST === '1';
// Optional: a Cortex checkout whose provider catalog must also list the session.
const cortexRoot = process.env.MINIAPP_CLI_SDK_CORTEX_ROOT || '';

function transcriptExists(provider, sessionId) {
  const root = provider === 'codex'
    ? path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions')
    : path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const stack = [root];
  let visited = 0;
  while (stack.length && visited < 100_000) {
    const directory = stack.pop();
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      visited += 1;
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) stack.push(candidate);
      else if (entry.isFile() && (entry.name === `${sessionId}.jsonl`
        || entry.name.endsWith(`-${sessionId}.jsonl`)
        || entry.name.endsWith(`-${sessionId}.jsonl.zst`))) return true;
    }
  }
  return false;
}

function assertCortexCatalogVisible(provider, sessionId) {
  if (!cortexRoot) return;
  const engine = provider === 'codex' ? 'codexEngine' : 'claudeEngine';
  const modulePath = provider === 'codex' ? './lib/engines/codex.ts' : './lib/engines/claude.ts';
  const source = `import { ${engine} } from ${JSON.stringify(modulePath)}; const id=${JSON.stringify(sessionId)}; const visible=${engine}.listProjects().some(project=>project.sessions.some(session=>session.sessionId===id)); if(!visible)process.exit(3); console.log('VISIBLE');`;
  const output = execFileSync('bun', ['--eval', source], { cwd: cortexRoot, encoding: 'utf8' }).trim();
  assert.equal(output, 'VISIBLE');
}

for (const provider of requested) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `miniapp-cli-sdk-live-${provider}-`));
  try {
    const agent = createCliAgent({
      provider, cwd, sandbox: 'read-only', timeoutMs: 180_000,
      ...(persistSession ? { persistSession: true } : {}),
    });
    const status = await agent.status();
    assert.equal(status.available, true);
    const expected = `MINIAPP_CLI_SDK_${provider.toUpperCase()}_OK`;
    const events = [];
    const effectivePersistent = persistSession || !status.capabilities.ephemeral;
    if (effectivePersistent) {
      const first = await agent.run({
        prompt: `Remember the exact marker ${expected} for this session. Reply with exactly SESSION_CREATED and nothing else. Do not use tools.`,
      }, { onEvent: event => events.push(event) });
      assert.equal(first.text.trim(), 'SESSION_CREATED');
      assert(first.sessionId);
      assert.equal(first.session.persistent, true);
      assert.equal(first.session.resumed, false);
      if (provider === 'codex' || provider === 'claude') {
        assert.equal(transcriptExists(provider, first.sessionId), true);
        assertCortexCatalogVisible(provider, first.sessionId);
      }
      const second = await agent.run({
        prompt: 'What exact marker did I ask you to remember? Reply with only that marker.',
      });
      assert.equal(second.text.trim(), expected);
      assert.equal(second.sessionId, first.sessionId);
      assert.equal(second.session.resumed, true);
      const catalogProof = provider === 'codex' || provider === 'claude' ? ', visible in Cortex catalog' : '';
      console.log(`PASS persistent ${provider} ${status.version}: ${first.sessionId} resumed${catalogProof}`);
    } else {
      const result = await agent.run({
        prompt: `Reply with exactly ${expected} and nothing else. Do not use any tools.`,
      }, { onEvent: event => events.push(event) });
      assert.equal(result.text.trim(), expected);
      assert(events.some(event => event.type === 'turn.completed'));
      assert.equal(events.some(event => event.type === 'tool.started'), false);
      console.log(`PASS real standalone ${provider} ${status.version}: ${result.text.trim()}`);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
