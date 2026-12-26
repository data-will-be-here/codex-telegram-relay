// A real HTTP/WebSocket peer behind stdio, used only by transport integration tests.
import http from 'node:http';
import net from 'node:net';
import { WebSocketServer } from 'ws';
const server = http.createServer();
const wss = new WebSocketServer({ server });
const records = [];
const initializeArgument = process.argv.find(argument => argument.startsWith('--initialize-result='));
const initializeResult = initializeArgument ? JSON.parse(initializeArgument.slice('--initialize-result='.length)) :
  { userAgent: 'codex-tui/0.169.1 (test peer)', codexHome: 'PRIVATE_NATIVE_HOME', platformFamily: 'windows', platformOs: 'windows' };
let discoveryThreads;
let runtimeLoadedResult;
const discovery = new URL(import.meta.url).searchParams.get('discovery');
if (discovery === 'unavailable') runtimeLoadedResult = { data: ['PRIVATE_UNAVAILABLE', 'PRIVATE_AVAILABLE'] };
if (discovery === 'overflow') runtimeLoadedResult = { data: Array.from({ length: 65 }, (_, i) => `PRIVATE_SESSION_${i}`) };
let runtimeLoadedError = false;
const waitingThreads = new Set(['empty']);
const histories = new Map();
const historyErrors = new Map();
const pendingRequests = new Map();
let deferReplay = false;
const deferredReplays = [];
let modelPages = [{ cursor: null, response: { data: [], nextCursor: null } }];
let rateLimits = {};
let rateLimitsError;
const modelSettings = new Map();
const permissionSettings = new Map();
let permissionPages = [{ cursor: null, response: { data: [':read-only', ':workspace', ':danger-full-access'].map(id => ({ id, allowed: true, description: null })), nextCursor: null } }];
let permissionRequirements = null;
let permissionFeatures = [{ name: 'guardian_approval', enabled: true }];
let permissionAcknowledgementOnly = false;
let startPermissionOverrides = {};
function currentPermissions(id) {
  if (!permissionSettings.has(id)) permissionSettings.set(id, { cwd: process.cwd(), runtimeWorkspaceRoots: [process.cwd()],
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    activePermissionProfile: { id: ':workspace' }, approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'test-model', modelProvider: 'openai' });
  return permissionSettings.get(id);
}
wss.on('connection', ws => ws.on('message', bytes => {
  const message = JSON.parse(bytes.toString());
  if (!message.method) { records.push(message); pendingRequests.delete(message.id); return; }
  if (message.id === undefined) return;
  records.push(message);
  let result = {};
  if (message.method === 'initialize') result = initializeResult;
  if (message.method === 'test/runtime') {
    if ('loadedResult' in message.params) runtimeLoadedResult = message.params.loadedResult;
    runtimeLoadedError = message.params.loadedError === true;
  }
  if (message.method === 'test/permissions') {
    if (message.params.settings) permissionSettings.set(message.params.threadId ?? 'a', message.params.settings);
    if (message.params.startOverrides) startPermissionOverrides = message.params.startOverrides;
    if (message.params.pages) permissionPages = message.params.pages;
    if ('requirements' in message.params) permissionRequirements = message.params.requirements;
    if (message.params.features) permissionFeatures = message.params.features;
    permissionAcknowledgementOnly = message.params.acknowledgementOnly === true;
  }
  if (message.method === 'permissionProfile/list') result = permissionPages.find(page => page.cursor === (message.params.cursor ?? null))?.response ?? { data: [], nextCursor: null };
  if (message.method === 'configRequirements/read') result = { requirements: permissionRequirements };
  if (message.method === 'experimentalFeature/list') result = { data: permissionFeatures, nextCursor: null };
  if (message.method === 'thread/settings/update' && ('permissions' in message.params || 'approvalsReviewer' in message.params)) {
    if (!permissionAcknowledgementOnly) {
      const settings = currentPermissions(message.params.threadId);
      if (message.params.permissions) {
        settings.activePermissionProfile = { id: message.params.permissions };
        settings.sandboxPolicy = { type: message.params.permissions === ':danger-full-access' ? 'dangerFullAccess' :
          message.params.permissions === ':read-only' ? 'readOnly' : 'workspaceWrite' };
      }
      if (message.params.approvalPolicy) settings.approvalPolicy = message.params.approvalPolicy;
      if (message.params.approvalsReviewer) settings.approvalsReviewer = message.params.approvalsReviewer;
      ws.send(JSON.stringify({ method: 'thread/settings/updated', params: { threadId: message.params.threadId, threadSettings: settings } }));
    }
  }
  if (message.method === 'test/rateLimits') { rateLimits = message.params.response ?? {}; rateLimitsError = message.params.error; }
  if (message.method === 'account/rateLimits/read') {
    if (rateLimitsError) { ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: rateLimitsError } })); return; }
    result = rateLimits;
  }
  if (message.method === 'test/models') modelPages = message.params.pages;
  if (message.method === 'model/list') result = modelPages.find(p => p.cursor === (message.params.cursor ?? null))?.response ?? { data: [], nextCursor: null };
  if (message.method === 'thread/settings/update' && message.params.model && !permissionAcknowledgementOnly) {
    const { threadId, model, effort, serviceTier } = message.params;
    modelSettings.set(threadId, message.params);
    const settings = Object.assign(currentPermissions(threadId), { model, effort, serviceTier });
    ws.send(JSON.stringify({ method: 'thread/settings/updated', params: { threadId, threadSettings: settings } }));
  }
  if (message.method === 'test/discovery') discoveryThreads = message.params.threads;
  if (message.method === 'test/waiting') waitingThreads.add(message.params.threadId);
  if (message.method === 'test/historyError') historyErrors.set(message.params.threadId, message.params.message);
  if (message.method === 'test/materialize') {
    waitingThreads.delete(message.params.threadId);
    if (message.params.turns) histories.set(message.params.threadId, message.params.turns);
  }
  if (message.method === 'thread/loaded/list') result = { data: ['a', 'b', 'worker', 'empty', 'ephemeral'] };
  if (message.method === 'thread/loaded/list' && discoveryThreads) result = { data: discoveryThreads.map(thread => thread.id) };
  if (message.method === 'thread/loaded/list' && runtimeLoadedResult !== undefined) result = runtimeLoadedResult;
  if (message.method === 'thread/loaded/list' && runtimeLoadedError) {
    ws.send(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Read-only probe unavailable.' } })); return;
  }
  if (message.method === 'thread/read') result = { thread: { id: message.params.threadId, source: message.params.threadId === 'worker' ? { subAgent: {} } : message.params.threadId === 'a' ? 'cli' : 'vscode', cwd: process.cwd(), status: { type: 'idle' }, path: message.params.threadId === 'empty' ? null : '/synthetic/history', ephemeral: message.params.threadId === 'ephemeral' } };
  if (message.method === 'thread/read' && discovery === 'unavailable' && message.params.threadId === 'PRIVATE_UNAVAILABLE') {
    ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: 'PRIVATE_METADATA_ERROR' } })); return;
  }
  if (message.method === 'thread/read' && discoveryThreads) result = { thread: discoveryThreads.find(thread => thread.id === message.params.threadId) };
  if (message.method === 'thread/read' && result.thread && modelSettings.has(message.params.threadId)) {
    const settings = modelSettings.get(message.params.threadId);
    result.thread = { ...result.thread, model: settings.model, reasoningEffort: settings.effort };
  }
  if (message.method === 'thread/resume') {
    const settings = currentPermissions(message.params.threadId);
    result = { ...settings, sandbox: settings.sandboxPolicy, thread: { id: message.params.threadId } };
  }
  if (message.method === 'thread/start') {
    const settings = structuredClone(currentPermissions('new-thread'));
    settings.cwd = message.params.cwd;
    if (message.params.permissions) settings.activePermissionProfile = { id: message.params.permissions, extends: null };
    if (message.params.approvalPolicy) settings.approvalPolicy = message.params.approvalPolicy;
    if (message.params.approvalsReviewer) settings.approvalsReviewer = message.params.approvalsReviewer;
    if (message.params.runtimeWorkspaceRoots) settings.runtimeWorkspaceRoots = message.params.runtimeWorkspaceRoots;
    if (message.params.permissions === ':danger-full-access') settings.sandboxPolicy = { type: 'dangerFullAccess' };
    if (message.params.permissions === ':read-only') settings.sandboxPolicy = { type: 'readOnly', networkAccess: false };
    const workspace = message.params.config?.sandbox_workspace_write;
    if (workspace) settings.sandboxPolicy = { type: 'workspaceWrite', writableRoots: workspace.writable_roots,
      networkAccess: workspace.network_access, excludeTmpdirEnvVar: workspace.exclude_tmpdir_env_var, excludeSlashTmp: workspace.exclude_slash_tmp };
    Object.assign(settings, startPermissionOverrides);
    permissionSettings.set('new-thread', settings);
    result = { ...settings, sandbox: settings.sandboxPolicy, thread: { id: 'new-thread', cwd: settings.cwd, source: 'cli', status: { type: 'idle' } } };
  }
  if (message.method === 'thread/unsubscribe') result = { status: 'unsubscribed' };
  if (message.method === 'thread/turns/list') result = { data: [] };
  if (message.method === 'thread/turns/list' && histories.has(message.params.threadId)) result = { data: histories.get(message.params.threadId) };
  if (message.method === 'thread/turns/list' && message.params.threadId === 'large') result = { data: [{ id: 'large-turn', status: 'completed', items: message.params.itemsView === 'full' ? [{ type: 'commandExecution', aggregatedOutput: 'x'.repeat(17 * 1024 * 1024) }] : [{ type: 'agentMessage', phase: 'final_answer', text: 'Display summary' }] }] };
  if (message.method === 'thread/turns/list' && historyErrors.has(message.params.threadId)) {
    ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: historyErrors.get(message.params.threadId) } })); return;
  }
  if (message.method === 'thread/turns/list' && waitingThreads.has(message.params.threadId)) {
    ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: `thread ${message.params.threadId} is not materialized yet; thread/turns/list is unavailable before first user message` } })); return;
  }
  if (message.method === 'thread/resume' && waitingThreads.has(message.params.threadId)) {
    ws.send(JSON.stringify({ id: message.id, error: { code: -32600, message: `no rollout found for thread id ${message.params.threadId}` } })); return;
  }
  if (message.method === 'test/deferReplay') deferReplay = true;
  if (message.method === 'test/records') {
    for (const request of deferredReplays.splice(0)) ws.send(JSON.stringify(request));
    result = records;
  }
  if (message.method === 'test/timeout') return;
  if (message.method === 'test/oversized') result = { output: 'x'.repeat(17 * 1024 * 1024) };
  if (message.method === 'test/request') {
    const request = message.params.request ?? { id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'a', command: 'echo safe' } };
    pendingRequests.set(request.id, request);
    if (message.params.emit !== false) ws.send(JSON.stringify(request));
  }
  if (message.method === 'test/resolved') {
    pendingRequests.delete('approval-1');
    ws.send(JSON.stringify({ method: 'serverRequest/resolved', params: { threadId: 'a', requestId: 'approval-1' } }));
  }
  if (message.method === 'test/notification') {
    if (message.params.method === 'serverRequest/resolved') pendingRequests.delete(message.params.params.requestId);
    if (message.params.method === 'turn/completed') {
      for (const [id, request] of pendingRequests) if (request.params.threadId === message.params.params.threadId && request.params.turnId === message.params.params.turn.id) pendingRequests.delete(id);
    }
    ws.send(JSON.stringify({ method: message.params.method, params: message.params.params }));
  }
  if (message.method === 'test/stream') {
    const params = { threadId: 'a', turnId: 'turn-1' };
    ws.send(JSON.stringify({ method: 'item/started', params: { ...params, item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: '' } } }));
    ws.send(JSON.stringify({ method: 'item/agentMessage/delta', params: { ...params, itemId: 'answer', delta: 'Streamed answer' } }));
    ws.send(JSON.stringify({ method: 'item/completed', params: { ...params, item: { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: 'Streamed answer' } } }));
  }
  ws.send(JSON.stringify({ id: message.id, result }));
  if (message.method === 'thread/resume') {
    for (const request of pendingRequests.values()) if (request.params.threadId === message.params.threadId) {
      if (deferReplay) deferredReplays.push(request);
      else ws.send(JSON.stringify(request));
    }
  }
}));
server.listen(0, '127.0.0.1', () => {
  const socket = net.connect(server.address().port, '127.0.0.1');
  process.stdin.pipe(socket); socket.pipe(process.stdout);
  socket.on('close', () => { wss.close(); server.close(); });
});
