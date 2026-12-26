import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { State } from '../src/state.js';
import { Bridge } from '../src/bridge.js';
import { Outbox } from '../src/telegram.js';
import { permissionSignature } from '../src/permission-settings.js';
import { RpcError } from '../src/codex.js';
import { ClearSettingsError, captureClearSettingsSnapshot, equivalentClearSettings, type ClearSettingsSnapshot } from '../src/clear-settings.js';
import { array, object, string, type Codex, type Json, type Session, type Telegram, type MessageMode, type UserInput, type ModelSettings, type PermissionPatch, type PermissionSnapshot } from '../src/types.js';

// Batch only the fixture writes. Each entry still goes through State.enqueue,
// and the transaction ends before any delivery, capacity probe or restart.
export function seedQueue(state: State, count: number, entry: (index: number) => [string, number, string]): void {
  if (!count) return;
  const db = state['db'];
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < count - 1; i++) state.enqueue(...entry(i));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Exercise the final slot with an ordinary standalone write.
  state.enqueue(...entry(count - 1));
}

export function messageBody(message: Json): string {
  const text = string(message.text);
  return text.startsWith('» ') ? text.slice(text.indexOf('\n\n') + 2) : text;
}

export function approvalBody(message: Json): string {
  const review = array(message.entities).map(object).find(entity => entity.type === 'expandable_blockquote' || entity.type === 'spoiler');
  return review ? string(message.text).slice(Number(review.offset), Number(review.offset) + Number(review.length)) :
    messageBody(message).replace(/^🔐 Approval [^\n]+\n\n/u, '');
}

export function temporary(): { dir: string; close: () => void } {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, 'codex-relay-test-'));
  return { dir, close: () => {
    const target = realpathSync(dir);
    if (dirname(target) !== resolve(base) || !basename(target).startsWith('codex-relay-test-')) throw new Error('Unsafe test cleanup path.');
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}

export class FakeCodex implements Codex {
  permissionProfiles: Json[] = [':read-only', ':workspace', ':danger-full-access'].map(id => ({ id, allowed: true, description: null }));
  permissionStates = new Map<string, Json>();
  permissionRequirements: Json = {};
  autoReview = true;
  permissionReads = 0;
  loaded?: () => Promise<string[]>;
  interrupt?: (threadId: string, turnId: string) => Promise<unknown>;
  permissionState(threadId: string): Json | undefined { const value = this.permissionStates.get(threadId); return value ? structuredClone(value) : undefined; }
  async permissionCatalog(threadId: string, cwd: string): Promise<PermissionSnapshot> {
    this.permissionReads++;
    let settings = this.permissionStates.get(threadId);
    if (!settings) {
      settings = { cwd, sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }, runtimeWorkspaceRoots: [cwd], activePermissionProfile: { id: ':workspace' },
        approvalPolicy: 'on-request', approvalsReviewer: 'user', model: 'test-model', modelProvider: 'openai' };
      this.permissionStates.set(threadId, settings);
    }
    return structuredClone({ settings, profiles: this.permissionProfiles, requirements: this.permissionRequirements, autoReview: this.autoReview });
  }
  async updatePermissions(threadId: string, patch: PermissionPatch, expected: string): Promise<void> {
    const current = this.permissionStates.get(threadId)!;
    if (permissionSignature(current) !== expected) throw new RpcError('Settings changed', false);
    this.writes.push({ method: 'permissions', params: { threadId, ...patch } });
    if (patch.permissions) {
      current.activePermissionProfile = { id: patch.permissions };
      current.sandboxPolicy = { type: patch.permissions === ':danger-full-access' ? 'dangerFullAccess' : patch.permissions === ':read-only' ? 'readOnly' : 'workspaceWrite' };
    }
    if (patch.approvalPolicy) current.approvalPolicy = patch.approvalPolicy;
    if (patch.approvalsReviewer) current.approvalsReviewer = patch.approvalsReviewer;
  }
  async rateLimits(): Promise<Json> { return {}; }
  async captureClearSettings(threadId: string, cwd: string): Promise<ClearSettingsSnapshot> {
    return captureClearSettingsSnapshot((await this.permissionCatalog(threadId, cwd)).settings, cwd);
  }
  async validateClearSettings(threadId: string, snapshot: ClearSettingsSnapshot): Promise<void> {
    const settings = (await this.permissionCatalog(threadId, string(snapshot.settings.cwd))).settings;
    if (!equivalentClearSettings(snapshot, settings)) throw new ClearSettingsError('The replacement session permissions do not match. The original session was preserved.');
  }
  clearSettingsCurrent(threadId: string, snapshot: ClearSettingsSnapshot): boolean {
    try { return equivalentClearSettings(snapshot, this.permissionStates.get(threadId) ?? {}); } catch { return false; }
  }
  async unsubscribe(_threadId: string): Promise<void> { /* Separate native lifecycle, not a model/settings write. */ }
  sessions: Session[] = [];
  histories = new Map<string, Json[]>();
  writes: { method: string; params: Json }[] = [];
  pending = new Set<string | number>();
  failSteer = false;
  modelCatalog: Json[] = [];
  modelReads = 0;
  async models(): Promise<Json[]> { this.modelReads++; return this.modelCatalog; }
  async updateSettings(threadId: string, settings: ModelSettings): Promise<void> { this.writes.push({ method: 'settings', params: { threadId, ...settings } }); }
  async list(eligible?: (session: Session) => boolean): Promise<Session[]> { return eligible ? this.sessions.filter(eligible) : this.sessions; }
  async attach(threadId: string): Promise<Json> { return this.read(threadId); }
  async read(threadId: string): Promise<Json> {
    const session = this.sessions.find(s => s.id === threadId)!;
    return { ...session, status: { type: session.status } };
  }
  async turns(threadId: string): Promise<Json[]> { return this.histories.get(threadId) ?? []; }
  async start(threadId: string, text: string | UserInput[]): Promise<unknown> { this.writes.push({ method: 'start', params: { threadId, text } }); return {}; }
  async steer(threadId: string, turnId: string, text: string | UserInput[]): Promise<unknown> {
    this.writes.push({ method: 'steer', params: { threadId, turnId, text } });
    if (this.failSteer) throw new Error('Ambiguous native timeout.');
    return {};
  }
  async respond(id: string | number, result: Json): Promise<void> {
    if (!this.pending.delete(id)) throw new Error('Request is closed.');
    this.writes.push({ method: 'respond', params: { id, result: JSON.parse(JSON.stringify(result)) as Json } });
  }
  hasRequest(id: string | number): boolean { return this.pending.has(id); }
}

export class FakeTelegram implements Telegram {
  calls: { method: string; params: Json }[] = [];
  topic = 100;
  message = 1000;
  async call(method: string, params: Json = {}): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'createForumTopic') return { message_thread_id: ++this.topic };
    if (method === 'sendMessage' || method === 'sendRichMessage' || method === 'sendWidget') return { message_id: ++this.message };
    return true;
  }
  sent(): Json[] { return this.calls.filter(c => c.method === 'sendMessage').map(c => c.params); }
}

export async function fixture(mode: MessageMode = 'compact'): Promise<{
  dir: string; projectA: string; projectB: string; state: State; codex: FakeCodex; telegram: FakeTelegram; bridge: Bridge;
  drain: () => Promise<void>; close: () => void;
}> {
  const temp = temporary();
  const projectA = join(temp.dir, 'project-a'); const projectB = join(temp.dir, 'project-b');
  mkdirSync(projectA); mkdirSync(projectB);
  const codex = new FakeCodex(); const telegram = new FakeTelegram();
  codex.sessions = [{ id: 'thread-a', cwd: projectA, name: '', status: 'idle' }, { id: 'thread-b', cwd: projectB, name: '', status: 'idle' }];
  const state = new State(join(temp.dir, 'private'));
  state.setViewMode('classic'); // Existing Classic sessions are the baseline for protocol tests; view tests opt in explicitly.
  state.setMessageMode(mode);
  const bridge = new Bridge({ version: 1, ownerId: 42, roots: [projectA, projectB], codexBinary: process.execPath }, state, codex, telegram);
  await bridge.discover();
  const outbox = new Outbox(state, telegram, bridge.config, 0);
  return { dir: temp.dir, projectA, projectB, state, codex, telegram, bridge, drain: async () => { while (await outbox.flushOne()) { /* Drain persisted deliveries. */ } }, close: () => { state.close(); temp.close(); } };
}

export function message(id: number, topic = 101, text = 'Continue', owner = 42): Json {
  return { update_id: id, message: { message_id: id, from: { id: owner, is_bot: false }, chat: { id: owner, type: 'private' }, message_thread_id: topic, text } };
}

export function click(id: number, data: string, topic = 101, owner = 42): Json {
  return { update_id: id, callback_query: { id: String(id), from: { id: owner, is_bot: false }, data, message: { message_id: 1001, chat: { id: owner, type: 'private' }, message_thread_id: topic } } };
}
