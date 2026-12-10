#!/usr/bin/env node
// Provider-facing stdio MCP relay for computer use. It holds NO authority: it
// reads a private handoff file (pipe endpoint + per-run token), connects to the
// host broker and forwards `tools/list` / `tools/call`. Which apps, whether the
// AI may click, rate limits and the stop switch are all decided by the broker.
// This file never starts a process and never writes a file.
import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';

const handoffPath = process.argv[2];
let socket = null;
let nextId = 0;
const waiting = new Map();

function send(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }

function connect() {
  return new Promise((resolve, reject) => {
    let handoff;
    try { handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8')); }
    catch { reject(new Error('The computer-use handoff is unavailable.')); return; }
    const connection = net.connect(handoff.endpoint);
    let buffer = '';
    connection.setEncoding('utf8');
    connection.once('error', reject);
    connection.once('connect', () => connection.write(`${JSON.stringify({ auth: handoff.token })}\n`));
    connection.on('data', (chunk) => {
      buffer += chunk;
      let boundary;
      while ((boundary = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.ok === true && !socket) { socket = connection; resolve(); continue; }
        const waiter = waiting.get(message.id);
        if (waiter) { waiting.delete(message.id); waiter(message); }
      }
    });
    connection.on('close', () => {
      socket = null;
      for (const waiter of waiting.values()) waiter({ error: 'closed' });
      waiting.clear();
    });
  });
}

function ask(method, args) {
  return new Promise((resolve) => {
    const id = ++nextId;
    waiting.set(id, resolve);
    socket.write(`${JSON.stringify({ id, method, args })}\n`);
  });
}

const failure = (text) => ({ content: [{ type: 'text', text }], isError: true });

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'computer-use', version: '1' } } });
    return;
  }
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return; }
  if (method === 'tools/list') {
    try {
      if (!socket) await connect();
      const reply = await ask('tools', {});
      send({ jsonrpc: '2.0', id, result: { tools: reply.tool ? [reply.tool] : [] } });
    } catch { send({ jsonrpc: '2.0', id, result: { tools: [] } }); }
    return;
  }
  if (method === 'tools/call') {
    if (params?.name !== 'computer_use') { send({ jsonrpc: '2.0', id, result: failure('Only computer_use is available.') }); return; }
    try {
      if (!socket) await connect();
      const reply = await ask('call', params.arguments || {});
      send({ jsonrpc: '2.0', id, result: reply.result || failure('Computer control is unavailable.') });
    } catch { send({ jsonrpc: '2.0', id, result: failure('Computer control is unavailable.') }); }
    return;
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  void handle(message);
});
input.on('close', () => { try { socket?.destroy(); } catch { /* closed */ } process.exit(0); });
