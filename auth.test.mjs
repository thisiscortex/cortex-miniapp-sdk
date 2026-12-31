import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCliAuth, createCliAuthSession } from './auth.mjs';
import { writeCliExecutable } from './scripts/test-cli-executable.mjs';

/** A fake provider CLI. Its "stored login" is one marker file. */
function fixture(provider, { loginUrl } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `miniapp-cli-auth-${provider}-`));
  const executable = path.join(root, process.platform === 'win32' ? `${provider}.exe` : provider);
  const store = path.join(root, 'signed-in');
  const url = loginUrl || (provider === 'claude' ? 'https://claude.ai/oauth/authorize?state=x' : 'https://auth.openai.com/oauth/authorize?state=x');
  const source = provider === 'claude' ? `#!${process.execPath}
const fs=require('node:fs');const args=process.argv.slice(2).join(' ');
if(args==='auth status'){const on=fs.existsSync(${JSON.stringify(store)});
  console.log(JSON.stringify({loggedIn:on,authMethod:on?'claude.ai':'none',email:on?'a@b.test':undefined,subscriptionType:on?'pro':undefined}));process.exit(on?0:1);}
if(args==='auth login'){
  process.stdout.write('Opening browser to sign in\\u2026\\nIf the browser did not open, visit:\\n'+${JSON.stringify(url)}+'\\nPaste code here if prompted > ');
  process.stdin.on('data',d=>{const code=String(d).trim();if(code==='cut'){console.log('That is not the full code.');return;}
    if(code!=='good'){console.error('Invalid code');process.exit(1);}
    fs.writeFileSync(${JSON.stringify(store)},String(process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR||''));process.exit(0);});
}` : `#!${process.execPath}
const fs=require('node:fs');const readline=require('node:readline');
const send=m=>console.log(JSON.stringify(m));
readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
  if(m.method==='initialize')send({id:m.id,result:{}});
  if(m.method==='account/read')send({id:m.id,result:{account:fs.existsSync(${JSON.stringify(store)})?{type:'chatgpt',email:'a@b.test',planType:'plus'}:null,requiresOpenaiAuth:true}});
  if(m.method==='account/login/start'){
    if(m.params.type==='chatgpt'&&fs.existsSync(${JSON.stringify(path.join(root, 'port-busy'))}))return send({id:m.id,error:{message:'port busy'}});
    const device=m.params.type==='chatgptDeviceCode';
    send({id:m.id,result:device?{loginId:'L',verificationUrl:${JSON.stringify(url)},userCode:'AB-12'}:{loginId:'L',authUrl:${JSON.stringify(url)}}});
    if(!fs.existsSync(${JSON.stringify(path.join(root, 'hang'))}))setTimeout(()=>{fs.writeFileSync(${JSON.stringify(store)},'1');send({method:'account/login/completed',params:{loginId:'L',success:true}});},50);
  }
  if(m.method==='account/login/cancel')send({id:m.id,result:{}});
});`;
  writeCliExecutable(executable, source);
  const opened = [];
  const auth = (options = {}) => createCliAuth({ provider, executable, openUrl: value => { opened.push(value); }, ...options });
  return { root, store, url, opened, auth };
}

test('Claude sign-in opens the URL, takes the code and reports the account', async () => {
  const cli = fixture('claude');
  const credentialDir = path.join(cli.root, 'own-login');
  const auth = cli.auth({ credentialDir });
  assert.equal((await auth.status()).loggedIn, false);
  const updates = [];
  const status = await auth.login({ onUpdate: update => { updates.push(update); setImmediate(() => auth.submitCode('good')); } });
  assert.deepEqual(status, { provider: 'claude', installed: true, loggedIn: true, method: 'claude.ai', email: 'a@b.test', plan: 'pro' });
  assert.deepEqual(cli.opened, [cli.url]);
  assert.equal(updates[0].acceptsCode, true);
  assert.equal(fs.readFileSync(cli.store, 'utf8'), credentialDir, 'the CLI stored the login in the app store');
  // A second call keeps the login.
  assert.equal((await auth.login()).loggedIn, true);
  assert.equal(cli.opened.length, 1);
});

test('a truncated code is reported and the sign-in stays open', async () => {
  const auth = fixture('claude').auth();
  const messages = [];
  const status = await auth.login({ onUpdate: update => {
    if (update.type === 'auth.url') return void setImmediate(() => auth.submitCode('cut'));
    messages.push(update.message);
    auth.submitCode('good');
  } });
  assert.equal(status.loggedIn, true);
  assert.deepEqual(messages, ['That is not the full code.']);
});

test('a rejected code, a cancel and a foreign URL fail closed', async () => {
  const rejected = fixture('claude');
  const auth = rejected.auth();
  await assert.rejects(auth.login({ onUpdate: () => setImmediate(() => auth.submitCode('bad')) }), { code: 'auth_failed' });
  const cancelled = rejected.auth();
  await assert.rejects(cancelled.login({ onUpdate: () => setImmediate(() => cancelled.cancel()) }), { code: 'cancelled' });
  const foreign = fixture('claude', { loginUrl: 'https://evil.example/oauth' });
  await assert.rejects(foreign.auth().login(), { code: 'auth_failed' });
  assert.deepEqual(foreign.opened, []);
});

test('Codex signs in through app-server and falls back to the device code', async () => {
  const cli = fixture('codex');
  const status = await cli.auth().login();
  assert.deepEqual(status, { provider: 'codex', installed: true, loggedIn: true, method: 'chatgpt', email: 'a@b.test', plan: 'plus' });
  const busy = fixture('codex');
  fs.writeFileSync(path.join(busy.root, 'port-busy'), '');
  const updates = [];
  await busy.auth().login({ onUpdate: update => updates.push(update) });
  assert.equal(updates[0].deviceCode, 'AB-12');
});

test('Codex cancel and timeout stop the flow', async () => {
  const cli = fixture('codex');
  fs.writeFileSync(path.join(cli.root, 'hang'), '');
  const auth = cli.auth();
  await assert.rejects(auth.login({ onUpdate: () => setImmediate(() => auth.cancel()) }), { code: 'cancelled' });
  await assert.rejects(auth.login({ timeoutMs: 1500 }), { code: 'timeout' });
});

test('a missing CLI and unsupported options are reported', async () => {
  const missing = createCliAuth({ provider: 'claude', environment: { PATH: '/nonexistent' } });
  assert.equal((await missing.status()).installed, false);
  await assert.rejects(missing.login(), { code: 'cli_unavailable' });
  assert.throws(() => createCliAuth({ provider: 'grok' }), { code: 'provider_unsupported' });
  await assert.rejects(fixture('codex').auth({ credentialDir: os.tmpdir() }).status(), { code: 'invalid_request' });
});

test('the sidecar signs in while the page only sends the code', { skip: process.platform === 'win32' }, async () => {
  const cli = fixture('claude');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./sidecar.mjs', import.meta.url))], {
    env: { PATH: cli.root, HOME: cli.root, MINIAPP_CLI_PROVIDER: 'claude', MINIAPP_CLI_CWD: cli.root, MINIAPP_CLI_CREDENTIAL_DIR: path.join(cli.root, 'own'), MINIAPP_CLI_OPEN_BROWSER: '0' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const send = (id, method, params = {}) => child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  const rows = [];
  const done = new Promise(resolve => {
    readline.createInterface({ input: child.stdout }).on('line', line => {
      const row = JSON.parse(line);
      rows.push(row);
      if (row.type === 'event') send('code', 'auth.code', { code: 'good' });
      if (row.id === 'login' && row.ok !== undefined) resolve(row);
    });
  });
  send('login', 'auth.login');
  const result = await done;
  child.kill();
  assert.equal(result.result?.loggedIn, true, JSON.stringify(rows));
  assert.equal(rows.find(row => row.type === 'event').event.type, 'auth.url');
});

test('a polled sign-in reports progress, failure and cancel', async () => {
  let finish;
  const auth = {
    login: ({ onUpdate }) => new Promise((resolve, reject) => {
      onUpdate({ type: 'auth.url', url: 'https://auth.openai.com/x', acceptsCode: false });
      finish = { resolve, reject };
    }),
    submitCode: () => false,
    cancel: () => { finish.reject(Object.assign(new Error('Sign-in was cancelled.'), { code: 'cancelled' })); return true; },
  };
  let settled = 0;
  let session;
  session = createCliAuthSession(auth, { onSettled: () => { assert.equal(session.snapshot().signingIn, true); settled += 1; } });
  assert.equal(session.start().url, 'https://auth.openai.com/x');
  assert.equal(session.start().signingIn, true);
  finish.reject(new Error('Port is busy.'));
  await session.done();
  assert.deepEqual([session.snapshot().signingIn, session.snapshot().url, session.snapshot().error, settled], [false, null, 'Port is busy.', 1]);
  assert.equal(session.start().error, null);
  session.cancel();
  await session.done();
  assert.deepEqual([session.snapshot().error, settled], [null, 2]);
});
