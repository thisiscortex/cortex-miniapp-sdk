import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const PROVIDER_ORDER = ['codex', 'claude', 'meta', 'antigravity', 'grok', 'kimi'];
const CORTEX_CODEX_PEER_DIR = path.join(os.tmpdir(), 'cortex-codex-held-threads');
const CODEX_THREAD_ID = /^[0-9a-z-]{8,80}$/i;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function liveCortexHolderMarkers(sessionId) {
  let names;
  try { names = fs.readdirSync(CORTEX_CODEX_PEER_DIR); }
  catch { return []; }
  const prefix = `${sessionId}.`;
  const markers = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.held')) continue;
    const pid = Number(name.slice(prefix.length, -'.held'.length));
    const file = path.join(CORTEX_CODEX_PEER_DIR, name);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid)) markers.push(file);
    else { try { fs.unlinkSync(file); } catch { /* stale marker already gone */ } }
  }
  return markers;
}

async function requestIdleCortexWriterRelease(sessionId, signal) {
  if (!CODEX_THREAD_ID.test(sessionId) || !liveCortexHolderMarkers(sessionId).length) return;
  const request = path.join(CORTEX_CODEX_PEER_DIR, `${sessionId}.release`);
  try { fs.writeFileSync(request, String(process.pid), { mode: 0o600 }); }
  catch { return; }
  try {
    for (let waited = 0; waited < 8_000; waited += 100) {
      if (signal?.aborted) return;
      await new Promise(resolve => setTimeout(resolve, 100));
      if (!liveCortexHolderMarkers(sessionId).length) return;
      if (!fs.existsSync(request)) return;
    }
  } finally {
    try { fs.unlinkSync(request); } catch { /* holder already cleared it */ }
  }
}

function providerEvent(name) {
  return { type: 'provider.event', name: String(name || 'unknown').slice(0, 120) };
}

function startMessage(state, emit) {
  if (state.messageStarted) return;
  state.messageStarted = true;
  emit({ type: 'message.started' });
}

function completeMessage(state, emit, value = state.text) {
  if (typeof value === 'string') state.text = value;
  if (!state.messageStarted && !state.text) return;
  startMessage(state, emit);
  emit({ type: 'message.completed', text: state.text });
  state.messageStarted = false;
}

function appendMessageDelta(state, emit, value) {
  if (typeof value !== 'string' || !value) return;
  startMessage(state, emit);
  state.text += value;
  emit({ type: 'message.delta', text: value });
}

function finishStreamedMessage(state, emit, fallback = '') {
  if (!state.text && fallback) appendMessageDelta(state, emit, fallback);
  if (!state.messageStarted && !state.text) return;
  startMessage(state, emit);
  emit({ type: 'message.completed', text: state.text });
  state.messageStarted = false;
}

function toolEvent(phase, kind) {
  return {
    type: phase === 'started' ? 'tool.started' : 'tool.completed',
    tool: { kind: String(kind || 'unknown').slice(0, 80) },
  };
}

function usageObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function textContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (typeof part.text === 'string') return part.text;
    if (typeof part.content === 'string') return part.content;
    return '';
  }).join('');
}

function privatePromptFile(prefix, prompt) {
  const file = path.join(os.tmpdir(), `${prefix}-${randomUUID()}.md`);
  fs.writeFileSync(file, prompt, { mode: 0o600, flag: 'wx' });
  return {
    file,
    cleanup() { try { fs.unlinkSync(file); } catch { /* best-effort private prompt cleanup */ } },
  };
}

function clientSessionId() {
  return randomUUID();
}


/** Codex reaches the computer-use relay through a per-run MCP server. The approval
 * mode lets an `exec` turn (approval_policy "never") call it without a prompt:
 * the host broker, not Codex, is what decides whether each action is allowed. */
function codexComputerArgs(spec) {
  if (!spec) return [];
  const environment = Object.entries(spec.environment || {}).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(', ');
  return [
    '-c', `mcp_servers.computer_use.command=${JSON.stringify(spec.command)}`,
    '-c', `mcp_servers.computer_use.args=${JSON.stringify(spec.args)}`,
    ...(environment ? ['-c', `mcp_servers.computer_use.env={${environment}}`] : []),
    '-c', 'mcp_servers.computer_use.startup_timeout_sec=20',
    '-c', 'mcp_servers.computer_use.tool_timeout_sec=90',
    '-c', 'mcp_servers.computer_use.default_tools_approval_mode="approve"',
  ];
}

function claudeMcpConfig(spec) {
  if (!spec) return '{"mcpServers":{}}';
  return JSON.stringify({ mcpServers: { computer_use: {
    command: spec.command, args: spec.args, ...(Object.keys(spec.environment || {}).length ? { env: spec.environment } : {}),
  } } });
}

const COMPUTER_TOOL_KIND = 'computer_use';

const codex = {
  id: 'codex',
  label: 'Codex',
  executable: 'codex',
  sandboxes: ['read-only', 'workspace-write'],
  ephemeral: true,
  persistentSessions: true,
  computerUse: true,
  streaming: true,
  beforeRun({ sessionId, signal }) {
    return sessionId ? requestIdleCortexWriterRelease(sessionId, signal) : undefined;
  },
  args({ sandbox, model, ignoreUserConfig, ephemeral, sessionId, computerUse }) {
    if (sessionId) {
      const args = ['exec', 'resume', '--json', '--skip-git-repo-check'];
      if (ignoreUserConfig) args.push('--ignore-user-config', '--ignore-rules');
      args.push(
        '-c', `sandbox_mode="${sandbox}"`,
        '-c', 'approval_policy="never"',
        ...codexComputerArgs(computerUse),
      );
      if (model) args.push('--model', model);
      args.push(sessionId, '-');
      return args;
    }
    const args = ['exec', '--json', '--color', 'never', '--skip-git-repo-check'];
    if (sandbox === 'workspace-write') args.push('--approve-for-me');
    else args.push('--sandbox', 'read-only');
    if (ignoreUserConfig) args.push('--ignore-user-config', '--ignore-rules');
    if (ephemeral) args.push('--ephemeral');
    args.push(...codexComputerArgs(computerUse));
    if (model) args.push('--model', model);
    args.push('-');
    return args;
  },
  stdin(prompt) { return prompt; },
  exitError(code, stderr) {
    if (/thread(?:-store)? conflict:[\s\S]*already has an active writer/i.test(stderr)) {
      const error = new Error('This Codex session is active in Cortex or another Codex client. Wait for its turn to finish, then retry.');
      error.code = 'session_busy';
      error.status = 409;
      return error;
    }
    return null;
  },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.type !== 'string') return;
    if (raw.type === 'thread.started') {
      state.sessionId = typeof raw.thread_id === 'string' ? raw.thread_id : null;
      emit({ type: 'session.started', sessionId: state.sessionId });
      return;
    }
    if (raw.type === 'turn.started') { emit({ type: 'turn.started' }); return; }
    if (raw.type === 'turn.completed') {
      state.usage = usageObject(raw.usage);
      state.completed = true;
      emit({ type: 'turn.completed', usage: state.usage });
      return;
    }
    if (raw.type === 'turn.failed' || raw.type === 'error') {
      emit({ type: 'turn.failed', message: redact(raw.message || raw.error?.message || 'The Codex turn failed.').slice(0, 4000) });
      return;
    }
    const item = raw.item && typeof raw.item === 'object' && !Array.isArray(raw.item) ? raw.item : null;
    if ((raw.type === 'item.started' || raw.type === 'item.completed') && item) {
      if (item.type === 'agent_message') {
        if (raw.type === 'item.started') startMessage(state, emit);
        else completeMessage(state, emit, typeof item.text === 'string' ? item.text : state.text);
      } else emit(toolEvent(raw.type === 'item.started' ? 'started' : 'completed', item.type === 'mcp_tool_call' && item.server === 'computer_use' ? COMPUTER_TOOL_KIND : item.type));
      return;
    }
    emit(providerEvent(raw.type));
  },
};

/** Plan mode lists an MCP tool but denies every call to it (verified live against the
 * claude CLI), so a computer-use run leaves plan mode. Nothing widens: --tools still offers
 * only Read/Glob/Grep (plus Edit/Write when writable) and the one allowed MCP tool, and
 * --permission-prompts none denies anything else. */
function claudePermissionMode(sandbox, computerUse) {
  if (sandbox !== 'read-only') return 'acceptEdits';
  return computerUse ? 'default' : 'plan';
}

const claude = {
  id: 'claude',
  label: 'Claude',
  executable: 'claude',
  sandboxes: ['read-only', 'workspace-write'],
  ephemeral: true,
  persistentSessions: true,
  computerUse: true,
  streaming: true,
  args({ sandbox, model, ignoreUserConfig, ephemeral, sessionId, computerUse }) {
    const args = [
      '-p', ...(sessionId ? ['--resume', sessionId] : []),
      '--input-format', 'text', '--output-format', 'stream-json', '--verbose',
      '--permission-prompts', 'none', '--strict-mcp-config', '--mcp-config', claudeMcpConfig(computerUse),
      '--no-chrome', '--restricted', '--permission-mode', claudePermissionMode(sandbox, computerUse),
      '--tools', sandbox === 'read-only' ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write',
    ];
    if (computerUse) args.push('--allowedTools', 'mcp__computer_use__computer_use');
    // --safe-mode also drops the run's own --mcp-config server (verified live), so a
    // computer-use run ignores user settings/hooks/commands with narrower flags instead.
    if (ignoreUserConfig) args.push(...(computerUse ? ['--setting-sources=', '--disable-slash-commands'] : ['--safe-mode']));
    if (ephemeral) args.push('--no-session-persistence');
    if (model) args.push('--model', model);
    return args;
  },
  stdin(prompt) { return prompt; },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.type !== 'string') return;
    if (raw.type === 'system' && raw.subtype === 'init') {
      state.sessionId = typeof raw.session_id === 'string' ? raw.session_id : null;
      emit({ type: 'session.started', sessionId: state.sessionId });
      emit({ type: 'turn.started' });
      return;
    }
    if (raw.type === 'assistant') {
      const content = Array.isArray(raw.message?.content) ? raw.message.content : [];
      const text = textContent(content.filter(part => part?.type === 'text'));
      for (const part of content) if (part?.type === 'tool_use') emit(toolEvent('started', part.name === 'mcp__computer_use__computer_use' ? COMPUTER_TOOL_KIND : part.name || 'tool'));
      if (text) completeMessage(state, emit, text);
      return;
    }
    if (raw.type === 'result') {
      if (typeof raw.session_id === 'string') state.sessionId = raw.session_id;
      state.usage = usageObject(raw.usage);
      if (raw.is_error === true || raw.subtype === 'error' || raw.terminal_reason === 'api_error') {
        emit({ type: 'turn.failed', message: redact(raw.result || raw.error || 'The Claude turn failed.').slice(0, 4000) });
        return;
      }
      if (typeof raw.result === 'string') completeMessage(state, emit, raw.result);
      state.completed = true;
      emit({ type: 'turn.completed', usage: state.usage });
      return;
    }
    emit(providerEvent(`${raw.type}${raw.subtype ? `.${raw.subtype}` : ''}`));
  },
};

const meta = {
  id: 'meta',
  label: 'Muse Code',
  executable: 'muse',
  sandboxes: ['read-only'],
  ephemeral: true,
  persistentSessions: true,
  computerUse: false,
  streaming: true,
  newSessionId: clientSessionId,
  prepare({ prompt, model, ephemeral, sessionId }) {
    const prepared = privatePromptFile('miniapp-cli-muse-prompt', prompt);
    const args = [
      'exec', '--json', '--prompt-file', prepared.file,
      '--provider', 'meta', '--preset', 'empty',
      '--disable-write', '--disable-shell', '--disable-web-tools', '--disable-reminders',
      '--disable-request-user-input', '--no-foreign-personal-context',
      '--approval-mode', 'never', '--max-model-steps', '1',
    ];
    if (ephemeral) args.push('--no-session-log');
    else if (sessionId) args.push('--session-id', sessionId);
    if (model) args.push('--model', model);
    return { args, stdin: '', cleanup: prepared.cleanup };
  },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const stream = raw.stream && typeof raw.stream === 'object' ? raw.stream : null;
    if (stream?.kind === 'session' && typeof stream.id === 'string' && !state.sessionId) {
      state.sessionId = stream.id;
      emit({ type: 'session.started', sessionId: state.sessionId });
    }
    const type = typeof raw.payload_type === 'string' ? raw.payload_type : '';
    const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : {};
    if (type === 'run.lifecycle.started') { emit({ type: 'turn.started' }); return; }
    if (type === 'run.output.delta') {
      appendMessageDelta(state, emit, typeof payload.text === 'string' ? payload.text : '');
      return;
    }
    if (type === 'run.usage') {
      state.usage = usageObject(payload);
      return;
    }
    if (type === 'run.terminal.completed') {
      finishStreamedMessage(state, emit, typeof payload.text === 'string' ? payload.text : '');
      state.completed = true;
      emit({ type: 'turn.completed', usage: state.usage });
      return;
    }
    if (type.startsWith('run.terminal.') && type !== 'run.terminal.completed') {
      emit({ type: 'turn.failed', message: redact(payload.reason || `Muse Code ended with ${type.slice('run.terminal.'.length)}.`).slice(0, 4000) });
      return;
    }
    const toolKind = typeof payload.tool_name === 'string' ? payload.tool_name
      : typeof payload.name === 'string' && /tool/i.test(type) ? payload.name : '';
    if (toolKind && /(?:started|proposed)$/.test(type)) emit(toolEvent('started', toolKind));
    else if (toolKind && /(?:completed|failed)$/.test(type)) emit(toolEvent('completed', toolKind));
    else if (type) emit(providerEvent(type));
  },
};

const antigravity = {
  id: 'antigravity',
  label: 'Antigravity',
  executable: 'agy',
  sandboxes: ['read-only'],
  ephemeral: false,
  persistentSessions: true,
  computerUse: false,
  streaming: true,
  validatePrompt(prompt) {
    if (/^\s*\//.test(prompt)) {
      const error = new Error('Antigravity slash commands are unavailable through the read-only SDK adapter.');
      error.code = 'invalid_request';
      error.status = 400;
      throw error;
    }
  },
  args({ model, sessionId, timeoutMs }) {
    const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const args = [
      '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--mode', 'plan', '--sandbox', '--print-timeout', `${seconds}s`, '--print=',
    ];
    if (sessionId) args.push('--conversation', sessionId);
    if (model) args.push('--model', model);
    return args;
  },
  stdin(prompt) {
    return `${JSON.stringify({ event: 'user', message: { content: [{ type: 'text', text: prompt }] } })}\n`;
  },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const event = typeof raw.event === 'string' ? raw.event : '';
    if (event === 'init') {
      state.sessionId = typeof raw.conversation_id === 'string' ? raw.conversation_id : null;
      emit({ type: 'session.started', sessionId: state.sessionId });
      emit({ type: 'turn.started' });
      return;
    }
    if (event === 'step_update') {
      const update = raw.step_update && typeof raw.step_update === 'object' ? raw.step_update : {};
      if (update.step_type === 'agent_response') {
        appendMessageDelta(state, emit, typeof update.text_delta === 'string' ? update.text_delta : '');
      } else if (update.step_type && update.step_type !== 'user_input') {
        if (update.state === 'ACTIVE') emit(toolEvent('started', update.step_type));
        else if (update.state === 'DONE') emit(toolEvent('completed', update.step_type));
      }
      return;
    }
    if (event === 'result') {
      const result = raw.result && typeof raw.result === 'object' ? raw.result : {};
      if (typeof result.conversation_id === 'string') state.sessionId = result.conversation_id;
      state.usage = usageObject(result.usage);
      if (result.status !== 'SUCCESS') {
        emit({ type: 'turn.failed', message: redact(result.error || result.response || 'The Antigravity turn failed.').slice(0, 4000) });
        return;
      }
      finishStreamedMessage(state, emit, typeof result.response === 'string' ? result.response : '');
      state.completed = true;
      emit({ type: 'turn.completed', usage: state.usage });
      return;
    }
    if (event) emit(providerEvent(event));
  },
};

const grok = {
  id: 'grok',
  label: 'Grok',
  executable: 'grok',
  sandboxes: ['read-only', 'workspace-write'],
  ephemeral: false,
  persistentSessions: true,
  computerUse: false,
  streaming: true,
  newSessionId: clientSessionId,
  environment() {
    return {
      GROK_DISABLE_AUTOUPDATER: '1',
      GROK_CURSOR_SKILLS_ENABLED: 'false',
      GROK_CLAUDE_SKILLS_ENABLED: 'false',
      GROK_CODEX_SKILLS_ENABLED: 'false',
      GROK_CURSOR_RULES_ENABLED: 'false',
      GROK_CLAUDE_RULES_ENABLED: 'false',
      GROK_CODEX_RULES_ENABLED: 'false',
      GROK_CURSOR_AGENTS_ENABLED: 'false',
      GROK_CLAUDE_AGENTS_ENABLED: 'false',
      GROK_CODEX_AGENTS_ENABLED: 'false',
      GROK_CURSOR_MCPS_ENABLED: 'false',
      GROK_CLAUDE_MCPS_ENABLED: 'false',
      GROK_CODEX_MCPS_ENABLED: 'false',
      GROK_CURSOR_HOOKS_ENABLED: 'false',
      GROK_CLAUDE_HOOKS_ENABLED: 'false',
      GROK_CODEX_HOOKS_ENABLED: 'false',
      GROK_CURSOR_SESSIONS_ENABLED: 'false',
      GROK_CLAUDE_SESSIONS_ENABLED: 'false',
      GROK_CODEX_SESSIONS_ENABLED: 'false',
      GROK_MANAGED_MCPS_ENABLED: 'false',
      GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: 'false',
      GROK_MEMORY: '0',
      GROK_SUBAGENTS: '0',
    };
  },
  prepare({ prompt, sandbox, model, sessionId, resuming, home }) {
    const prepared = privatePromptFile('miniapp-cli-grok-prompt', prompt);
    const writable = sandbox === 'workspace-write';
    const args = [
      '--prompt-file', prepared.file, '--output-format', 'streaming-json',
      resuming ? '--resume' : '--session-id', sessionId,
      '--sandbox', 'strict', '--permission-mode', 'dontAsk', '--no-plan',
      '--always-approve', '--verbatim', '--no-memory', '--no-subagents', '--disable-web-search',
      '--tools', writable ? 'read_file,grep,list_dir,write,search_replace' : 'read_file,grep,list_dir',
      '--disallowed-tools', 'run_terminal_cmd,task,get_task_output,wait_tasks,kill_task,web_search,web_fetch,search_tool,use_tool,CallMcpTool,GetMcpTools,FetchMcpResource,ListMcpResources,workflow',
      '--allow', 'Read(*)',
    ];
    if (writable) args.push('--allow', 'Edit(*)');
    if (home) args.push('--deny', `Read(${path.join(home, '.grok')}/**)`, '--deny', `Edit(${path.join(home, '.grok')}/**)`);
    if (model) args.push('--model', model);
    return { args, stdin: '', cleanup: prepared.cleanup };
  },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const type = typeof raw.type === 'string' ? raw.type : '';
    if (type === 'text') {
      appendMessageDelta(state, emit, typeof raw.data === 'string' ? raw.data : typeof raw.text === 'string' ? raw.text : '');
      return;
    }
    if (type === 'tool' || type === 'tool_call' || type === 'tool_use') {
      emit(toolEvent('started', raw.name || raw.tool_name || raw.tool?.name));
      return;
    }
    if (type === 'end' || type === 'result') {
      if (typeof raw.sessionId === 'string') state.sessionId = raw.sessionId;
      else if (typeof raw.session_id === 'string') state.sessionId = raw.session_id;
      const reason = String(raw.stopReason || raw.stop_reason || '').toLowerCase();
      if (reason && /(?:error|failed|max_turn)/.test(reason)) {
        emit({ type: 'turn.failed', message: redact(raw.message || `Grok ended with ${reason}.`).slice(0, 4000) });
        return;
      }
      finishStreamedMessage(state, emit);
      state.usage = usageObject(raw.usage);
      state.completed = true;
      emit({ type: 'turn.completed', usage: state.usage });
      return;
    }
    if (type === 'error') {
      emit({ type: 'turn.failed', message: redact(raw.message || raw.error || 'The Grok turn failed.').slice(0, 4000) });
      return;
    }
    if (type) emit(providerEvent(type));
  },
};

const kimi = {
  id: 'kimi',
  label: 'Kimi',
  executable: 'kimi',
  sandboxes: ['read-only'],
  ephemeral: false,
  persistentSessions: true,
  computerUse: false,
  streaming: true,
  validatePrompt(prompt) {
    if (/^\s*\//.test(prompt)) {
      const error = new Error('Kimi slash commands are unavailable through the read-only SDK adapter.');
      error.code = 'invalid_request';
      error.status = 400;
      throw error;
    }
  },
  args({ model, sessionId }) {
    const args = ['--print', '--input-format', 'text', '--output-format', 'stream-json', '--plan'];
    if (sessionId) args.push('--session', sessionId);
    if (model) args.push('--model', model);
    return args;
  },
  stdin(prompt) { return prompt; },
  stderr(chunk, state) {
    state.providerStderr = `${state.providerStderr || ''}${chunk}`.slice(-4096);
    const matched = state.providerStderr.match(/To resume this session:\s*kimi\s+-r\s+([0-9a-z-]{8,80})/i);
    if (matched) state.sessionId = matched[1];
  },
  normalize(raw, state, emit, redact) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    if (raw.role === 'assistant') {
      const text = textContent(raw.content);
      if (text) appendMessageDelta(state, emit, text);
      for (const call of Array.isArray(raw.tool_calls) ? raw.tool_calls : []) {
        emit(toolEvent('started', call?.function?.name || call?.name || call?.type));
      }
      return;
    }
    if (raw.role === 'tool') {
      emit(toolEvent('completed', raw.name || 'tool'));
      return;
    }
    if (raw.type === 'error' || raw.error) {
      emit({ type: 'turn.failed', message: redact(raw.message || raw.error || 'The Kimi turn failed.').slice(0, 4000) });
      return;
    }
    emit(providerEvent(raw.type || raw.role || 'kimi.event'));
  },
  finish(state, emit) {
    finishStreamedMessage(state, emit);
    state.completed = true;
    emit({ type: 'turn.completed', usage: state.usage });
  },
};

const adapters = Object.freeze({ codex, claude, meta, antigravity, grok, kimi });

export const CLI_PROVIDERS = Object.freeze([...PROVIDER_ORDER]);

export function providerAdapter(provider) {
  return adapters[provider] || null;
}

export function providerCatalog() {
  return PROVIDER_ORDER.map(id => {
    const adapter = adapters[id];
    return Object.freeze({
      id,
      label: adapter.label,
      executable: adapter.executable,
      sandboxes: Object.freeze([...adapter.sandboxes]),
      ephemeral: adapter.ephemeral,
      persistentSessions: adapter.persistentSessions,
      streaming: adapter.streaming,
      computerUse: adapter.computerUse,
    });
  });
}
