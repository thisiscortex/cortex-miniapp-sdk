import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { CLI_PROVIDERS, createCliAgent, listCliProviders } from './index.mjs';
import { connectCli } from './browser.mjs';
import { writeCliExecutable } from './scripts/test-cli-executable.mjs';

function fixture(provider = 'codex') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `miniapp-cli-sdk-${provider}-`));
  const bin = path.join(root, 'bin');
  const executable = path.join(bin, process.platform === 'win32' ? `${provider}.exe` : provider);
  const receipt = path.join(root, 'receipt.json');
  fs.mkdirSync(bin);
  const source = `#!${process.execPath}
const fs=require('node:fs');
const provider=${JSON.stringify(provider)};
const args=process.argv.slice(2);
if(args[0]==='--version'){console.log(provider+'-cli 9.9.9-fixture');process.exit(0);}
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
 let prompt=input;
 if(provider==='antigravity'){
  const row=JSON.parse(input.trim());prompt=row.message.content.map(part=>part.text||'').join('');
 }
 if(provider==='meta'||provider==='grok'){
  const flag='--prompt-file';prompt=fs.readFileSync(args[args.indexOf(flag)+1],'utf8');
 }
 const argValue=flag=>{const index=args.indexOf(flag);return index>=0?args[index+1]:null;};
 const sessionId=argValue('--resume')||argValue('--conversation')||argValue('--session')||argValue('--session-id')||'fixture-'+provider+'-thread';
 fs.writeFileSync(${JSON.stringify(receipt)},JSON.stringify({args,prompt,input,env:process.env,sessionId}));
 if(prompt==='WAIT'){setInterval(()=>{},1000);return;}
 if(prompt==='BUSY'){
  process.stderr.write('thread-store conflict: thread fixture-codex-thread already has an active writer\\n');
  process.exitCode=1;return;
 }
 const emit=value=>console.log(JSON.stringify(value));
 if(prompt==='FAIL'){
  const message=${JSON.stringify(`token=fixture-secret ${root}`)};
  if(provider==='codex') emit({type:'error',message});
  else if(provider==='claude') emit({type:'result',subtype:'error',is_error:true,result:message});
  else if(provider==='meta') emit({stream:{kind:'session',id:sessionId},payload_type:'run.terminal.failed',payload:{reason:message}});
  else if(provider==='antigravity') emit({event:'result',result:{conversation_id:sessionId,status:'ERROR',error:message}});
  else if(provider==='grok') emit({type:'error',message});
  else emit({type:'error',message});
  process.exitCode=1;return;
 }
 if(provider==='codex'){
  emit({type:'thread.started',thread_id:'fixture-codex-thread'});
  emit({type:'item.started',item:{type:'command_execution',command:'secret command'}});
  emit({type:'item.completed',item:{type:'command_execution',command:'secret command',status:'completed'}});
  emit({type:'item.completed',item:{type:'agent_message',text:'MINIAPP_CLI_OK'}});
  emit({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}});
 } else if(provider==='claude'){
  emit({type:'system',subtype:'init',session_id:'fixture-claude-thread'});
  emit({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{path:'secret'}},{type:'text',text:'MINIAPP_CLI_OK'}]}});
  emit({type:'result',subtype:'success',is_error:false,session_id:'fixture-claude-thread',result:'MINIAPP_CLI_OK',usage:{input_tokens:3,output_tokens:2}});
 } else if(provider==='meta'){
  emit({stream:{kind:'session',id:sessionId},payload_type:'run.lifecycle.started',payload:{}});
  emit({stream:{kind:'session',id:sessionId},payload_type:'run.output.delta',payload:{text:'MINIAPP_'}});
  emit({stream:{kind:'session',id:sessionId},payload_type:'run.output.delta',payload:{text:'CLI_OK'}});
  emit({stream:{kind:'exec.usage',id:sessionId},payload_type:'run.usage',payload:{input_tokens:3,output_tokens:2}});
  emit({stream:{kind:'session',id:sessionId},payload_type:'run.terminal.completed',payload:{text:'MINIAPP_CLI_OK'}});
 } else if(provider==='antigravity'){
  emit({event:'init',conversation_id:sessionId,init:{}});
  emit({event:'step_update',step_update:{conversation_id:sessionId,step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'MINIAPP_'}});
  emit({event:'step_update',step_update:{conversation_id:sessionId,step_index:1,state:'DONE',step_type:'agent_response',text_delta:'CLI_OK'}});
  emit({event:'result',result:{conversation_id:sessionId,status:'SUCCESS',response:'MINIAPP_CLI_OK',usage:{input_tokens:3,output_tokens:2}}});
 } else if(provider==='grok'){
  emit({type:'text',data:'MINIAPP_'});emit({type:'text',data:'CLI_OK'});
  emit({type:'end',stopReason:'end_turn',sessionId,usage:{input_tokens:3,output_tokens:2}});
 } else if(provider==='kimi'){
  emit({role:'assistant',content:'MINIAPP_CLI_OK'});
  process.stderr.write('To resume this session: kimi -r '+sessionId+'\\n');
 }
});
`;
  writeCliExecutable(executable, source);
  return { root, bin, executable, receipt };
}

test('provider catalog publishes every non-local Cortex CLI adapter', () => {
  assert.deepEqual(CLI_PROVIDERS, ['codex', 'claude', 'meta', 'antigravity', 'grok', 'kimi']);
  const catalog = listCliProviders();
  assert.deepEqual(catalog.map(row => row.id), CLI_PROVIDERS);
  assert.equal(catalog.find(row => row.id === 'codex').ephemeral, true);
  assert.equal(catalog.find(row => row.id === 'claude').streaming, true);
  assert.equal(catalog.find(row => row.id === 'meta').label, 'Muse Code');
  assert.equal(catalog.find(row => row.id === 'antigravity').ephemeral, false);
  assert.deepEqual(catalog.find(row => row.id === 'grok').sandboxes, ['read-only', 'workspace-write']);
  assert.deepEqual(catalog.find(row => row.id === 'kimi').sandboxes, ['read-only']);
  assert.equal(catalog.every(row => row.persistentSessions === true), true);
});

test('persistent agents save their provider session and automatically resume it', async () => {
  for (const provider of CLI_PROVIDERS) {
    const f = fixture(provider);
    try {
      const options = {
        provider,
        cwd: f.root,
        persistSession: true,
        executable: f.executable,
        environment: { PATH: f.bin, HOME: f.root },
      };
      const agent = createCliAgent(options);
      assert.deepEqual(agent.session(), { persistent: true, sessionId: null });
      assert.deepEqual((await agent.status()).session, { persistent: true, sessionId: null });

      const first = await agent.run({ prompt: 'first persistent turn' });
      assert(first.session.id);
      assert.deepEqual(first.session, { id: first.session.id, persistent: true, resumed: false });
      assert.deepEqual(agent.session(), { persistent: true, sessionId: first.session.id });
      let captured = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
      if (provider === 'codex') assert.equal(captured.args.includes('--ephemeral'), false);
      if (provider === 'claude') assert.equal(captured.args.includes('--no-session-persistence'), false);
      if (provider === 'meta') assert.equal(captured.args.includes('--no-session-log'), false);

      const second = await agent.run({ prompt: 'second persistent turn' });
      assert.equal(second.session.resumed, true);
      assert.equal(second.session.id, first.session.id);
      captured = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
      if (provider === 'codex') {
        assert.deepEqual(captured.args.slice(0, 2), ['exec', 'resume']);
        assert(captured.args.includes('sandbox_mode="read-only"'));
        assert(captured.args.includes('approval_policy="never"'));
      } else if (provider === 'claude' || provider === 'grok') {
        assert.equal(captured.args[captured.args.indexOf('--resume') + 1], first.session.id);
      } else if (provider === 'meta') {
        assert.equal(captured.args[captured.args.indexOf('--session-id') + 1], first.session.id);
      } else if (provider === 'antigravity') {
        assert.equal(captured.args[captured.args.indexOf('--conversation') + 1], first.session.id);
      } else if (provider === 'kimi') {
        assert.equal(captured.args[captured.args.indexOf('--session') + 1], first.session.id);
      }
      assert(captured.args.includes(first.session.id));

      const restored = createCliAgent({ ...options, persistSession: undefined, sessionId: first.session.id });
      assert.deepEqual(restored.session(), { persistent: true, sessionId: first.session.id });
      const restoredTurn = await restored.run({ prompt: 'restored turn' });
      assert.equal(restoredTurn.session.resumed, true);
      assert.equal(restoredTurn.session.id, first.session.id);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('persistent and ephemeral session options fail closed on conflicts', () => {
  const f = fixture('codex');
  try {
    const base = { provider: 'codex', cwd: f.root, executable: f.executable, environment: { PATH: f.bin, HOME: f.root } };
    assert.throws(() => createCliAgent({ ...base, persistSession: true, ephemeral: true }), error => error?.code === 'invalid_request');
    assert.throws(() => createCliAgent({ ...base, persistSession: false, ephemeral: false }), error => error?.code === 'invalid_request');
    assert.throws(() => createCliAgent({ ...base, persistSession: false, sessionId: 'fixture-thread' }), error => error?.code === 'invalid_request');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('providers without a native no-session mode reject explicit ephemeral requests', () => {
  for (const provider of ['antigravity', 'grok', 'kimi']) {
    const f = fixture(provider);
    try {
      const base = { provider, cwd: f.root, executable: f.executable, environment: { PATH: f.bin, HOME: f.root } };
      assert.throws(() => createCliAgent({ ...base, ephemeral: true }), error => error?.code === 'ephemeral_unsupported');
      assert.throws(() => createCliAgent({ ...base, persistSession: false }), error => error?.code === 'ephemeral_unsupported');
      assert.deepEqual(createCliAgent(base).session(), { persistent: true, sessionId: null });
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('all provider adapters keep prompts off argv and normalize their native streams', async () => {
  for (const provider of CLI_PROVIDERS) {
    const f = fixture(provider);
    try {
      const environment = {
        PATH: `${f.bin}${path.delimiter}${path.dirname(process.execPath)}`,
        HOME: f.root,
        LANG: 'en_US.UTF-8',
        OPENAI_API_KEY: provider === 'codex' ? 'provider-auth' : undefined,
        ANTHROPIC_API_KEY: provider === 'claude' ? 'provider-auth' : undefined,
        CORTEX_HOST_TOKEN: 'must-not-leak',
        GITHUB_TOKEN: 'must-not-leak',
      };
      const agent = createCliAgent({ provider, cwd: f.root, executable: f.executable, environment });
      const status = await agent.status();
      assert.equal(status.provider, provider);
      assert.equal(status.available, true);
      assert.equal(status.version, `${provider}-cli 9.9.9-fixture`);
      assert.equal(status.capabilities.streaming, true);
      const seen = [];
      const result = await agent.run({ prompt: 'Reply exactly MINIAPP_CLI_OK.' }, { onEvent: event => seen.push(event) });
      assert.equal(result.provider, provider);
      assert.equal(result.text, 'MINIAPP_CLI_OK');
      assert(result.sessionId, provider);
      if (provider !== 'kimi') assert.deepEqual(result.usage, { input_tokens: 3, output_tokens: 2 });
      const captured = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
      assert.equal(captured.args.some(arg => arg.includes('Reply exactly MINIAPP_CLI_OK.')), false, provider);
      assert.equal(captured.prompt, 'Reply exactly MINIAPP_CLI_OK.', provider);
      if (provider === 'meta' || provider === 'grok') {
        assert.equal(fs.existsSync(captured.args[captured.args.indexOf('--prompt-file') + 1]), false, `${provider} prompt file cleanup`);
      }
      assert.equal(captured.env.CORTEX_HOST_TOKEN, undefined);
      assert.equal(captured.env.GITHUB_TOKEN, undefined);
      if (provider === 'codex') assert.equal(captured.env.OPENAI_API_KEY, 'provider-auth');
      if (provider === 'claude') assert.equal(captured.env.ANTHROPIC_API_KEY, 'provider-auth');
      assert(seen.some(event => event.type === 'message.completed'), provider);
      assert(seen.some(event => event.type === 'turn.completed'), provider);
      assert.equal(seen.some(event => JSON.stringify(event).includes('secret command')), false);
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('provider failures are normalized and redact auth values and home paths', async () => {
  for (const provider of CLI_PROVIDERS) {
    const f = fixture(provider);
    try {
      const agent = createCliAgent({
        provider,
        cwd: f.root,
        executable: f.executable,
        environment: { PATH: f.bin, HOME: f.root },
      });
      await assert.rejects(
        () => agent.run({ prompt: 'FAIL' }),
        error => error?.code === 'turn_failed'
          && !String(error.message).includes('fixture-secret')
          && !String(error.message).includes(f.root)
          && String(error.message).includes('[redacted]')
          && String(error.message).includes('<home>'),
        provider,
      );
    } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
  }
});

test('an active Cortex or CLI writer becomes a retryable session_busy error', async () => {
  const f = fixture('codex');
  try {
    const agent = createCliAgent({
      provider: 'codex', cwd: f.root, persistSession: true, sessionId: 'fixture-codex-thread',
      executable: f.executable, environment: { PATH: f.bin, HOME: f.root },
    });
    await assert.rejects(
      () => agent.run({ prompt: 'BUSY' }),
      error => error?.code === 'session_busy' && error?.status === 409 && /active in Cortex or another Codex client/.test(error.message),
    );
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a resumed Codex session asks an idle Cortex holder to yield before spawning', async () => {
  const f = fixture('codex');
  const peer = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  const sessionId = `fixture-peer-${Date.now()}`;
  const peerDir = path.join(os.tmpdir(), 'cortex-codex-held-threads');
  const marker = path.join(peerDir, `${sessionId}.${peer.pid}.held`);
  const request = path.join(peerDir, `${sessionId}.release`);
  fs.mkdirSync(peerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, '', { mode: 0o600 });
  let sawReleaseRequest = false;
  const watcher = setInterval(() => {
    if (!fs.existsSync(request)) return;
    sawReleaseRequest = true;
    try { fs.unlinkSync(marker); } catch { /* already yielded */ }
  }, 10);
  try {
    const agent = createCliAgent({
      provider: 'codex', cwd: f.root, sessionId,
      executable: f.executable, environment: { PATH: f.bin, HOME: f.root },
    });
    const result = await agent.run({ prompt: 'peer handoff' });
    assert.equal(result.text, 'MINIAPP_CLI_OK');
    assert.equal(sawReleaseRequest, true);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(request), false);
  } finally {
    clearInterval(watcher);
    peer.kill('SIGTERM');
    try { fs.unlinkSync(marker); } catch { /* already gone */ }
    try { fs.unlinkSync(request); } catch { /* already gone */ }
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('qualified workspace-write policies are fixed by the native host', async () => {
  const writableProviders = listCliProviders().filter(row => row.sandboxes.includes('workspace-write')).map(row => row.id);
  const fixtures = new Map(writableProviders.map(provider => [provider, fixture(provider)]));
  try {
    for (const provider of writableProviders) {
      const f = fixtures.get(provider);
      const agent = createCliAgent({
        provider, cwd: f.root, sandbox: 'workspace-write', executable: f.executable,
        environment: { PATH: f.bin, HOME: f.root },
      });
      await agent.run({ prompt: 'writable probe' });
      const args = JSON.parse(fs.readFileSync(f.receipt, 'utf8')).args;
      if (provider === 'codex') assert(args.includes('--approve-for-me'));
      if (provider === 'claude') assert(args.includes('acceptEdits') && args.includes('Read,Glob,Grep,Edit,Write'));
      if (provider === 'grok') assert(args.includes('read_file,grep,list_dir,write,search_replace') && args.includes('Edit(*)'));
    }
  } finally {
    for (const f of fixtures.values()) fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('cancel and abort reap the owned process group', async () => {
  const f = fixture('codex');
  try {
    const environment = { PATH: `${f.bin}${path.delimiter}${path.dirname(process.execPath)}`, HOME: f.root };
    const agent = createCliAgent({ provider: 'codex', cwd: f.root, executable: f.executable, environment });
    const controller = new AbortController();
    const waiting = agent.run({ prompt: 'WAIT' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(waiting, error => error?.code === 'cancelled');
    const cancelled = agent.run({ prompt: 'WAIT' });
    setTimeout(() => assert.equal(agent.cancel(), true), 50);
    await assert.rejects(cancelled, error => error?.code === 'cancelled');
    await assert.rejects(() => agent.run({ prompt: 'x', cwd: '/tmp' }), error => error?.code === 'invalid_request');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('browser client is optional and refuses native process fields', async () => {
  assert.equal(connectCli(null), null);
  const calls = [];
  const client = connectCli({ request: async (method, params) => {
    calls.push({ method, params });
    return method === 'run' ? { text: 'ok' } : { provider: 'claude', available: true };
  } });
  assert.equal((await client.status()).provider, 'claude');
  assert.equal((await client.run({ prompt: 'hello' })).text, 'ok');
  assert.deepEqual(calls[1], { method: 'run', params: { prompt: 'hello' } });
  assert.throws(() => client.run({ prompt: 'hello', provider: 'codex' }), error => error?.code === 'invalid_request');
});

test('stdio sidecar fixes cwd/provider/sandbox outside renderer requests', async () => {
  const f = fixture('claude');
  const sidecar = fileURLToPath(new URL('./sidecar.mjs', import.meta.url));
  const child = spawn(process.execPath, [sidecar], {
    env: {
      ...process.env,
      PATH: `${f.bin}${path.delimiter}${path.dirname(process.execPath)}`,
      HOME: f.root,
      MINIAPP_CLI_PROVIDER: 'claude',
      MINIAPP_CLI_CWD: f.root,
      MINIAPP_CLI_SANDBOX: 'read-only',
      MINIAPP_CLI_PERSIST_SESSION: '1',
      CORTEX_HOST_TOKEN: 'must-not-leak',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const output = [];
  lines.on('line', line => output.push(JSON.parse(line)));
  try {
    child.stdin.write(`${JSON.stringify({ id: 'status-1', method: 'status', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ id: 'run-1', method: 'run', params: { prompt: 'sidecar probe' } })}\n`);
    const deadline = Date.now() + 5_000;
    while (!output.some(row => row.id === 'run-1' && row.ok === true) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const status = output.find(row => row.id === 'status-1' && row.ok === true);
    const result = output.find(row => row.id === 'run-1' && row.ok === true);
    assert.equal(status.result.provider, 'claude');
    assert.equal(status.result.version, 'claude-cli 9.9.9-fixture');
    assert.equal(result.result.text, 'MINIAPP_CLI_OK');
    assert.equal(result.result.session.persistent, true);
    assert.equal(result.result.session.resumed, false);
    assert(output.some(row => row.id === 'run-1' && row.type === 'event' && row.event.type === 'turn.completed'));
    const captured = JSON.parse(fs.readFileSync(f.receipt, 'utf8'));
    assert.equal(captured.env.CORTEX_HOST_TOKEN, undefined);
  } finally {
    child.stdin.end();
    child.kill('SIGTERM');
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('an app opened from Finder still finds a CLI installed in a user folder', { skip: process.platform === 'win32' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miniapp-cli-home-'));
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 });
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME, SHELL: process.env.SHELL };
  Object.assign(process.env, { PATH: '/nonexistent', HOME: home, SHELL: '/usr/bin/false' });
  try {
    assert.equal(createCliAgent({ provider: 'codex', cwd: home }).provider, 'codex');
    // A host that passes its own environment keeps exactly that.
    assert.throws(() => createCliAgent({ provider: 'codex', cwd: home, environment: { PATH: '/nonexistent', HOME: home } }), { code: 'cli_unavailable' });
  } finally {
    Object.assign(process.env, previous);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
