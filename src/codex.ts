import { EventEmitter } from 'node:events';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Duplex } from 'node:stream';
import { type createConnection } from 'node:net';
import WebSocket from 'ws';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { AsyncQuestionReader, type AsyncQuestion } from './async-questions.js';
import { permissionPatchApplied, permissionSignature, validPermissionSettings } from './permission-settings.js';
import { captureClearSettingsSnapshot, clearStartSettings, equivalentClearSettings, ClearSettingsError, type ClearSettingsSnapshot } from './clear-settings.js';
import { daemonVersion, readProxyVersion, relayVersion, type RuntimeInfo } from './runtime-info.js';
import { setTimeout as delay } from 'node:timers/promises';
import { array, object, string, type Codex, type Json, type RpcRequest, type Session, type UserInput, type ModelSettings, type SessionDefaults, type PermissionPatch, type PermissionSnapshot } from './types.js';

const MAX_DISCOVERED_SESSIONS = 64;
export const RECENT_TURNS = 10;
const METADATA_READ_CONCURRENCY = 8;

export class RpcError extends Error {
  constructor(message: string, readonly uncertain: boolean) { super(message); }
}

/** A metadata read reports this exact error when the thread is neither live nor stored. */
export function isMissingThread(error: unknown, threadId: string): boolean {
  return error instanceof RpcError && !error.uncertain &&
    error.message === `Codex rejected the request: thread not loaded: ${threadId}`;
}

export class FirstMessageRequiredError extends RpcError {
  constructor() { super('Send the first message in this session locally in Codex. The relay will connect automatically afterwards.', false); }
}

export class CodexClient extends EventEmitter implements Codex {
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private requests = new Map<string | number, string>();
  private socket?: WebSocket;
  private child?: ChildProcessWithoutNullStreams;
  private closed = false;
  private failure?: Error;
  private questionReaders = new Map<string, AsyncQuestionReader>();
  private permissionSettings = new Map<string, { settings: Json; version: number }>();
  private runtime: RuntimeInfo = { relayVersion, proxyVersion: null, daemonVersion: null, compatibility: 'unknown' };

  constructor() {
    super();
    this.on('notification', (method: string, params: Json) => {
      if (method === 'thread/settings/updated' && this.permissionSettings.has(string(params.threadId))) {
        this.cachePermissions(string(params.threadId), object(params.threadSettings));
      }
    });
  }
  private cachePermissions(threadId: string, settings: Json): void {
    const selected = { cwd: settings.cwd, sandboxPolicy: settings.sandboxPolicy, approvalPolicy: settings.approvalPolicy,
      approvalsReviewer: settings.approvalsReviewer, activePermissionProfile: settings.activePermissionProfile,
      model: settings.model, modelProvider: settings.modelProvider,
      reasoningEffort: settings.reasoningEffort ?? settings.effort ?? null, serviceTier: settings.serviceTier ?? null,
      runtimeWorkspaceRoots: settings.runtimeWorkspaceRoots ?? this.permissionSettings.get(threadId)?.settings.runtimeWorkspaceRoots };
    this.permissionSettings.set(threadId, { settings: structuredClone(selected), version: (this.permissionSettings.get(threadId)?.version ?? 0) + 1 });
  }

  async connect(binary: string, args = ['app-server', 'proxy']): Promise<void> {
    const proxyVersion = readProxyVersion(binary);
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/telegram.*token|bot.*token|relay.*token/iu.test(key)) delete env[key];
    }
    const child = spawn(binary, args, { stdio: 'pipe', shell: false, windowsHide: true, env });
    this.child = child;
    // Proxy is raw WebSocket-over-pipes, not JSONL. HTTP upgrade stays entirely local.
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    child.stderr.resume(); // Do not copy native transcripts or credential-bearing errors into logs.
    const socket = new WebSocket('ws://localhost/', {
      createConnection: (() => stream) as unknown as typeof createConnection,
      perMessageDeflate: false,
      maxPayload: 16 * 1024 * 1024,
      handshakeTimeout: 10_000,
    });
    this.socket = socket;
    socket.on('message', data => {
      try { this.receive(object(JSON.parse(data.toString()))); }
      catch { this.disconnect(new RpcError('Invalid Codex protocol message.', true)); }
    });
    socket.on('error', error => {
      const code = string(object(error).code);
      const message = code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH'
        ? 'Codex response exceeded the 16 MiB transport limit. This is a protocol payload issue, not a stopped daemon.'
        : `Codex proxy transport failed${/^[A-Z0-9_]+$/u.test(code) ? ` (${code})` : ''}. Run doctor to check daemon availability.`;
      this.disconnect(new RpcError(message, true));
    });
    socket.on('close', () => this.disconnect(new RpcError('Codex connection closed; pending writes will not be replayed.', true)));
    child.on('error', () => this.disconnect(new RpcError('Cannot start the native Codex proxy.', false)));
    child.on('exit', () => { if (!this.closed) socket.terminate(); });
    await new Promise<void>((resolve, reject) => {
      const fail = (): void => reject(this.failure ?? new Error('Codex proxy handshake failed. No alternate daemon was started.'));
      socket.once('error', fail);
      socket.once('close', fail);
      socket.once('open', () => { socket.off('error', fail); socket.off('close', fail); resolve(); });
    });
    const initialized = object(await this.call('initialize', {
      clientInfo: { name: 'codex_telegram_relay', title: 'Codex Telegram Relay', version: relayVersion },
      capabilities: { experimentalApi: true, optOutNotificationMethods: ['item/commandExecution/outputDelta', 'item/reasoning/textDelta'] },
    }));
    this.runtime.daemonVersion = daemonVersion(initialized.userAgent);
    socket.send(JSON.stringify({ method: 'initialized' }));
    this.runtime.proxyVersion = await proxyVersion;
  }

  runtimeInfo(): RuntimeInfo { return { ...this.runtime }; }

  async probeReadOnly(): Promise<boolean> {
    this.runtime.compatibility = 'unknown';
    try {
      const result = object(await this.call('thread/loaded/list', {}, 8000));
      if (!Array.isArray(result.data) || result.data.length > 10_000 ||
          !result.data.every(id => typeof id === 'string' && /^[^\s\x00-\x1f\x7f]{1,256}$/u.test(id)) || this.closed) return false;
      this.runtime.compatibility = 'verified';
      return true;
    } catch { return false; }
  }

  private receive(message: Json): void {
    if (typeof message.method === 'string') {
      const params = object(message.params);
      if (typeof message.id === 'string' || typeof message.id === 'number') {
        this.requests.set(message.id, string(params.threadId));
        this.emit('request', { id: message.id, method: message.method, params } satisfies RpcRequest);
      } else {
        if (message.method === 'serverRequest/resolved') {
          const id = params.requestId;
          if (typeof id === 'string' || typeof id === 'number') this.requests.delete(id);
        }
        this.emit('notification', message.method, params);
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new RpcError('Codex rejected the request: ' + string(object(message.error).message).slice(0, 300), false));
    else pending.resolve(message.result);
  }

  call(method: string, params: Json, timeoutMs = 20_000): Promise<unknown> {
    if (this.closed || this.socket?.readyState !== WebSocket.OPEN) return Promise.reject(new RpcError('Codex is disconnected.', false));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new RpcError('Codex request timed out; its effect is uncertain. Check the terminal before retrying.', true)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.send(JSON.stringify({ id, method, params }), error => {
        if (error) { clearTimeout(timer); this.pending.delete(id); reject(new RpcError('Codex write failed; its effect is uncertain.', true)); }
      });
    });
  }

  async loaded(): Promise<string[]> {
    return [...new Set(array(object(await this.call('thread/loaded/list', {})).data).filter((id): id is string => typeof id === 'string'))];
  }

  async list(eligible: (session: Session) => boolean = () => true): Promise<Session[]> {
    const loaded = await this.loaded();
    const loadedSet = new Set(loaded);
    for (const id of this.questionReaders.keys()) if (!loadedSet.has(id)) this.questionReaders.delete(id);
    for (const id of this.permissionSettings.keys()) if (!loadedSet.has(id)) this.permissionSettings.delete(id);
    const result: Session[] = [];
    // Bound concurrent metadata reads, not the number of ineligible contexts we can skip.
    for (let offset = 0; offset < loaded.length; offset += METADATA_READ_CONCURRENCY) {
      const ids = loaded.slice(offset, offset + METADATA_READ_CONCURRENCY);
      const batch = await Promise.allSettled(ids.map(id => this.read(id)));
      for (let index = 0; index < batch.length; index++) {
        const read = batch[index]!;
        if (read.status === 'rejected') {
          if (read.reason instanceof RpcError && read.reason.uncertain) throw read.reason;
          this.emit('sessionUnavailable', ids[index]!); continue;
        }
        const thread = read.value;
        if (!['cli', 'vscode', 'appServer'].includes(string(thread.source)) || thread.ephemeral === true || thread.parentThreadId || thread.canAcceptDirectInput === false || !string(thread.cwd) || ('path' in thread && !thread.path)) continue;
        const session: Session = { id: ids[index]!, cwd: string(thread.cwd), name: string(thread.name), status: string(object(thread.status).type) };
        if (typeof thread.threadSource === 'string') session.threadSource = thread.threadSource;
        if (typeof thread.createdAt === 'number') session.createdAt = thread.createdAt;
        if (!eligible(session)) continue;
        if (result.length === MAX_DISCOVERED_SESSIONS) { this.emit('discoveryLimit', MAX_DISCOVERED_SESSIONS); return result; }
        result.push(session);
      }
      await new Promise<void>(done => setImmediate(done));
    }
    return result;
  }

  async read(threadId: string, timeoutMs?: number): Promise<Json> { return object(object(await this.call('thread/read', { threadId }, timeoutMs)).thread); }
  async captureClearSettings(threadId: string, cwd: string): Promise<ClearSettingsSnapshot> {
    const before = this.permissionSettings.get(threadId)?.version;
    const result = object(await this.call('thread/resume', { threadId, excludeTurns: true }));
    if (object(result.thread).id !== threadId) throw new ClearSettingsError('Native permission snapshot returned another session.');
    if (this.permissionSettings.get(threadId)?.version !== before) throw new RpcError('Native permissions changed while checking the session. Retry /clear.', false);
    const settings = { ...result, sandboxPolicy: result.sandbox };
    try {
      const snapshot = captureClearSettingsSnapshot(settings, cwd);
      this.cachePermissions(threadId, settings);
      return snapshot;
    } catch (error) {
      if (error instanceof ClearSettingsError) throw error;
      throw new RpcError(error instanceof Error ? error.message : 'Native permissions cannot be transferred safely.', false);
    }
  }
  async validateClearSettings(threadId: string, snapshot: ClearSettingsSnapshot): Promise<void> {
    const actual = await this.captureClearSettings(threadId, string(snapshot.settings.cwd));
    if (!equivalentClearSettings(snapshot, actual.settings)) throw new ClearSettingsError('The native permissions differ from the saved /clear selection. The topic was not switched.');
  }
  clearSettingsCurrent(threadId: string, snapshot: ClearSettingsSnapshot): boolean {
    const settings = this.permissionSettings.get(threadId)?.settings;
    if (this.closed || !settings) return false;
    try { return equivalentClearSettings(snapshot, settings); } catch { return false; }
  }
  async createThread(cwd: string, marker: string, source?: 'clear', snapshot?: ClearSettingsSnapshot, defaults?: SessionDefaults): Promise<Json> {
    if (snapshot && source !== 'clear') throw new RpcError('Permission carryover is only supported for /clear.', false);
    if (source && defaults) throw new RpcError('Cannot mix /new defaults with /clear.', false);
    const model = defaults?.model, profile = defaults?.permissions;
    let overrides: Json = {
      ...(model ? { model: model.model, serviceTier: model.serviceTier, allowProviderModelFallback: false,
        ...(model.effort ? { config: { model_reasoning_effort: model.effort } } : {}) } : {}),
      ...(profile ? { permissions: profile.permissions, approvalPolicy: profile.approvalPolicy, approvalsReviewer: profile.approvalsReviewer } : {}),
    };
    if (snapshot) {
      try { overrides = clearStartSettings(snapshot, cwd); }
      catch (error) { throw new RpcError(error instanceof Error ? error.message : 'Invalid permission snapshot.', false); }
    }
    const result = object(await this.call('thread/start', { ...overrides, cwd, ephemeral: false, threadSource: marker, ...(source ? { sessionStartSource: source } : {}) }));
    const thread = object(result.thread);
    // Return the known native ID before any settings qualification; callers durably record it first.
    if (string(thread.id)) this.cachePermissions(string(thread.id), { ...result, sandboxPolicy: result.sandbox });
    return thread;
  }
  async unsubscribe(threadId: string): Promise<void> {
    const result = object(await this.call('thread/unsubscribe', { threadId }));
    if (!['unsubscribed', 'notSubscribed', 'notLoaded'].includes(String(result.status))) throw new RpcError('Native subscription cleanup could not be confirmed.', true);
    this.permissionSettings.delete(threadId); this.questionReaders.delete(threadId);
  }
  async archive(threadId: string): Promise<void> {
    await this.call('thread/archive', { threadId });
    this.permissionSettings.delete(threadId); this.questionReaders.delete(threadId);
  }
  async interrupt(threadId: string, turnId: string): Promise<void> { await this.call('turn/interrupt', { threadId, turnId }); }
  async setThreadName(threadId: string, name: string): Promise<void> { await this.call('thread/name/set', { threadId, name }); }
  async nonArchivedThread(threadId: string, timeoutMs?: number): Promise<Json | undefined> {
    const thread = await this.read(threadId, timeoutMs);
    const path = string(thread.path);
    if (!path || (await lstat(path)).isSymbolicLink()) throw new RpcError('The saved native history path could not be verified.', false);
    const target = await realpath(path);
    const home = await realpath(process.env.CODEX_HOME ?? join(homedir(), '.codex'));
    const diff = relative(join(home, 'sessions'), target);
    if (!isAbsolute(diff) && diff !== '..' && !diff.startsWith(`..${sep}`) && diff && target.endsWith('.jsonl')) return thread;
    const archived = relative(join(home, 'archived_sessions'), target);
    if (!isAbsolute(archived) && archived !== '..' && !archived.startsWith(`..${sep}`) && archived) return undefined;
    throw new RpcError('Native history is outside the verified sessions directory.', false);
  }
  async storedThreads(cwd: string): Promise<Json[]> {
    const result: Json[] = []; const cursors = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = object(await this.call('thread/list', { cwd, archived: false, limit: 100,
        sourceKinds: ['cli', 'vscode', 'appServer'], ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(response.data)) throw new RpcError('Invalid stored-session response.', false);
      result.push(...response.data.map(object));
      if (response.nextCursor == null) return result;
      cursor = string(response.nextCursor);
      if (!cursor || cursors.has(cursor)) throw new RpcError('Invalid stored-session cursor.', false);
      cursors.add(cursor);
    }
    throw new RpcError('Stored-session scan was incomplete. Creation will not be repeated.', false);
  }
  async findCreatedThread(cwd: string, marker: string): Promise<Json | undefined> {
    const loaded = await this.loaded();
    if (loaded.length > 512) throw new RpcError('Loaded-session scan was incomplete.', false);
    const candidates = new Map<string, Json>();
    for (let offset = 0; offset < loaded.length; offset += METADATA_READ_CONCURRENCY) {
      for (const thread of await Promise.all(loaded.slice(offset, offset + METADATA_READ_CONCURRENCY).map(id => this.read(id)))) {
        if (thread.cwd === cwd && thread.threadSource === marker) candidates.set(string(thread.id), thread);
      }
    }
    for (const metadata of await this.storedThreads(cwd)) {
      const thread = metadata.threadSource === undefined ? await this.read(string(metadata.id)) : metadata;
      if (thread.cwd === cwd && thread.threadSource === marker) candidates.set(string(thread.id), thread);
    }
    if (candidates.size > 1) throw new RpcError('Multiple threads match this creation operation. Check Codex locally.', false);
    return [...candidates.values()][0];
  }
  async rateLimits(): Promise<Json> { return object(await this.call('account/rateLimits/read', {}, 8_000)); }
  async models(): Promise<Json[]> {
    const models: Json[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = object(await this.call('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(result.data)) throw new RpcError('Codex returned an invalid model catalog.', false);
      models.push(...result.data.map(object));
      if (models.length > 512) throw new RpcError('The model catalog exceeds the relay limit of 512 entries.', false);
      if (result.nextCursor == null) return models;
      cursor = string(result.nextCursor);
      if (!cursor || seen.has(cursor)) throw new RpcError('Codex returned an invalid model catalog cursor.', false);
      seen.add(cursor);
    }
    throw new RpcError('The model catalog exceeded the pagination limit.', false);
  }
  async updateSettings(threadId: string, settings: ModelSettings): Promise<void> {
    const previous = this.permissionSettings.get(threadId);
    if (!previous) throw new RpcError('Current session settings are unavailable. Reconnect the relay.', false);
    await this.call('thread/settings/update', { threadId, model: settings.model,
      ...(settings.effort === undefined ? {} : { effort: settings.effort }), serviceTier: settings.serviceTier });
    // Require the applied values from thread/settings/updated before persisting a selection.
    const deadline = Date.now() + 2000;
    do {
      const current = this.permissionSettings.get(threadId);
      if (current && current.version > previous.version && current.settings.model === settings.model &&
          (!settings.effort || current.settings.reasoningEffort === settings.effort) &&
          (current.settings.serviceTier ?? 'default') === settings.serviceTier) return;
      await delay(20);
    } while (Date.now() < deadline);
    throw new RpcError('The applied model settings could not be confirmed.', true);
  }
  private async catalogPages(method: string, params: Json): Promise<Json[]> {
    const items: Json[] = []; const cursors = new Set<string>(); let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = object(await this.call(method, { ...params, limit: 100, ...(cursor ? { cursor } : {}) }, 8_000));
      if (!Array.isArray(response.data)) throw new RpcError('Invalid native permissions catalog.', false);
      items.push(...response.data.map(object));
      if (items.length > 512) throw new RpcError('Native permissions catalog is too large.', false);
      if (response.nextCursor == null) return items;
      cursor = string(response.nextCursor);
      if (!cursor || cursors.has(cursor)) throw new RpcError('Invalid permissions catalog cursor.', false);
      cursors.add(cursor);
    }
    throw new RpcError('Permissions catalog scan was incomplete.', false);
  }
  permissionState(threadId: string): Json | undefined {
    const settings = this.permissionSettings.get(threadId)?.settings;
    return settings && validPermissionSettings(settings) ? structuredClone(settings) : undefined;
  }
  async permissionCatalog(threadId: string, cwd: string): Promise<PermissionSnapshot> {
    const catalog = await this.creationPermissions(cwd, threadId);
    const cached = this.permissionSettings.get(threadId)?.settings;
    if (!cached || cached.cwd !== cwd || !validPermissionSettings(cached)) throw new RpcError('Current native session permissions are unavailable. Reconnect the relay.', false);
    return { ...catalog, settings: structuredClone(cached) };
  }
  async creationPermissions(cwd: string, threadId?: string): Promise<PermissionSnapshot> {
    const results = await Promise.all([
      this.catalogPages('permissionProfile/list', { cwd }),
      this.call('configRequirements/read', {}, 8_000),
      this.catalogPages('experimentalFeature/list', threadId ? { threadId } : {}),
    ]);
    const requirements = object(results[1]);
    if (!('requirements' in requirements) || requirements.requirements !== null &&
        (typeof requirements.requirements !== 'object' || Array.isArray(requirements.requirements))) throw new RpcError('Native requirements could not be verified.', false);
    return { settings: {}, profiles: results[0], requirements: object(requirements.requirements),
      autoReview: results[2].some(feature => feature.name === 'guardian_approval' && feature.enabled === true) };
  }
  async updatePermissions(threadId: string, patch: PermissionPatch, expected: string): Promise<void> {
    const before = this.permissionSettings.get(threadId);
    if (!before || !validPermissionSettings(before.settings) || permissionSignature(before.settings) !== expected) throw new RpcError('Session permissions changed. Reopen /permissions.', false);
    const params: Json = { threadId };
    if (patch.permissions !== undefined) {
      if (!patch.permissions || patch.permissions.length > 256 || /[\x00-\x1f\x7f]/u.test(patch.permissions)) throw new RpcError('Invalid permissions profile.', false);
      params.permissions = patch.permissions;
    }
    if (patch.approvalPolicy !== undefined) {
      if (!['on-request', 'never'].includes(patch.approvalPolicy)) throw new RpcError('Invalid approval policy.', false);
      params.approvalPolicy = patch.approvalPolicy;
    }
    if (patch.approvalsReviewer !== undefined) {
      if (!['user', 'auto_review'].includes(patch.approvalsReviewer)) throw new RpcError('Invalid approval reviewer.', false);
      params.approvalsReviewer = patch.approvalsReviewer;
    }
    if (Object.keys(params).length === 1) throw new RpcError('No permission setting was selected.', false);
    await this.call('thread/settings/update', params);
    const deadline = Date.now() + 2_000;
    do {
      const current = this.permissionSettings.get(threadId);
      if (current && current.version > before.version && permissionPatchApplied(current.settings, patch)) return;
      await delay(20);
    } while (Date.now() < deadline);
    throw new RpcError('The permission update was acknowledged but its applied settings could not be confirmed.', true);
  }
  async asyncQuestions(threadId: string, historySinceMs?: number, answeredCallIds: readonly string[] = []): Promise<AsyncQuestion[]> {
    const thread = await this.read(threadId);
    const path = string(thread.path);
    const turn = (await this.turns(threadId))[0];
    if (!turn || !path || typeof turn.startedAt !== 'number') { this.questionReaders.delete(threadId); return []; }
    const sessionsRoot = await realpath(join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions'));
    const target = await realpath(path);
    const diff = relative(sessionsRoot, target);
    if (!diff || isAbsolute(diff) || diff === '..' || diff.startsWith(`..${sep}`) || !target.endsWith('.jsonl') || (await lstat(path)).isSymbolicLink()) throw new Error('Native question journal is outside the Codex sessions directory.');
    let reader = this.questionReaders.get(threadId);
    if (!reader) { reader = new AsyncQuestionReader(); this.questionReaders.set(threadId, reader); }
    const since = historySinceMs === undefined ? Math.max(turn.startedAt * 1000, Date.now() - 7 * 24 * 60 * 60 * 1000) : Math.min(turn.startedAt * 1000, historySinceMs);
    return reader.read(target, string(turn.id), since, answeredCallIds);
  }
  async attach(threadId: string): Promise<Json> {
    // Deliberately omit cwd/model/instructions/approval/sandbox/permissions overrides.
    const result = object(await this.call('thread/resume', { threadId, excludeTurns: true }));
    const thread = object(result.thread);
    if (thread.id === threadId) this.cachePermissions(threadId, { ...result, sandboxPolicy: result.sandbox });
    return thread;
  }
  async turns(threadId: string, timeoutMs?: number): Promise<Json[]> {
    try {
      // Display summaries retain agent replies while excluding enormous historical tool outputs.
      return array(object(await this.call('thread/turns/list', { threadId, limit: RECENT_TURNS, sortDirection: 'desc', itemsView: 'summary' }, timeoutMs)).data).map(object);
    } catch (error) {
      // A reserved rollout path is not proof of materialization. Keep this state distinct from readable empty history.
      if (error instanceof RpcError && !error.uncertain &&
          error.message === `Codex rejected the request: thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`) throw new FirstMessageRequiredError();
      throw error;
    }
  }
  async recentTurnItems(threadId: string, turnId: string): Promise<Json[]> {
    const result = object(await this.call('thread/items/list', { threadId, turnId, limit: 32, sortDirection: 'desc' }, 2500));
    return array(result.data).map(object).filter(entry => entry.turnId === turnId).map(entry => object(entry.item)).reverse();
  }
  start(threadId: string, text: string | UserInput[]): Promise<unknown> {
    return this.call('turn/start', { threadId, input: typeof text === 'string' ? [{ type: 'text', text }] : text });
  }
  steer(threadId: string, turnId: string, text: string | UserInput[]): Promise<unknown> {
    return this.call('turn/steer', { threadId, expectedTurnId: turnId, input: typeof text === 'string' ? [{ type: 'text', text }] : text });
  }
  hasRequest(id: string | number): boolean { return this.requests.has(id); }
  hasThreadRequest(threadId: string): boolean {
    for (const id of this.requests.values()) if (id === threadId) return true;
    return false;
  }
  async respond(id: string | number, result: Json): Promise<void> {
    if (!this.requests.has(id) || this.socket?.readyState !== WebSocket.OPEN) throw new Error('This native request is no longer pending.');
    this.requests.delete(id);
    await new Promise<void>((resolve, reject) => this.socket!.send(JSON.stringify({ id, result }), error => error ? reject(new RpcError('Native response delivery is uncertain.', true)) : resolve()));
  }
  close(): void { this.closed = true; this.socket?.terminate(); this.child?.kill(); this.disconnect(new RpcError('Codex disconnected.', true)); }
  private disconnect(error: Error): void {
    this.runtime.compatibility = 'unknown';
    this.failure ??= error;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear(); this.requests.clear(); this.permissionSettings.clear();
    if (!this.closed) { this.closed = true; this.child?.kill(); this.emit('disconnected', this.failure); }
  }
}
