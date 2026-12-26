import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { privateDirectory, type DirectoryAccess } from './config.js';
import { displayName, object, string, type Binding, type Json, type MessageMode, type SessionDefaults } from './types.js';
import { type ViewMode, type WidgetCard, type WidgetDelivery } from './widget-types.js';
import { type FormattedText } from './format.js';
import { type ScreenSpec } from './screen-types.js';
import { type UpdateCache } from './updates.js';
import { DeliveryLimit } from './delivery-limit.js';
import { type StreamClick } from './stream-recovery.js';

const MAX_ACTIVE_DELIVERIES = 1000;
const MAX_PAUSED_DELIVERIES = 50;
export class DeliveryQueueFullError extends Error {
  constructor() { super('Delivery queue is full; check Telegram connectivity.'); }
}
const FILE_REVIEW_LIMIT = 1024 * 1024;
export const FILE_TOO_LARGE = 'The proposed diff exceeds the 1 MiB review limit.';
export function fileReviewError(changes: unknown[]): string | null {
  if (!changes.length || !changes.every(raw => string(object(raw).path).trim() && string(object(raw).diff).trim())) {
    return 'Codex did not supply a complete diff.';
  }
  return Buffer.byteLength(JSON.stringify(changes)) > FILE_REVIEW_LIMIT ? FILE_TOO_LARGE : null;
}
const OWNER_NOTICE_SQL = "(projectCwd IS NULL AND sourceThreadId IS NULL AND (key LIKE 'notice/%' OR key LIKE 'attention/status/%'))";
// A durable result can bypass a full queue directly from deferred. Its blocked or
// in-flight state must not convert it into another ordinary admission.
const DURABLE_SQL = "(key LIKE 'final/%' OR key LIKE 'attention/%' OR key LIKE 'notice/final-pin/%')";
const REQUEUE_SQL = `CASE WHEN ${DURABLE_SQL} THEN 'deferred' ELSE 'pending' END`;
const OCCUPIED_SQL = `(status='pending' OR (status IN ('blocked','sending') AND NOT ${DURABLE_SQL}))`;
const SETTLED_WIDGET_SQL = "(pinStatus<>'sending' AND everUncertain=0 AND (delivery IN ('retired','disabled') OR (delivery='new' AND json_extract(payload,'$.snapshot.finishedAt') IS NOT NULL) OR (delivery='active' AND json_extract(payload,'$.snapshot.finishedAt') IS NOT NULL AND sentRevision>=CAST(json_extract(payload,'$.revision') AS INTEGER))))";

export interface RichDeliveryPart {
  pinContext?: { threadId: string; topicId: number; cwd: string };
  screen?: ScreenSpec;
  method: 'sendRichMessage' | 'sendMessage' | 'sendWidget' | 'sendDocument' | 'deleteMessage' | 'pinChatMessage'; params: Json;
  fallback?: string; fallbackText?: FormattedText;
  document?: { name: string; html: string }; tableDocument?: string; tableCaption?: string;
  resultMeta?: { part: number; total: number; completion?: string };
}
export interface Delivery {
  projectLabel?: string | undefined;
  sessionName?: string | null;
  id: number; key: string; topicId: number | null; text: string; markup: Json | null; projectCwd: string | null;
  sourceThreadId: string | null;
  ownerNotice: boolean;
  richPlan: RichDeliveryPart[] | null; nextPart: number; messageId: number | null;
}
export interface DeliveryContext { topicId: number | null; projectCwd: string | null; sourceThreadId: string | null; ownerNotice: boolean; }
function deliveryContext(row: Record<string, unknown>): DeliveryContext {
  return {
    topicId: typeof row.topicId === 'number' ? row.topicId : null,
    projectCwd: typeof row.projectCwd === 'string' ? row.projectCwd : null,
    sourceThreadId: typeof row.sourceThreadId === 'string' ? row.sourceThreadId : null,
    ownerNotice: row.ownerNotice === 1,
  };
}
export interface TopicOperation {
  threadId: string; cwd: string; title: string; attempt: string;
  status: 'missing' | 'creating' | 'uncertain' | 'failed' | 'retry'; retryAt: number;
  error?: string | null;
}
export interface ApprovalCard { identity: string; deliveryKey: string; status: string; }
export interface TopicRenameMenu {
  token: string; threadId: string; topicId: number; cwd: string; deliveryKey: string; expires: number; closed: number; messageId?: number | null;
}

export type NewSessionPhase = 'selecting' | 'cancelled' | 'checking' | 'preparing' | 'starting' | 'uncertain' | 'known' | 'persisted' | 'topic' | 'ready' | 'failed';
export interface NewSessionOperation {
  reset?: Binding;
  defaults?: SessionDefaults;
  defaultsOwner?: number;
  confirmChoice?: number;
  permissionConfirmed?: boolean;
  clearSettings?: import('./clear-settings.js').ClearSettingsSnapshot;
  candidateUsed?: boolean;
  explicitProject?: boolean;
  createDirectory?: boolean;
  id: string; status: NewSessionPhase; topicId: number | null; menuKey: string; token: string; expires: number;
  choices: { cwd: string; label: string; kind: 'project' | 'scratch' }[]; page: number;
  reportedTopicAttempt?: string;
  topicFirst?: boolean; targetTopic?: number; topicTitle?: string; topicAttempt?: number;
  topicState?: 'creating' | 'retry' | 'failed' | 'uncertain' | 'ready'; topicFailure?: string; topicReport?: string;
  kind?: 'project' | 'scratch'; root?: string; cwd?: string; threadId?: string; name?: string;
  retryAt?: number; error?: string;
}

export type TurnStopStatus = 'requested' | 'uncertain' | 'acknowledged' | 'completed';
export interface AgentRestartJob {
  id: string; binding: Binding; inputId: number; key: string; signature: string; mode: string;
  agents: { threadId: string; cwd: string; name: string }[]; anchorTurnId: string | null;
  status: 'queued' | 'waiting' | 'dispatching' | 'sent' | 'uncertain' | 'failed' | 'dismissed';
  at: number; retryAt?: number;
  interrupted?: boolean;
}

export class State {
  private db: DatabaseSync;
  private deliveryAccess?: (context: DeliveryContext) => DirectoryAccess;
  readonly deliveryLimit: DeliveryLimit;
  private databaseClosed = false;
  private lock: string;
  private lockValue: string;
  constructor(readonly home: string) {
    privateDirectory(home);
    this.lock = join(home, 'relay.lock');
    this.lockValue = `${process.pid}:${randomUUID()}`;
    if (existsSync(this.lock)) {
      if (!lstatSync(this.lock).isFile() || lstatSync(this.lock).isSymbolicLink()) throw new Error('Invalid relay lock.');
      const old = readFileSync(this.lock, 'utf8');
      const pid = Number(old.split(':')[0]);
      let alive = true;
      try { if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0); else throw new Error('Invalid lock PID.'); }
      catch (error) { if (object(error).code === 'ESRCH') alive = false; }
      if (alive) throw new Error('Another relay may already be running. Stop it before starting a second consumer.');
      if (readFileSync(this.lock, 'utf8') !== old) throw new Error('Relay lock changed; try again.');
      unlinkSync(this.lock);
    }
    const fd = openSync(this.lock, 'wx', 0o600);
    writeFileSync(fd, this.lockValue); closeSync(fd);
    try {
      const path = join(home, 'state.sqlite');
      const existingState = existsSync(path);
      if (existingState && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error('Invalid state database path.');
      this.db = new DatabaseSync(path);
      this.deliveryLimit = new DeliveryLimit(this.db);
      chmodSync(path, 0o600);
      this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS bindings(threadId TEXT PRIMARY KEY, topicId INTEGER NOT NULL UNIQUE, cwd TEXT NOT NULL, title TEXT NOT NULL, lastTurn TEXT);
        CREATE TABLE IF NOT EXISTS incoming(id INTEGER PRIMARY KEY, topicId INTEGER, status TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_finals(threadId TEXT NOT NULL, turnId TEXT NOT NULL, topicId INTEGER NOT NULL, cwd TEXT NOT NULL,
          baseline TEXT, misses INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(threadId,turnId));
        CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, topicId INTEGER, text TEXT NOT NULL, markup TEXT, status TEXT NOT NULL DEFAULT 'pending', messageId INTEGER, at INTEGER NOT NULL, projectCwd TEXT);
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS topic_rename_menus(token TEXT PRIMARY KEY, threadId TEXT NOT NULL, topicId INTEGER NOT NULL, cwd TEXT NOT NULL, deliveryKey TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, messageId INTEGER);
        CREATE INDEX IF NOT EXISTS topic_rename_reply ON topic_rename_menus(topicId,messageId);
        CREATE TABLE IF NOT EXISTS async_answers(threadId TEXT NOT NULL, callId TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(threadId,callId));
        CREATE TABLE IF NOT EXISTS host_watch(threadId TEXT PRIMARY KEY, sinceMs INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS question_progress(key TEXT PRIMARY KEY,signature TEXT NOT NULL,answers TEXT NOT NULL,at INTEGER NOT NULL);
        DELETE FROM settings WHERE key='topicTitleMode';
        CREATE TABLE IF NOT EXISTS replies(threadId TEXT PRIMARY KEY, inputId INTEGER NOT NULL, turnId TEXT);
        CREATE TABLE IF NOT EXISTS stream_continuations(threadId TEXT PRIMARY KEY, turnId TEXT NOT NULL, topicId INTEGER NOT NULL,
          cwd TEXT NOT NULL, ownerId INTEGER NOT NULL, token TEXT NOT NULL UNIQUE, deliveryKey TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS turn_tasks(threadId TEXT NOT NULL, turnId TEXT NOT NULL, label TEXT, at INTEGER NOT NULL, PRIMARY KEY(threadId,turnId));
        CREATE TABLE IF NOT EXISTS file_proposals(
          threadId TEXT NOT NULL, turnId TEXT NOT NULL, itemId TEXT NOT NULL, at INTEGER NOT NULL,
          changes TEXT, reason TEXT, requestIdentity TEXT, PRIMARY KEY(threadId,turnId,itemId));
        CREATE TABLE IF NOT EXISTS approval_requests(identity TEXT PRIMARY KEY, threadId TEXT NOT NULL, turnId TEXT NOT NULL, requestId TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS approval_cards(identity TEXT PRIMARY KEY, deliveryKey TEXT NOT NULL UNIQUE, requestIdentity TEXT NOT NULL, ownerToken TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS topic_operations(threadId TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, attempt TEXT NOT NULL, status TEXT NOT NULL, retryAt INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS new_sessions(id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retired_bindings(threadId TEXT PRIMARY KEY, binding TEXT NOT NULL, replacementId TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS archived_bindings(threadId TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS subscription_cleanup(threadId TEXT PRIMARY KEY, replacementId TEXT NOT NULL, retryAt INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS turn_stops(threadId TEXT NOT NULL, turnId TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(threadId,turnId));
        CREATE TABLE IF NOT EXISTS agent_restarts(id TEXT PRIMARY KEY,threadId TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS agent_restarts_pending ON agent_restarts(threadId) WHERE status IN ('queued','waiting','dispatching','uncertain');
        UPDATE agent_restarts SET status='uncertain' WHERE status='dispatching';
        CREATE TABLE IF NOT EXISTS widget_cards(id TEXT PRIMARY KEY, threadId TEXT NOT NULL, turnId TEXT NOT NULL, payload TEXT NOT NULL,
          delivery TEXT NOT NULL DEFAULT 'new', messageId INTEGER, sentRevision INTEGER NOT NULL DEFAULT 0,
          retryAt INTEGER NOT NULL DEFAULT 0, lastSentAt INTEGER NOT NULL DEFAULT 0, everUncertain INTEGER NOT NULL DEFAULT 0, UNIQUE(threadId,turnId));
        CREATE TABLE IF NOT EXISTS widget_answers(deliveryKey TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, binding TEXT NOT NULL, text TEXT NOT NULL, messageId INTEGER);
        CREATE INDEX IF NOT EXISTS new_sessions_status ON new_sessions(status);
        CREATE UNIQUE INDEX IF NOT EXISTS new_sessions_thread ON new_sessions(json_extract(payload,'$.threadId'));
        CREATE INDEX IF NOT EXISTS new_sessions_token ON new_sessions(json_extract(payload,'$.token'));
        CREATE INDEX IF NOT EXISTS new_sessions_workspace ON new_sessions(json_extract(payload,'$.cwd'),status);
        UPDATE new_sessions SET status='uncertain' WHERE status='starting';
        UPDATE new_sessions SET status='failed' WHERE status='checking';
        UPDATE topic_operations SET status='uncertain' WHERE status='creating';
        DELETE FROM replies WHERE inputId IN (SELECT id FROM incoming WHERE status='checking');
        UPDATE incoming SET status='not_sent' WHERE status='checking';
        UPDATE incoming SET status='uncertain' WHERE status='dispatching';
        UPDATE turn_stops SET status='uncertain' WHERE status='requested';
        UPDATE outbox SET status='uncertain' WHERE status='sending';
        UPDATE outbox SET status='held' WHERE status='pending' AND key IN (SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='pending');
        UPDATE outbox SET status='cancelled' WHERE status='pending' AND key LIKE 'prompt/%';`);
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'projectCwd')) this.db.exec('ALTER TABLE outbox ADD COLUMN projectCwd TEXT');
      if (!this.db.prepare('PRAGMA table_info(bindings)').all().some(column => column.name === 'sessionName')) this.db.exec('ALTER TABLE bindings ADD COLUMN sessionName TEXT');
      if (!this.db.prepare('PRAGMA table_info(bindings)').all().some(column => column.name === 'customTitle')) this.db.exec('ALTER TABLE bindings ADD COLUMN customTitle TEXT');
      if (!this.db.prepare('PRAGMA table_info(bindings)').all().some(column => column.name === 'titlePending')) this.db.exec('ALTER TABLE bindings ADD COLUMN titlePending INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(bindings)').all().some(column => column.name === 'taskTurnId')) this.db.exec('ALTER TABLE bindings ADD COLUMN taskTurnId TEXT');
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'sessionName')) this.db.exec('ALTER TABLE outbox ADD COLUMN sessionName TEXT');
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'richPlan')) this.db.exec('ALTER TABLE outbox ADD COLUMN richPlan TEXT');
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'nextPart')) this.db.exec('ALTER TABLE outbox ADD COLUMN nextPart INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'retryAt')) this.db.exec('ALTER TABLE outbox ADD COLUMN retryAt INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'parked')) this.db.exec('ALTER TABLE outbox ADD COLUMN parked INTEGER NOT NULL DEFAULT 0');
      // Repeating deletion of the same verified service message is safe, including after a crash.
      this.db.exec("UPDATE outbox SET status='pending' WHERE status='uncertain' AND key LIKE 'notice/widget-pin-cleanup/%' AND json_extract(richPlan,'$[0].method')='deleteMessage'");
      this.db.exec("UPDATE outbox SET status='pin-uncertain' WHERE status='uncertain' AND key LIKE 'notice/final-pin/%' AND json_extract(richPlan,'$[0].method')='pinChatMessage'");
      if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(column => column.name === 'sourceThreadId')) {
        this.db.exec(`BEGIN IMMEDIATE;
          ALTER TABLE outbox ADD COLUMN sourceThreadId TEXT;
          UPDATE outbox SET sourceThreadId=(SELECT threadId FROM bindings WHERE bindings.topicId=outbox.topicId) WHERE topicId IS NOT NULL;
          UPDATE outbox SET sourceThreadId=(SELECT threadId FROM topic_operations WHERE outbox.key='topic-problem/'||attempt) WHERE key LIKE 'topic-problem/%';
          UPDATE outbox SET sourceThreadId=(SELECT threadId FROM bindings WHERE substr(outbox.key,-length(threadId)-1)='/'||threadId LIMIT 1) WHERE key LIKE 'session-unavailable/%';
          UPDATE outbox SET status='cancelled' WHERE sourceThreadId IS NULL AND (key LIKE 'topic-problem/%' OR key LIKE 'session-unavailable/%') AND status IN ('pending','blocked','deferred');
          COMMIT;`);
      }
      if (!this.db.prepare('PRAGMA table_info(async_answers)').all().some(column => column.name === 'status')) this.db.exec("ALTER TABLE async_answers ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted'");
      this.db.exec("UPDATE async_answers SET status='uncertain' WHERE status='sending'; CREATE INDEX IF NOT EXISTS outbox_status_id ON outbox(status,id)");
      if (!this.db.prepare('PRAGMA table_info(widget_cards)').all().some(column => column.name === 'everUncertain')) this.db.exec('ALTER TABLE widget_cards ADD COLUMN everUncertain INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(widget_answers)').all().some(column => column.name === 'fallbackQueued')) this.db.exec('ALTER TABLE widget_answers ADD COLUMN fallbackQueued INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare('PRAGMA table_info(widget_answers)').all().some(column => column.name === 'multipartSafe')) this.db.exec('ALTER TABLE widget_answers ADD COLUMN multipartSafe INTEGER NOT NULL DEFAULT 0');
      const legacyWidgets = !this.db.prepare('PRAGMA table_info(widget_cards)').all().some(column => column.name === 'failure');
      if (legacyWidgets) this.db.exec('ALTER TABLE widget_cards ADD COLUMN failure TEXT');
      if (!this.db.prepare('PRAGMA table_info(widget_cards)').all().some(column => column.name === 'pinStatus')) {
        this.db.exec("ALTER TABLE widget_cards ADD COLUMN pinStatus TEXT NOT NULL DEFAULT 'none'");
        this.db.exec(`UPDATE widget_cards SET pinStatus='pending' WHERE delivery='active' AND messageId>0
          AND json_extract(payload,'$.view')='widgets' AND json_extract(payload,'$.snapshot.finishedAt') IS NULL
          AND json_extract(payload,'$.snapshot.status') IN ('working','approval','answer')`);
      }
      if (!this.db.prepare('PRAGMA table_info(widget_cards)').all().some(column => column.name === 'pinRetryAt'))
        this.db.exec('ALTER TABLE widget_cards ADD COLUMN pinRetryAt INTEGER NOT NULL DEFAULT 0');
      this.db.exec("UPDATE widget_cards SET pinStatus='uncertain' WHERE pinStatus='sending'");
      const interruptedWidgets = new Set(this.db.prepare("SELECT id FROM widget_cards WHERE delivery='sending' OR (? AND delivery='uncertain')").all(Number(legacyWidgets)).map(row => row.id));
      // Keep the saved global view. Without one, only a legacy per-session opt-in overrides Classic.
      this.db.exec("INSERT OR IGNORE INTO settings(key,value) SELECT 'view',CASE WHEN EXISTS(SELECT 1 FROM settings WHERE key LIKE 'view/%' AND value='widgets') THEN 'widgets' ELSE 'classic' END");
      this.db.exec("DELETE FROM settings WHERE key LIKE 'view/%'");
      if (interruptedWidgets.size) this.setViewMode('classic');
      this.db.exec("UPDATE widget_cards SET delivery='uncertain',failure='restart-outcome-unknown' WHERE delivery='sending'; UPDATE widget_cards SET delivery='active' WHERE delivery='editing'; UPDATE widget_cards SET failure='legacy-outcome-unknown' WHERE delivery='uncertain' AND failure IS NULL");
      if (!this.db.prepare('PRAGMA table_info(topic_operations)').all().some(column => column.name === 'error')) this.db.exec('ALTER TABLE topic_operations ADD COLUMN error TEXT');
      this.db.exec("UPDATE topic_operations SET status='uncertain' WHERE status='failed' AND error LIKE '%BOT_TOPIC_WRONG_HOME%'");
      this.db.exec("UPDATE widget_cards SET everUncertain=1 WHERE delivery='uncertain'");
      for (const card of this.widgetCards().filter(card => interruptedWidgets.has(card.id))) {
        this.enqueue(`attention/widgets/${card.id}`, card.binding.topicId,
          'Widget delivery could not be confirmed and will not be repeated. Classic view selected for following turns in all topics; replies and approvals continue normally. Use /view widgets to enable cards again.');
      }
      const unsettledAnswers = this.db.prepare(`SELECT o.id,o.messageId,o.nextPart,a.multipartSafe,json_array_length(o.richPlan) AS parts FROM outbox o
        JOIN widget_answers a ON a.deliveryKey=o.key WHERE o.status='uncertain'`).all();
      for (const row of unsettledAnswers) {
        if (typeof row.messageId === 'number' && row.messageId > 0) {
          if (Number(row.nextPart) >= Number(row.parts)) this.delivered(Number(row.id), row.messageId);
          else if (row.multipartSafe === 1) this.db.prepare(`UPDATE outbox SET status=${REQUEUE_SQL},retryAt=0 WHERE id=?`).run(Number(row.id));
          else this.fallbackWidgetAnswer(Number(row.id));
        }
        else this.fallbackWidgetAnswer(Number(row.id));
      }
      this.prune();
    } catch (error) { unlinkSync(this.lock); throw error; }
  }
  close(options: { retainLock?: boolean } = {}): void {
    if (!this.databaseClosed) { this.db.close(); this.databaseClosed = true; }
    if (!options.retainLock && existsSync(this.lock) && readFileSync(this.lock, 'utf8') === this.lockValue) unlinkSync(this.lock);
  }
  sessionDefaults(owner: number): SessionDefaults {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get('sessionDefaults/' + owner);
    return row ? JSON.parse(string(row.value)) as SessionDefaults : {};
  }
  rememberSelection(owner: number, selection: SessionDefaults): void {
    const next = { ...this.sessionDefaults(owner), ...selection };
    this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run('sessionDefaults/' + owner, JSON.stringify(next));
  }
  viewMode(): ViewMode { return this.db.prepare("SELECT value FROM settings WHERE key='view'").get()?.value === 'widgets' ? 'widgets' : 'classic'; }
  setViewMode(view: ViewMode): void {
    if (!['classic', 'widgets'].includes(view)) throw new Error('Invalid relay view.');
    this.db.prepare("INSERT INTO settings VALUES('view',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(view);
  }
  updateCheck(): unknown {
    const value = this.db.prepare("SELECT value FROM settings WHERE key='releaseCheck'").get()?.value;
    if (typeof value !== 'string' || value.length > 1000) return;
    try { return JSON.parse(value) as unknown; } catch { return; }
  }
  saveUpdateCheck(cache: UpdateCache): void {
    this.db.prepare("INSERT INTO settings VALUES('releaseCheck',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(cache));
  }
  enqueueUpdateNotice(version: string, text: string, markup: Json): void {
    if (this.db.prepare("SELECT value FROM settings WHERE key='releaseNotice'").get()?.value === version) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.enqueueOwnerNotice(`notice/release/${version}`, null, text, markup);
      this.db.prepare("INSERT INTO settings VALUES('releaseNotice',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(version);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  widgetCards(threadId?: string): WidgetDelivery[] {
    return this.db.prepare('SELECT * FROM widget_cards' + (threadId ? ' WHERE threadId=?' : '') + ' ORDER BY rowid').all(...(threadId ? [threadId] : [])).map(row => this.decodeWidget(row)!);
  }
  private decodeWidget(value: unknown): WidgetDelivery | undefined {
    if (!value) return;
    const row = object(value);
    return { ...JSON.parse(string(row.payload)), delivery: row.delivery, messageId: row.messageId, sentRevision: row.sentRevision,
      retryAt: row.retryAt, lastSentAt: row.lastSentAt, failure: row.failure } as WidgetDelivery;
  }
  widgetCard(threadId: string, turnId: string): WidgetDelivery | undefined {
    return this.decodeWidget(this.db.prepare('SELECT * FROM widget_cards WHERE threadId=? AND turnId=?').get(threadId, turnId));
  }
  activeWidget(threadId: string, generation: string): WidgetDelivery | undefined {
    return this.decodeWidget(this.db.prepare("SELECT * FROM widget_cards WHERE threadId=? AND json_extract(payload,'$.generation')=? AND json_extract(payload,'$.snapshot.finishedAt') IS NULL ORDER BY rowid DESC LIMIT 1").get(threadId, generation));
  }
  activeWidgets(generation: string): WidgetDelivery[] {
    return this.db.prepare("SELECT * FROM widget_cards WHERE json_extract(payload,'$.generation')=? AND json_extract(payload,'$.view')='widgets' AND json_extract(payload,'$.snapshot.finishedAt') IS NULL AND json_extract(payload,'$.snapshot.status') IN ('working','approval','answer','unavailable','disconnected')")
      .all(generation).map(row => this.decodeWidget(row)!);
  }
  nextWidgetDelivery(generation: string, now: number): WidgetDelivery | undefined {
    return this.decodeWidget(this.db.prepare(`SELECT * FROM widget_cards WHERE json_extract(payload,'$.generation')=? AND json_extract(payload,'$.view')='widgets' AND retryAt<=? AND
      ((delivery='new' AND json_extract(payload,'$.snapshot.finishedAt') IS NULL AND CAST(json_extract(payload,'$.createdAt') AS INTEGER)<=?) OR
       (delivery='active' AND CAST(json_extract(payload,'$.revision') AS INTEGER)>sentRevision AND lastSentAt<=?))
      ORDER BY lastSentAt,CAST(json_extract(payload,'$.createdAt') AS INTEGER) LIMIT 1`).get(generation, now, now - 1000, now - 2500));
  }
  saveWidget(card: WidgetCard): boolean {
    // Never evict a live, in-flight or uncertain receipt to admit new work.
    this.db.prepare(`DELETE FROM widget_cards WHERE id<>? AND ${SETTLED_WIDGET_SQL} AND CAST(json_extract(payload,'$.snapshot.updatedAt') AS INTEGER)<?`).run(card.id, Date.now() - 7 * 86400_000);
    if (!this.widgetCard(card.binding.threadId, card.turnId)) {
      const size = Number(this.db.prepare('SELECT count(*) AS n FROM widget_cards').get()?.n ?? 0);
      if (size >= 512) this.db.prepare(`DELETE FROM widget_cards WHERE rowid IN (SELECT rowid FROM widget_cards WHERE ${SETTLED_WIDGET_SQL} ORDER BY rowid LIMIT ?)`).run(size - 511);
      if (Number(this.db.prepare('SELECT count(*) AS n FROM widget_cards').get()?.n ?? 0) >= 512) return false;
    }
    const payload: WidgetCard = { id: card.id, token: card.token, generation: card.generation, binding: card.binding, turnId: card.turnId,
      view: card.view, revision: card.revision, createdAt: card.createdAt, snapshot: card.snapshot };
    this.db.prepare("INSERT INTO widget_cards(id,threadId,turnId,payload,pinStatus) VALUES(?,?,?,?,'pending') ON CONFLICT(threadId,turnId) DO UPDATE SET payload=excluded.payload")
      .run(card.id, card.binding.threadId, card.turnId, JSON.stringify(payload));
    return true;
  }
  claimWidget(id: string, editing: boolean): boolean {
    return !!this.db.prepare('UPDATE widget_cards SET delivery=? WHERE id=? AND delivery=?').run(editing ? 'editing' : 'sending', id, editing ? 'active' : 'new').changes;
  }
  nextWidgetPin(generation: string, now: number): WidgetDelivery | undefined {
    return this.decodeWidget(this.db.prepare(`SELECT * FROM widget_cards WHERE pinStatus='pending' AND pinRetryAt<=? AND messageId>0 AND delivery='active'
      AND json_extract(payload,'$.generation')=? AND json_extract(payload,'$.view')='widgets' ORDER BY lastSentAt LIMIT 1`).get(now, generation));
  }
  claimWidgetPin(id: string, messageId: number): boolean {
    return !!this.db.prepare("UPDATE widget_cards SET pinStatus='sending' WHERE id=? AND messageId=? AND pinStatus='pending'").run(id, messageId).changes;
  }
  pinnedWidgetMessage(messageId: number): WidgetDelivery | undefined {
    return this.decodeWidget(this.db.prepare("SELECT * FROM widget_cards WHERE messageId=? AND pinStatus IN ('sending','pinned','uncertain') LIMIT 1").get(messageId));
  }
  pinnedRelayMessage(messageId: number, ownerId: number): Binding | undefined {
    const widget = this.pinnedWidgetMessage(messageId);
    if (widget) return widget.binding;
    const row = this.db.prepare(`SELECT json_extract(richPlan,'$[0].pinContext.topicId') AS topicId,
      json_extract(richPlan,'$[0].pinContext.cwd') AS projectCwd,json_extract(richPlan,'$[0].pinContext.threadId') AS sourceThreadId
      FROM outbox WHERE key LIKE 'notice/final-pin/%'
      AND status IN ('sending','sent','pin-uncertain') AND json_extract(richPlan,'$[0].method')='pinChatMessage'
      AND json_extract(richPlan,'$[0].params.message_id')=? AND json_extract(richPlan,'$[0].params.chat_id')=? LIMIT 1`).get(messageId, ownerId);
    if (!row || typeof row.sourceThreadId !== 'string' || typeof row.projectCwd !== 'string' || typeof row.topicId !== 'number') return;
    const binding = this.binding(row.sourceThreadId);
    return binding ? { ...binding, topicId: row.topicId, cwd: row.projectCwd } : undefined;
  }
  widgetPinResult(id: string, status: 'pending' | 'pinned' | 'failed' | 'uncertain' | 'cancelled', retryAt = 0): void {
    this.db.prepare('UPDATE widget_cards SET pinStatus=?,pinRetryAt=? WHERE id=?').run(status, retryAt, id);
  }
  widgetDelivered(id: string, revision: number, messageId: number, now: number): void {
    this.db.prepare("UPDATE widget_cards SET delivery=CASE WHEN delivery='retired' THEN 'retired' ELSE 'active' END,messageId=?,sentRevision=MAX(sentRevision,?),retryAt=0,lastSentAt=?,failure=NULL WHERE id=?")
      .run(messageId, revision, now, id);
  }
  widgetResult(id: string, delivery: WidgetDelivery['delivery'], retryAt = 0, failure: string | null = null): void {
    this.db.prepare("UPDATE widget_cards SET delivery=?,retryAt=?,failure=COALESCE(?,failure),everUncertain=MAX(everUncertain,CASE WHEN ?='uncertain' THEN 1 ELSE 0 END) WHERE id=?").run(delivery, retryAt, failure, delivery, id);
  }
  agentRestarts(): AgentRestartJob[] {
    return this.db.prepare("SELECT status,payload FROM agent_restarts WHERE status IN ('queued','waiting','dispatching','uncertain') ORDER BY rowid").all()
      .map(row => ({ ...JSON.parse(string(row.payload)), status: row.status }) as AgentRestartJob);
  }
  queueAgentRestart(job: AgentRestartJob): boolean {
    if (this.agentRestarts().length >= 64) return false;
    return this.db.prepare('INSERT OR IGNORE INTO agent_restarts VALUES(?,?,?,?)').run(job.id, job.binding.threadId, job.status, JSON.stringify(job)).changes === 1;
  }
  changeAgentRestart(job: AgentRestartJob, patch: Partial<AgentRestartJob>): AgentRestartJob {
    const next = { ...job, ...patch };
    if (this.db.prepare('UPDATE agent_restarts SET status=?,payload=? WHERE id=? AND status=?').run(next.status, JSON.stringify(next), job.id, job.status).changes !== 1) {
      throw new Error('Agent replacement changed.');
    }
    return next;
  }
  newSessions(phases?: readonly NewSessionPhase[]): NewSessionOperation[] {
    const rows = phases ? this.db.prepare(`SELECT * FROM new_sessions WHERE status IN (${phases.map(() => '?').join(',')})`).all(...phases) : this.db.prepare('SELECT * FROM new_sessions').all();
    return rows.map(row => ({ ...JSON.parse(string(row.payload)), status: row.status }) as NewSessionOperation);
  }
  findNewSession(field: 'token' | 'threadId', value: string): NewSessionOperation | undefined {
    const row = this.db.prepare(`SELECT * FROM new_sessions WHERE json_extract(payload,'$.${field}')=? LIMIT 1`).get(value);
    return row ? { ...JSON.parse(string(row.payload)), status: row.status } as NewSessionOperation : undefined;
  }
  newSession(id: string): NewSessionOperation | undefined {
    const row = this.db.prepare('SELECT * FROM new_sessions WHERE id=?').get(id);
    return row ? { ...JSON.parse(string(row.payload)), status: row.status } as NewSessionOperation : undefined;
  }
  createNewSession(operation: NewSessionOperation): void {
    this.db.prepare('INSERT INTO new_sessions VALUES(?,?,?)').run(operation.id, operation.status, JSON.stringify(operation));
  }
  changeNewSession(id: string, expected: NewSessionPhase, patch: Partial<NewSessionOperation>): NewSessionOperation | undefined {
    const previous = this.newSession(id);
    if (!previous || previous.status !== expected) return;
    const next = { ...previous, ...patch, id };
    return this.db.prepare('UPDATE new_sessions SET status=?,payload=? WHERE id=? AND status=?').run(next.status, JSON.stringify(next), id, expected).changes ? next : undefined;
  }
  ownsScratch(cwd: string, threadId?: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM new_sessions WHERE json_extract(payload,'$.cwd')=? AND json_extract(payload,'$.kind')='scratch' AND json_extract(payload,'$.threadId') IS NOT NULL AND status IN ('persisted','topic','ready')" +
      (threadId ? " AND json_extract(payload,'$.threadId')=?" : '') + ' LIMIT 1').get(cwd, ...(threadId ? [threadId] : []));
  }
  workspaceLabel(cwd?: string | null): string | undefined { return cwd && this.ownsScratch(cwd) ? 'No project' : undefined; }
  retiredSession(threadId: string): boolean { return !!this.db.prepare('SELECT 1 FROM retired_bindings WHERE threadId=?').get(threadId); }
  archivedSession(threadId: string): boolean { return !!this.db.prepare('SELECT 1 FROM archived_bindings WHERE threadId=?').get(threadId); }
  setSessionArchived(threadId: string, archived: boolean): void {
    this.db.prepare(archived ? 'INSERT OR IGNORE INTO archived_bindings VALUES(?)' : 'DELETE FROM archived_bindings WHERE threadId=?').run(threadId);
  }
  resettingTopic(topicId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM new_sessions WHERE json_extract(payload,'$.reset.topicId')=? AND status NOT IN ('ready','failed','cancelled') LIMIT 1").get(topicId);
  }
  historicalAnswerBinding(binding: Binding): boolean {
    const current = this.topic(binding.topicId);
    if (!current || current.cwd !== binding.cwd) return false;
    let id = binding.threadId;
    for (let depth = 0; depth < 256; depth++) {
      if (id === current.threadId) return true;
      const row = this.db.prepare('SELECT binding,replacementId FROM retired_bindings WHERE threadId=?').get(id);
      if (!row) return false;
      const saved = JSON.parse(string(row.binding)) as Binding;
      if (saved.topicId !== binding.topicId || saved.cwd !== binding.cwd) return false;
      id = string(row.replacementId);
    }
    return false;
  }
  sessionDeliveryBusy(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM pending_finals WHERE threadId=? LIMIT 1").get(threadId) ||
      !!this.db.prepare("SELECT 1 FROM outbox WHERE sourceThreadId=? AND key NOT LIKE 'notice/final-pin/%' AND status IN ('pending','blocked','deferred','held','sending') LIMIT 1").get(threadId) ||
      !!this.db.prepare("SELECT 1 FROM widget_cards WHERE threadId=? AND delivery IN ('sending','editing') LIMIT 1").get(threadId) ||
      !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_jobs'").get() &&
      !!this.db.prepare("SELECT 1 FROM file_jobs WHERE threadId=? AND status IN ('preparing','pending','sending') LIMIT 1").get(threadId);
  }
  resetTopic(operation: NewSessionOperation): Binding {
    const old = operation.reset; const id = operation.threadId;
    if (!old || !id) throw new Error('Invalid reset operation.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.topic(old.topicId);
      if (current?.threadId === id && this.retiredSession(old.threadId)) { this.db.exec('COMMIT'); return current; }
      if (current?.threadId !== old.threadId || current.cwd !== old.cwd || this.sessionDeliveryBusy(old.threadId)) throw new Error('The previous topic is busy or its binding changed.');
      this.db.prepare('INSERT INTO retired_bindings VALUES(?,?,?)').run(old.threadId, JSON.stringify(old), id);
      this.db.prepare('INSERT OR IGNORE INTO subscription_cleanup(threadId,replacementId) VALUES(?,?)').run(old.threadId, id);
      this.db.prepare("UPDATE widget_cards SET delivery='retired' WHERE threadId=?").run(old.threadId);
      this.db.prepare('DELETE FROM bindings WHERE threadId=?').run(old.threadId);
      this.db.prepare("INSERT INTO bindings(threadId,topicId,cwd,title,lastTurn,sessionName,customTitle,titlePending) VALUES(?,?,?,?,'-',?,?,?)").run(id, old.topicId, old.cwd, current.title, operation.name ?? null, current.customTitle ?? null, current.titlePending ?? 0);
      this.db.prepare('DELETE FROM topic_operations WHERE threadId IN (?,?)').run(old.threadId, id);
      this.db.prepare('DELETE FROM replies WHERE threadId=?').run(old.threadId);
      this.db.exec('COMMIT'); return this.binding(id)!;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private describeBinding(binding: Binding | undefined): Binding | undefined {
    return binding ? { ...binding, taskName: this.taskName(binding.threadId, binding.taskTurnId ?? ''),
      ...(this.workspaceLabel(binding.cwd) ? { projectLabel: 'No project' } : {}) } : undefined;
  }
  private taskName(threadId: string, turnId: string): string | null {
    const label = this.db.prepare('SELECT label FROM turn_tasks WHERE threadId=? AND turnId=?').get(threadId, turnId)?.label;
    return typeof label === 'string' ? label : null;
  }
  rememberTask(threadId: string, turnId: string, label?: string, activate = false): void {
    if (!turnId || turnId.length > 256) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const added = this.db.prepare('INSERT OR IGNORE INTO turn_tasks VALUES(?,?,?,?)').run(threadId, turnId, label ?? null, Date.now());
      if (label) this.db.prepare('UPDATE turn_tasks SET label=? WHERE threadId=? AND turnId=? AND label IS NULL').run(label, threadId, turnId);
      if (activate && (added.changes || !this.binding(threadId)?.taskTurnId))
        this.db.prepare('UPDATE bindings SET taskTurnId=? WHERE threadId=?').run(turnId, threadId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  turnBinding(binding: Binding, turnId: string): Binding {
    const saved = this.widgetCard(binding.threadId, turnId)?.binding;
    return { ...binding, taskTurnId: turnId, taskName: this.taskName(binding.threadId, turnId) ?? saved?.taskName ?? null,
      sessionName: saved?.sessionName ?? binding.sessionName ?? null };
  }
  bindings(): Binding[] { return (this.db.prepare('SELECT * FROM bindings').all() as unknown as Binding[]).map(binding => this.describeBinding(binding)!); }
  binding(threadId: string): Binding | undefined { return this.describeBinding(this.db.prepare('SELECT * FROM bindings WHERE threadId=?').get(threadId) as unknown as Binding | undefined); }
  topic(topicId: number): Binding | undefined { return this.describeBinding(this.db.prepare('SELECT * FROM bindings WHERE topicId=?').get(topicId) as unknown as Binding | undefined); }
  bind(threadId: string, topicId: number, cwd: string, title: string): void {
    this.db.prepare('INSERT INTO bindings(threadId,topicId,cwd,title) VALUES(?,?,?,?)').run(threadId, topicId, cwd, title);
  }
  topicOperations(): TopicOperation[] { return this.db.prepare('SELECT * FROM topic_operations').all() as unknown as TopicOperation[]; }
  topicOperation(threadId: string): TopicOperation | undefined { return this.db.prepare('SELECT * FROM topic_operations WHERE threadId=?').get(threadId) as unknown as TopicOperation | undefined; }
  beginTopic(threadId: string, cwd: string, title: string): TopicOperation | undefined {
    const previous = this.topicOperation(threadId);
    if (previous && (['creating', 'uncertain', 'failed'].includes(previous.status) || previous.retryAt > Date.now())) return undefined;
    this.db.prepare("INSERT INTO topic_operations(threadId,cwd,title,attempt,status,retryAt) VALUES(?,?,?,?,'creating',0) ON CONFLICT(threadId) DO UPDATE SET cwd=excluded.cwd,title=excluded.title,attempt=excluded.attempt,status='creating',retryAt=0,error=NULL").run(threadId, cwd, title, randomUUID());
    return this.topicOperation(threadId);
  }
  topicResult(threadId: string, attempt: string, status: TopicOperation['status'], retryAt = 0, error: string | null = null): void {
    this.db.prepare('UPDATE topic_operations SET status=?,retryAt=?,error=? WHERE threadId=? AND attempt=?').run(status, retryAt, error, threadId, attempt);
  }
  retryTopic(threadId: string): void {
    this.db.prepare("UPDATE topic_operations SET status='missing',retryAt=0 WHERE threadId=? AND status!='creating' AND retryAt<=?").run(threadId, Date.now());
  }
  missingTopic(binding: Binding): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("INSERT OR IGNORE INTO topic_operations(threadId,cwd,title,attempt,status,retryAt) VALUES(?,?,?,?,'missing',0)").run(binding.threadId, binding.cwd, binding.title, randomUUID());
      this.db.prepare("UPDATE outbox SET status=CASE WHEN key LIKE 'prompt/%' THEN 'cancelled' ELSE 'blocked' END WHERE topicId=? AND status IN ('pending','deferred','sending')").run(binding.topicId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  installTopic(threadId: string, topicId: number, cwd: string, title: string): Binding {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.binding(threadId);
      if (previous && (previous.topicId !== topicId || previous.cwd !== cwd)) this.revokeContinuation(threadId);
      this.db.prepare('INSERT INTO bindings(threadId,topicId,cwd,title) VALUES(?,?,?,?) ON CONFLICT(threadId) DO UPDATE SET topicId=excluded.topicId,cwd=excluded.cwd,title=excluded.title,titlePending=0').run(threadId, topicId, cwd, title);
      if (previous && previous.cwd !== cwd) this.retireFinals(threadId, previous.cwd);
      if (previous && previous.topicId !== topicId) {
        this.db.prepare('UPDATE pending_finals SET topicId=? WHERE threadId=? AND topicId=? AND cwd=?').run(topicId, threadId, previous.topicId, cwd);
        this.db.prepare("UPDATE outbox SET status='cancelled' WHERE topicId=? AND key LIKE 'prompt/%' AND status IN ('pending','blocked','held')").run(previous.topicId);
        this.db.prepare(`UPDATE outbox SET topicId=?,status=${REQUEUE_SQL},parked=CASE WHEN ${DURABLE_SQL} THEN 0 ELSE parked END
          WHERE topicId=? AND status IN ('pending','blocked','deferred')`).run(topicId, previous.topicId);
      } else if (previous?.cwd === cwd && this.topicOperation(threadId)) {
        // The owner can confirm the original topic during recovery.
        this.db.prepare(`UPDATE outbox SET status=${REQUEUE_SQL},parked=CASE WHEN ${DURABLE_SQL} THEN 0 ELSE parked END
          WHERE topicId=? AND status='blocked'`).run(topicId);
      }
      this.db.prepare('DELETE FROM topic_operations WHERE threadId=?').run(threadId);
      this.db.exec('COMMIT');
      return this.binding(threadId)!;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  baseline(threadId: string, turnId: string): void { this.db.prepare('UPDATE bindings SET lastTurn=? WHERE threadId=?').run(turnId, threadId); }
  baselineIfCurrent(threadId: string, turnId: string, expected: string | null): void {
    this.db.prepare('UPDATE bindings SET lastTurn=? WHERE threadId=? AND lastTurn IS ?').run(turnId, threadId, expected);
  }
  deliveryExists(key: string): boolean { return !!this.db.prepare('SELECT 1 FROM outbox WHERE key=? UNION ALL SELECT 1 FROM widget_answers WHERE deliveryKey=? LIMIT 1').get(key, key); }
  // Persist only the identity before the first fallible native read. A later lastTurn must not hide this result.
  expectFinal(binding: Binding, turnId: string): string | null | undefined {
    if (this.deliveryExists(`final/${binding.threadId}/${turnId}`)) return;
    const inserted = this.db.prepare('INSERT OR IGNORE INTO pending_finals(threadId,turnId,topicId,cwd,baseline) VALUES(?,?,?,?,?)')
      .run(binding.threadId, turnId, binding.topicId, binding.cwd, binding.lastTurn);
    if (inserted.changes) return;
    // A replay must compare against the original cursor, even after a later turn has succeeded.
    return this.db.prepare('SELECT baseline FROM pending_finals WHERE threadId=? AND turnId=?')
      .get(binding.threadId, turnId)?.baseline as string | null;
  }
  retireDeniedFinals(denied: (threadId: string, cwd: string) => boolean): void {
    for (const row of this.db.prepare('SELECT DISTINCT threadId,cwd FROM pending_finals').all()) {
      const threadId = string(row.threadId), cwd = string(row.cwd);
      if (!denied(threadId, cwd)) continue;
      this.db.exec('BEGIN IMMEDIATE');
      try { this.retireFinals(threadId, cwd); this.db.exec('COMMIT'); }
      catch (error) { this.db.exec('ROLLBACK'); throw error; }
    }
  }
  pendingFinals(binding: Binding): string[] {
    return this.db.prepare('SELECT turnId FROM pending_finals WHERE threadId=? AND topicId=? AND cwd=? ORDER BY rowid')
      .all(binding.threadId, binding.topicId, binding.cwd).map(row => string(row.turnId));
  }
  commitFinal(binding: Binding, turnId: string, text: string, previous: string | null | undefined,
    widget?: { token: string; parts: RichDeliveryPart[] }, continueOwner?: number): void {
    const key = `final/${binding.threadId}/${turnId}`;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.deliveryExists(key)) {
        if (!widget || !this.enqueueWidgetAnswer(key, binding, text, widget.token, widget.parts))
          this.enqueue(key, binding.topicId, text, null, binding.cwd, binding.threadId, displayName(binding));
        if (previous !== undefined) this.baselineIfCurrent(binding.threadId, turnId, previous);
        if (this.binding(binding.threadId)?.lastTurn === turnId) {
          this.revokeContinuation(binding.threadId);
          if (continueOwner !== undefined && !this.turnStop(binding.threadId, turnId)) {
            this.db.prepare('INSERT INTO stream_continuations(threadId,turnId,topicId,cwd,ownerId,token,deliveryKey) VALUES(?,?,?,?,?,?,?)')
              .run(binding.threadId, turnId, binding.topicId, binding.cwd, continueOwner, randomUUID(), key);
          }
        }
      }
      this.db.prepare('DELETE FROM pending_finals WHERE threadId=? AND turnId=?').run(binding.threadId, turnId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  reportFinalGap(binding: Binding, turnId: string, text: string, fullWindow: boolean): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Allow short snapshots to catch up. Failed reads never count towards the limit.
      const row = this.db.prepare('UPDATE pending_finals SET misses=misses+1 WHERE threadId=? AND turnId=? AND topicId=? AND cwd=? RETURNING misses')
        .get(binding.threadId, turnId, binding.topicId, binding.cwd);
      const report = !!row && (fullWindow || Number(row.misses) >= 3);
      if (report) {
        this.retireFinals(binding.threadId, binding.cwd, turnId);
        this.enqueue(`attention/final-gap/${binding.threadId}/${turnId}`, binding.topicId, text, null, binding.cwd, binding.threadId);
      }
      this.db.exec('COMMIT');
      return report;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  enqueueScreen(key: string, topicId: number | null, text: string, markup: Json | null, parts: RichDeliveryPart[], ownerNotice = false): void {
    if (this.deliveryExists(key)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (ownerNotice) this.enqueueOwnerNotice(key, topicId, text, markup); else this.enqueue(key, topicId, text, markup);
      this.db.prepare('UPDATE outbox SET text=?,richPlan=? WHERE key=?').run(text, JSON.stringify(parts), key);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  screen(key: string): (DeliveryContext & { key: string; text: string; label: string | null; status: string; messageId: number | null; parts: RichDeliveryPart[]; spec: ScreenSpec }) | undefined {
    const row = this.db.prepare('SELECT * FROM outbox WHERE key=?').get(key);
    const parts = typeof row?.richPlan === 'string' ? JSON.parse(row.richPlan) as RichDeliveryPart[] : [];
    const spec = parts[0]?.screen;
    return row && spec ? { key, text: string(row.text), label: typeof row.sessionName === 'string' ? row.sessionName : null,
      status: string(row.status), messageId: typeof row.messageId === 'number' ? row.messageId : null,
      topicId: typeof row.topicId === 'number' ? row.topicId : null, projectCwd: typeof row.projectCwd === 'string' ? row.projectCwd : null,
      sourceThreadId: typeof row.sourceThreadId === 'string' ? row.sourceThreadId : null, ownerNotice: row.projectCwd === null && row.sourceThreadId === null,
      parts, spec } : undefined;
  }
  screenToken(token: string): ReturnType<State['screen']> {
    const row = this.db.prepare("SELECT key FROM outbox WHERE json_extract(richPlan,'$[0].screen.token')=? LIMIT 1").get(token);
    return row ? this.screen(string(row.key)) : undefined;
  }
  attachScreen(key: string, parts: RichDeliveryPart[]): void {
    this.db.prepare("UPDATE outbox SET richPlan=? WHERE key=? AND richPlan IS NULL AND status IN ('pending','deferred','blocked')").run(JSON.stringify(parts), key);
  }
  updateScreen(key: string, text: string, spec: ScreenSpec): void {
    const saved = this.screen(key); if (!saved) return;
    saved.parts[0]!.screen = spec;
    this.db.prepare('UPDATE outbox SET text=?,richPlan=? WHERE key=?').run(text, JSON.stringify(saved.parts), key);
  }
  enqueueWidgetAnswer(key: string, binding: Binding, text: string, token: string, part: RichDeliveryPart | RichDeliveryPart[]): boolean {
    if (this.deliveryExists(key)) return true;
    if (Number(this.db.prepare('SELECT count(*) AS n FROM widget_answers').get()?.n ?? 0) >= 10_000) return false;
    this.db.exec('SAVEPOINT widget_answer');
    try {
      this.enqueue(key, binding.topicId, text, null, binding.cwd, binding.threadId, binding.taskName || binding.sessionName);
      this.db.prepare('INSERT INTO widget_answers(deliveryKey,token,binding,text,multipartSafe) VALUES(?,?,?,?,1)').run(key, token, JSON.stringify(binding), text);
      this.db.prepare('UPDATE outbox SET text=?,richPlan=? WHERE key=?').run(text, JSON.stringify(Array.isArray(part) ? part : [part]), key);
      this.db.exec('RELEASE widget_answer'); return true;
    } catch (error) { this.db.exec('ROLLBACK TO widget_answer; RELEASE widget_answer'); throw error; }
  }
  widgetAnswer(token: string): { binding: Binding; text: string; messageId: number | null } | undefined {
    const row = this.db.prepare(`SELECT a.binding,a.text,COALESCE(a.messageId,CASE WHEN o.nextPart>=json_array_length(o.richPlan) THEN o.messageId END) AS receipt
      FROM widget_answers a LEFT JOIN outbox o ON o.key=a.deliveryKey WHERE a.token=?`).get(token);
    return row ? { binding: JSON.parse(string(row.binding)) as Binding, text: string(row.text), messageId: typeof row.receipt === 'number' ? row.receipt : null } : undefined;
  }
  isWidgetAnswer(key: string): boolean { return !!this.db.prepare('SELECT 1 FROM widget_answers WHERE deliveryKey=?').get(key); }
  retryDelivery(id: number, retryAt: number): void {
    this.db.prepare(`UPDATE outbox SET status=${REQUEUE_SQL},retryAt=? WHERE id=? AND status='sending'`).run(retryAt, id);
  }
  fallbackWidgetAnswer(id: number): void {
    const row = this.db.prepare(`SELECT o.key,o.topicId,o.projectCwd,o.sourceThreadId,a.text,a.fallbackQueued
      FROM outbox o JOIN widget_answers a ON a.deliveryKey=o.key WHERE o.id=?`).get(id);
    if (!row || row.fallbackQueued) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (typeof row.sourceThreadId === 'string') this.setViewMode('classic');
      this.uncertain(id);
      this.enqueue(`attention/final-widget-fallback/${string(row.key)}`, typeof row.topicId === 'number' ? row.topicId : null,
        `The result card could not be confirmed. Full reply:\n\n${string(row.text)}`, null, typeof row.projectCwd === 'string' ? row.projectCwd : undefined,
        typeof row.sourceThreadId === 'string' ? row.sourceThreadId : undefined);
      this.db.prepare('UPDATE widget_answers SET fallbackQueued=1 WHERE deliveryKey=?').run(row.key as string);
      this.db.prepare('UPDATE stream_continuations SET deliveryKey=? WHERE deliveryKey=?')
        .run(`attention/final-widget-fallback/${string(row.key)}`, string(row.key));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  asyncAnswered(threadId: string, callId: string): boolean { return !!this.db.prepare('SELECT 1 FROM async_answers WHERE threadId=? AND callId=?').get(threadId, callId); }
  asyncAnswerIds(threadId: string): string[] { return this.db.prepare('SELECT callId FROM async_answers WHERE threadId=?').all(threadId).map(row => string(row.callId)); }
  beginAsyncAnswer(threadId: string, callId: string): boolean { return Number(this.db.prepare("INSERT OR IGNORE INTO async_answers(threadId,callId,at,status) VALUES(?,?,?,'sending')").run(threadId, callId, Date.now()).changes) > 0; }
  finishAsyncAnswer(threadId: string, callId: string, status: 'accepted' | 'rejected' | 'uncertain'): void {
    if (status === 'rejected') this.db.prepare("DELETE FROM async_answers WHERE threadId=? AND callId=? AND status='sending'").run(threadId, callId);
    else this.db.prepare('UPDATE async_answers SET status=?,at=? WHERE threadId=? AND callId=?').run(status, Date.now(), threadId, callId);
  }
  hostSince(threadId: string): number | undefined {
    const row = this.db.prepare('SELECT sinceMs FROM host_watch WHERE threadId=?').get(threadId);
    return row ? Number(row.sinceMs) : undefined;
  }
  trackHostQuestions(threadId: string, questions: import('./async-questions.js').AsyncQuestion[]): void {
    const pending = questions.filter(q => !this.asyncAnswered(threadId, q.callId));
    for (const q of questions) this.db.prepare('UPDATE async_answers SET at=? WHERE threadId=? AND callId=?').run(Date.now(), threadId, q.callId);
    if (!pending.length) { this.db.prepare('DELETE FROM host_watch WHERE threadId=?').run(threadId); return; }
    const since = Math.min(...pending.map(q => q.askedAtMs ?? Date.now()));
    this.db.prepare('INSERT INTO host_watch VALUES(?,?) ON CONFLICT(threadId) DO UPDATE SET sinceMs=MIN(sinceMs,excluded.sinceMs)').run(threadId, since);
  }
  questionAnswers(key: string, signature: string): Json {
    const row = this.db.prepare('SELECT answers FROM question_progress WHERE key=? AND signature=?').get(key, signature);
    return row ? object(JSON.parse(string(row.answers))) : {};
  }
  saveQuestionAnswers(key: string, signature: string, answers: Json): void {
    this.db.prepare('INSERT INTO question_progress VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET signature=excluded.signature,answers=excluded.answers,at=excluded.at').run(key, signature, JSON.stringify(answers), Date.now());
  }
  clearQuestionAnswers(key: string): void { this.db.prepare('DELETE FROM question_progress WHERE key=?').run(key); }
  topicTitleRetryAt(threadId: string): number {
    return Math.max(Number(this.db.prepare('SELECT value FROM settings WHERE key=?').get('titleRetry/' + threadId)?.value ?? 0),
      Number(this.db.prepare("SELECT value FROM settings WHERE key='titleRetry/all'").get()?.value ?? 0));
  }
  deferTopicTitle(threadId: string, until: number): void {
    this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('titleRetry/' + threadId, String(until));
  }
  setCustomTopicTitle(binding: Binding, title: string | null, pending = 1): boolean {
    return !!this.db.prepare('UPDATE bindings SET customTitle=?,titlePending=? WHERE threadId=? AND topicId=? AND cwd=? AND customTitle IS ?')
      .run(title, pending, binding.threadId, binding.topicId, binding.cwd, binding.customTitle ?? null).changes;
  }
  confirmTopicTitle(threadId: string, title: string, expected?: Binding): boolean {
    const changed = this.db.prepare('UPDATE bindings SET title=?,titlePending=0 WHERE threadId=?' + (expected ? ' AND topicId=? AND cwd=? AND customTitle IS ?' : ''))
      .run(title, threadId, ...(expected ? [expected.topicId, expected.cwd, expected.customTitle ?? null] : [])).changes;
    if (changed) this.db.prepare('DELETE FROM settings WHERE key=?').run('titleRetry/' + threadId);
    return !!changed;
  }
  saveTopicRenameMenu(menu: TopicRenameMenu): void {
    this.db.prepare('UPDATE topic_rename_menus SET closed=1 WHERE topicId=?').run(menu.topicId);
    this.db.prepare('INSERT INTO topic_rename_menus(token,threadId,topicId,cwd,deliveryKey,expires,closed) VALUES(?,?,?,?,?,?,0)')
      .run(menu.token, menu.threadId, menu.topicId, menu.cwd, menu.deliveryKey, menu.expires);
  }
  topicRenameMenu(token: string): TopicRenameMenu | undefined {
    return this.db.prepare('SELECT * FROM topic_rename_menus WHERE token=?').get(token) as unknown as TopicRenameMenu | undefined;
  }
  waitingTopicRenameMenu(topicId: number): TopicRenameMenu | undefined {
    return this.db.prepare('SELECT m.* FROM topic_rename_menus m JOIN bindings b ON b.threadId=m.threadId AND b.topicId=m.topicId AND b.cwd=m.cwd WHERE m.topicId=? AND m.closed=0 ORDER BY m.rowid DESC LIMIT 1')
      .get(topicId) as unknown as TopicRenameMenu | undefined;
  }
  topicRenameReply(topicId: number, messageId: number): TopicRenameMenu | undefined {
    return this.db.prepare('SELECT * FROM topic_rename_menus WHERE topicId=? AND messageId=?').get(topicId, messageId) as unknown as TopicRenameMenu | undefined;
  }
  closeTopicRenameMenus(topicId: number): void {
    this.db.prepare('UPDATE topic_rename_menus SET closed=1 WHERE topicId=?').run(topicId);
  }
  private retireFinals(threadId: string, cwd: string, turnId: string | null = null): void {
    // Preserve deduplication if either a history read or a late event repeats a retired result.
    const removed = this.db.prepare(`DELETE FROM pending_finals WHERE threadId=? AND cwd=? AND (? IS NULL OR turnId=?)
      RETURNING turnId,topicId`).all(threadId, cwd, turnId, turnId);
    for (const row of removed) {
      this.db.prepare(`INSERT OR IGNORE INTO outbox(key,topicId,text,status,at,projectCwd,sourceThreadId)
        VALUES(?,?,'','cancelled',?,?,?)`).run(`final/${threadId}/${row.turnId}`, row.topicId!, Date.now(), cwd, threadId);
      this.db.prepare('DELETE FROM replies WHERE threadId=? AND turnId=?').run(threadId, row.turnId!);
    }
  }
  sessionDirectory(threadId: string, cwd: string): void {
    const previous = this.db.prepare('SELECT cwd FROM bindings WHERE threadId=? AND cwd<>?').get(threadId, cwd);
    if (!previous) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE bindings SET cwd=? WHERE threadId=?').run(cwd, threadId);
      this.retireFinals(threadId, string(previous.cwd));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  sessionName(threadId: string, name: string): void {
    const label = Array.from(name.replace(/[\x00-\x1f\x7f]/gu, ' ').replace(/\s+/gu, ' ').trim()).slice(0, 80).join('') || threadId.slice(0, 8);
    this.db.prepare('UPDATE bindings SET sessionName=? WHERE threadId=?').run(label, threadId);
  }
  messageMode(): MessageMode { return this.db.prepare("SELECT value FROM settings WHERE key='messageMode'").get()?.value === 'compact' ? 'compact' : 'all'; }
  setMessageMode(mode: MessageMode): void {
    if (mode !== 'all' && mode !== 'compact') throw new Error('Invalid message mode.');
    this.db.prepare("INSERT INTO settings VALUES('messageMode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode);
  }
  streamingEnabled(): boolean { return this.db.prepare("SELECT value FROM settings WHERE key='streaming'").get()?.value !== 'off'; }
  setStreaming(enabled: boolean): void {
    this.db.prepare("INSERT INTO settings VALUES('streaming',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(enabled ? 'on' : 'off');
  }
  offset(): number | undefined {
    const value = this.db.prepare("SELECT value FROM settings WHERE key='offset'").get()?.value;
    return value === undefined ? undefined : Number(value);
  }
  admit(id: number, topicId: number | null, checking = false): boolean {
    const result = this.db.prepare('INSERT OR IGNORE INTO incoming VALUES(?,?,?,?)').run(id, topicId, checking ? 'checking' : 'dispatching', Date.now());
    return Number(result.changes) > 0;
  }
  inputStatus(id: number): string | undefined {
    const status = this.db.prepare('SELECT status FROM incoming WHERE id=?').get(id)?.status;
    return typeof status === 'string' ? status : undefined;
  }
  beginInputWrite(id: number): void {
    if (!this.db.prepare("UPDATE incoming SET status='dispatching' WHERE id=? AND status='checking'").run(id).changes)
      throw new Error('Input is no longer awaiting dispatch.');
  }
  finish(id: number, status: 'done' | 'not_sent' | 'uncertain' | 'rejected'): void { this.db.prepare('UPDATE incoming SET status=? WHERE id=?').run(status, id); }
  inputReceivedAt(id: number): number | undefined {
    const at = this.db.prepare('SELECT at FROM incoming WHERE id=?').get(id)?.at;
    return typeof at === 'number' ? at : undefined;
  }
  advance(id: number): void {
    this.db.prepare("INSERT INTO settings VALUES('offset',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(value AS INTEGER)<CAST(excluded.value AS INTEGER)").run(String(id + 1));
  }
  awaitReply(threadId: string, inputId: number, turnId: string | null): void {
    this.db.prepare('INSERT INTO replies VALUES(?,?,?) ON CONFLICT(threadId) DO UPDATE SET inputId=excluded.inputId,turnId=excluded.turnId').run(threadId, inputId, turnId);
  }
  revokeContinuation(threadId: string): void {
    this.db.prepare('DELETE FROM stream_continuations WHERE threadId=?').run(threadId);
  }
  continuation(click: StreamClick): { reader: string | null } | undefined {
    const { binding, token, ownerId, messageId } = click;
    if (messageId < 1 || !binding.lastTurn) return;
    return this.db.prepare(`SELECT w.token AS reader FROM stream_continuations c
      JOIN bindings b ON b.threadId=c.threadId AND b.topicId=c.topicId AND b.cwd=c.cwd AND b.lastTurn=c.turnId
      JOIN outbox o ON o.key=c.deliveryKey AND o.sourceThreadId=c.threadId AND o.topicId=c.topicId AND o.projectCwd=c.cwd
      LEFT JOIN widget_answers w ON w.deliveryKey=c.deliveryKey
      WHERE c.token=? AND c.ownerId=? AND c.threadId=? AND c.turnId=? AND c.topicId=? AND c.cwd=?
        AND o.status='sent' AND o.messageId=? AND NOT EXISTS (SELECT 1 FROM replies WHERE threadId=c.threadId)
        AND NOT EXISTS (SELECT 1 FROM turn_stops WHERE threadId=c.threadId AND turnId=c.turnId)
        AND NOT EXISTS (SELECT 1 FROM agent_restarts WHERE threadId=c.threadId AND status IN ('queued','waiting','dispatching','uncertain'))`)
      .get(token, ownerId, binding.threadId, binding.lastTurn, binding.topicId, binding.cwd, messageId) as { reader: string | null } | undefined;
  }
  reserveReply(threadId: string, inputId: number, turnId: string | null, tracked: boolean, click?: StreamClick): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (click && (!tracked || turnId !== null || threadId !== click.binding.threadId || !this.continuation(click))) {
        this.db.exec('ROLLBACK');
        return false;
      }
      // An ordinary new instruction also supersedes the button, but only once it can be dispatched.
      if (tracked) this.beginInputWrite(inputId);
      if (turnId === null) this.revokeContinuation(threadId);
      this.awaitReply(threadId, inputId, turnId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  reply(threadId: string): { inputId: number; turnId: string | null } | undefined {
    return this.db.prepare('SELECT inputId,turnId FROM replies WHERE threadId=?').get(threadId) as { inputId: number; turnId: string | null } | undefined;
  }
  replyTurn(threadId: string, inputId: number, turnId: string): void {
    this.db.prepare('UPDATE replies SET turnId=? WHERE threadId=? AND inputId=?').run(turnId, threadId, inputId);
  }
  clearReply(threadId: string, inputId: number): void { this.db.prepare('DELETE FROM replies WHERE threadId=? AND inputId=?').run(threadId, inputId); }
  reserveTurnStop(threadId: string, turnId: string): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO turn_stops VALUES(?,?,'requested',?)").run(threadId, turnId, Date.now()).changes) > 0;
  }
  turnStop(threadId: string, turnId: string): { status: TurnStopStatus } | undefined {
    return this.db.prepare('SELECT status FROM turn_stops WHERE threadId=? AND turnId=?').get(threadId, turnId) as { status: TurnStopStatus } | undefined;
  }
  markTurnStop(threadId: string, turnId: string, status: TurnStopStatus): void {
    this.db.prepare("UPDATE turn_stops SET status=?,at=? WHERE threadId=? AND turnId=? AND status<>'completed'").run(status, Date.now(), threadId, turnId);
  }
  rejectTurnStop(threadId: string, turnId: string): void {
    this.db.prepare("DELETE FROM turn_stops WHERE threadId=? AND turnId=? AND status='requested'").run(threadId, turnId);
  }
  pendingTurnStops(threadId?: string): { threadId: string; turnId: string; status: TurnStopStatus }[] {
    return this.db.prepare("SELECT threadId,turnId,status FROM turn_stops WHERE status<>'completed' AND (? IS NULL OR threadId=?) ORDER BY at LIMIT 128")
      .all(threadId ?? null, threadId ?? null) as { threadId: string; turnId: string; status: TurnStopStatus }[];
  }
  pendingUnsubscribes(): { threadId: string; replacementId: string }[] {
    return this.db.prepare('SELECT threadId,replacementId FROM subscription_cleanup WHERE retryAt<=? ORDER BY rowid LIMIT 64')
      .all(Date.now()) as { threadId: string; replacementId: string }[];
  }
  enqueueUnsubscribe(threadId: string, replacementId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO subscription_cleanup(threadId,replacementId) VALUES(?,?)').run(threadId, replacementId);
  }
  completeUnsubscribe(threadId: string): void { this.db.prepare('DELETE FROM subscription_cleanup WHERE threadId=?').run(threadId); }
  deferUnsubscribe(threadId: string): void { this.db.prepare('UPDATE subscription_cleanup SET retryAt=? WHERE threadId=?').run(Date.now() + 5000, threadId); }
  enqueueOwnerNotice(key: string, topicId: number | null, text: string, markup: Json | null = null): void {
    if (!key.startsWith('notice/') && !key.startsWith('attention/status/')) throw new Error('Owner notices require a notice or status key.');
    this.enqueue(key, null, text, markup);
    this.db.prepare("UPDATE outbox SET topicId=? WHERE key=? AND projectCwd IS NULL AND sourceThreadId IS NULL AND status IN ('pending','deferred')").run(topicId, key);
  }
  /** Outbox supplies the same route checks used immediately before sending. */
  setDeliveryAccess(check: (context: DeliveryContext) => DirectoryAccess): void {
    this.deliveryAccess = check;
  }

  // Keep the original status, order, partial receipts and retry deadlines while lending a slot.
  // Re-evaluate the whole excess on each admission: a recovered route no longer lends capacity.
  private admitDelivery(context: DeliveryContext, write: () => void): void {
    const total = Number(this.db.prepare(`SELECT count(*) AS n FROM outbox WHERE ${OCCUPIED_SQL}`).get()!.n);
    if (total < MAX_ACTIVE_DELIVERIES) { write(); return; }
    const needed = total + 1 - MAX_ACTIVE_DELIVERIES;
    if (needed > MAX_PAUSED_DELIVERIES || !this.deliveryAccess || this.deliveryAccess(context) !== 'allowed' ||
        (context.topicId !== null && context.sourceThreadId && this.topicOperation(context.sourceThreadId))) throw new DeliveryQueueFullError();
    const park: number[] = [];
    const checked = new Map<string, DirectoryAccess>();
    const candidates = this.db.prepare(`SELECT id,topicId,projectCwd,sourceThreadId,status FROM outbox
      WHERE status IN ('pending','blocked') AND ${OCCUPIED_SQL} AND NOT ${OWNER_NOTICE_SQL} ORDER BY id DESC`);
    for (const row of candidates.iterate()) {
      const candidate = deliveryContext(row);
      const key = JSON.stringify(candidate);
      let access = checked.get(key);
      if (!access) {
        access = this.deliveryAccess(candidate);
        checked.set(key, access);
      }
      if (access === 'unavailable' || (row.status === 'blocked' && access === 'allowed')) park.push(Number(row.id));
      if (park.length === needed) break;
    }
    if (park.length < needed) throw new DeliveryQueueFullError();
    this.db.exec('SAVEPOINT queue_reserve');
    try {
      this.db.prepare(`WITH reserve AS MATERIALIZED (SELECT value FROM json_each(?))
        UPDATE outbox SET parked=id IN reserve WHERE ${OCCUPIED_SQL} AND parked<>(id IN reserve)`).run(JSON.stringify(park));
      write();
      this.db.exec('RELEASE queue_reserve');
    } catch (error) { this.db.exec('ROLLBACK TO queue_reserve; RELEASE queue_reserve'); throw error; }
  }
  enqueue(key: string, topicId: number | null, text: string, markup: Json | null = null, projectCwd?: string, sourceThreadId?: string, label?: string | null): void {
    // A duplicate remains a no-op even while admission is full or after an uncertain send.
    if (this.deliveryExists(key)) return;
    const approval = key.startsWith('prompt/approval/') && this.db.prepare('SELECT 1 FROM approval_cards WHERE deliveryKey=?').get(key);
    const cachedAnswer = /^(?:attention\/widget-answer|attention\/final-widget-fallback)\//u.test(key);
    if (!approval && !cachedAnswer && text.length > 40_000) text = text.slice(0, 39_900) + '\n[Message shortened. See the terminal for the full answer.]';
    const durable = key.startsWith('final/') || key.startsWith('attention/');
    const binding = topicId === null ? undefined : this.topic(topicId);
    const blocked = binding && this.topicOperation(binding.threadId);
    // Final answers are durable before queue admission and remain outside the active-work cap.
    const status = blocked ? key.startsWith('prompt/') ? 'cancelled' : 'blocked' : durable ? 'deferred' : 'pending';
    const sessionName = label ?? binding?.taskName ?? binding?.sessionName ?? (sourceThreadId ? this.binding(sourceThreadId)?.sessionName : null) ?? null;
    const cwd = projectCwd ?? binding?.cwd ?? null, thread = sourceThreadId ?? binding?.threadId ?? null;
    const insert = () => this.db.prepare('INSERT OR IGNORE INTO outbox(key,topicId,text,markup,at,status,projectCwd,sourceThreadId,sessionName) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(key, topicId, text, markup === null ? null : JSON.stringify(markup), Date.now(), status, cwd, thread, sessionName);
    if (durable || status === 'cancelled') insert();
    else this.admitDelivery({ topicId, projectCwd: cwd, sourceThreadId: thread, ownerNotice: !cwd && !thread && key.startsWith('notice/') }, insert);
  }
  // Only a live native request can claim a proposal. Persist no transport credentials or decision tokens here.
  saveFileProposal(thread: string, turn: string, item: string, changes: unknown[], identity?: string, patch = false): boolean {
    if (!thread || !turn || !item) return false;
    const reason = fileReviewError(changes);
    // A native patch can supersede an already displayed review. A history lookup cannot.
    const update = this.db.prepare(`INSERT INTO file_proposals VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(threadId,turnId,itemId) DO UPDATE SET at=excluded.at,changes=excluded.changes,
      reason=excluded.reason,requestIdentity=COALESCE(excluded.requestIdentity,file_proposals.requestIdentity)
      WHERE (file_proposals.changes IS NOT excluded.changes OR file_proposals.reason IS NOT excluded.reason)
        AND (? OR file_proposals.requestIdentity IS NULL OR (file_proposals.changes IS NULL AND excluded.changes IS NOT NULL
          AND (excluded.requestIdentity IS NULL OR excluded.requestIdentity=file_proposals.requestIdentity)))`)
      .run(thread, turn, item, Date.now(), reason ? null : JSON.stringify(changes), reason, identity ?? null, Number(patch));
    if (!update.changes) return false;
    this.db.exec('DELETE FROM file_proposals WHERE rowid IN (SELECT rowid FROM file_proposals ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 128)');
    return true;
  }
  fileProposal(thread: string, turn: string, item: string, identity: string): { changes?: unknown[]; reason?: string } {
    const row = this.db.prepare(`UPDATE file_proposals SET requestIdentity=? WHERE threadId=? AND turnId=? AND itemId=?
      AND (requestIdentity IS NULL OR requestIdentity=?) RETURNING changes,reason`).get(identity, thread, turn, item, identity);
    return !row ? {} : row.changes ? { changes: JSON.parse(string(row.changes)) as unknown[] } : { reason: string(row.reason) };
  }

  approvalCard(cardIdentity: string, identity: string, threadId: string, turnId: string, requestId: string | number, ownerToken: string): ApprovalCard {
    this.db.prepare("INSERT OR IGNORE INTO approval_requests VALUES(?,?,?,?,'pending',?)")
      .run(identity, threadId, turnId, JSON.stringify(requestId), Date.now());
    this.db.prepare('UPDATE approval_requests SET at=? WHERE identity=?').run(Date.now(), identity);
    this.db.prepare('INSERT OR IGNORE INTO approval_cards VALUES(?,?,?,?,?)').run(cardIdentity, `prompt/approval/card/${randomUUID()}`, identity, ownerToken, Date.now());
    this.db.prepare('UPDATE approval_cards SET ownerToken=?,at=? WHERE identity=?').run(ownerToken, Date.now(), cardIdentity);
    return this.db.prepare('SELECT r.identity,c.deliveryKey,r.status FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE c.identity=?').get(cardIdentity) as unknown as ApprovalCard;
  }
  approvalReceipt(key: string): { status: string; messageId: number | null; markup: Json | null } | undefined {
    const row = this.db.prepare('SELECT status,messageId,markup FROM outbox WHERE key=?').get(key);
    return row ? { status: string(row.status), messageId: typeof row.messageId === 'number' ? row.messageId : null,
      markup: typeof row.markup === 'string' ? object(JSON.parse(row.markup)) : null } : undefined;
  }
  /** Explicit owner recovery rotates one live review attempt; native decision identity stays unchanged. */
  replaceApprovalCard(key: string, ownerToken: string, nextToken: string, markup: Json, parts?: RichDeliveryPart[]): { deliveryKey: string; messageId: number | null } | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`SELECT o.* FROM outbox o JOIN approval_cards c ON c.deliveryKey=o.key
        JOIN approval_requests r ON r.identity=c.requestIdentity
        WHERE o.key=? AND c.ownerToken=? AND r.status='pending' AND o.status IN ('sent','uncertain')`).get(key, ownerToken);
      if (!row) { this.db.exec('COMMIT'); return; }
      const deliveryKey = `prompt/approval/card/${randomUUID()}`;
      this.db.prepare('UPDATE approval_cards SET deliveryKey=?,ownerToken=?,at=? WHERE deliveryKey=? AND ownerToken=?')
        .run(deliveryKey, nextToken, Date.now(), key, ownerToken);
      this.enqueue(deliveryKey, Number(row.topicId), string(row.text), markup, string(row.projectCwd), string(row.sourceThreadId));
      if (parts) this.db.prepare('UPDATE outbox SET richPlan=? WHERE key=?').run(JSON.stringify(parts), deliveryKey);
      this.db.exec('COMMIT');
      return { deliveryKey, messageId: typeof row.messageId === 'number' ? row.messageId : null };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  approvalPending(identity: string): boolean { return this.db.prepare("SELECT status FROM approval_requests WHERE identity=?").get(identity)?.status === 'pending'; }
  ownsApprovalCard(key: string, ownerToken: string): boolean {
    return this.db.prepare('SELECT ownerToken FROM approval_cards WHERE deliveryKey=?').get(key)?.ownerToken === ownerToken;
  }
  finishMcpApprovalCard(key: string, ownerToken: string): void {
    this.db.prepare("UPDATE approval_cards SET ownerToken='',at=? WHERE deliveryKey=? AND ownerToken=?").run(Date.now(), key, ownerToken);
    this.db.prepare("UPDATE outbox SET status='cancelled' WHERE key=? AND status IN ('pending','held','sending')").run(key);
  }
  retireMcpApprovalCards(): { key: string; topicId: number; text: string }[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const live = "SELECT deliveryKey FROM approval_cards WHERE requestIdentity LIKE 'mcp/%' AND ownerToken!=''";
      const messages = this.db.prepare(`SELECT key,topicId,text FROM outbox WHERE key IN (${live}) AND messageId IS NOT NULL`).all();
      this.db.exec(`UPDATE outbox SET status='cancelled' WHERE key IN (${live}) AND status IN ('pending','held','sending')`);
      this.db.exec(`UPDATE approval_cards SET ownerToken='' WHERE deliveryKey IN (${live})`);
      this.db.exec('COMMIT');
      return messages.map(row => ({ key: string(row.key), topicId: Number(row.topicId), text: string(row.text) }));
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  approvalDeliveryActive(key: string): boolean {
    const row = this.db.prepare(`SELECT r.status AS requestStatus,o.status AS deliveryStatus FROM approval_cards c
      JOIN approval_requests r ON r.identity=c.requestIdentity JOIN outbox o ON o.key=c.deliveryKey WHERE c.deliveryKey=?`).get(key);
    return !row || row.requestStatus === 'pending' && row.deliveryStatus === 'sending';
  }
  invalidateApprovalMarkup(key: string): void { this.db.prepare("UPDATE outbox SET markup=NULL WHERE key=? AND status='sent'").run(key); }
  consumeApproval(identity: string): boolean {
    return Number(this.db.prepare("UPDATE approval_requests SET status='consumed',at=? WHERE identity=? AND status='pending'").run(Date.now(), identity).changes) === 1;
  }
  resolveApproval(threadId: string, requestId: string | number): void {
    this.db.prepare('DELETE FROM file_proposals WHERE requestIdentity IN (SELECT identity FROM approval_requests WHERE threadId=? AND requestId=?)')
      .run(threadId, JSON.stringify(requestId));
    this.db.prepare("UPDATE approval_requests SET status='resolved',at=? WHERE threadId=? AND requestId=?").run(Date.now(), threadId, JSON.stringify(requestId));
    this.cancelResolvedApprovalCards();
  }
  resolveApprovalTurn(threadId: string, turnId: string): void {
    this.db.prepare('DELETE FROM file_proposals WHERE threadId=? AND turnId=?').run(threadId, turnId);
    this.db.prepare("UPDATE approval_requests SET status='resolved',at=? WHERE threadId=? AND (turnId=? OR turnId='')").run(Date.now(), threadId, turnId);
    this.cancelResolvedApprovalCards();
  }
  private cancelResolvedApprovalCards(): void {
    this.db.exec("UPDATE outbox SET status='cancelled' WHERE status IN ('pending','held','sending') AND key IN (SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='resolved')");
  }
  approvalMarkup(key: string, markup: Json, ownerToken: string): boolean {
    const held = this.db.prepare(`SELECT topicId,projectCwd,sourceThreadId FROM outbox WHERE key=? AND status='held'
      AND key IN (SELECT deliveryKey FROM approval_cards WHERE ownerToken=?)`).get(key, ownerToken);
    let updated = false;
    const write = () => {
      updated = Number(this.db.prepare(`UPDATE outbox SET markup=?,parked=CASE WHEN status='held' THEN 0 ELSE parked END,
        status=CASE WHEN status='held' THEN 'pending' ELSE status END
        WHERE key=? AND key IN (SELECT deliveryKey FROM approval_cards WHERE ownerToken=?) AND status IN ('pending','held','sent')`)
        .run(JSON.stringify(markup), key, ownerToken).changes) > 0;
    };
    if (!held) write();
    else {
      try { this.admitDelivery(deliveryContext(held), write); }
      catch (error) { if (!(error instanceof DeliveryQueueFullError)) throw error; }
    }
    return updated;
  }
  next(paused: readonly DeliveryContext[] = []): Delivery | undefined {
    // A disconnected volume can occupy the entire active queue. While it is offline,
    // select the next reachable item directly, including deferred finals, without
    // changing paused rows or their retry deadlines.
    if (!paused.length) this.db.prepare(`UPDATE outbox SET status='pending',parked=0 WHERE id IN (
      SELECT id FROM outbox WHERE status='deferred' AND retryAt<=? ORDER BY CASE WHEN key LIKE 'attention/%' THEN 0 ELSE 1 END,id
      LIMIT MAX(0,${MAX_ACTIVE_DELIVERIES}-(SELECT count(*) FROM outbox WHERE ${OCCUPIED_SQL}))
    )`).run(Date.now());
    const reachable = `(${OWNER_NOTICE_SQL} OR NOT EXISTS (
      SELECT 1 FROM json_each(?) p WHERE p.value->>'topicId' IS outbox.topicId AND p.value->>'projectCwd' IS outbox.projectCwd
        AND p.value->>'sourceThreadId' IS outbox.sourceThreadId
    ))`;
    const excluded = JSON.stringify(paused);
    if (this.db.prepare("SELECT 1 FROM outbox WHERE parked=1 AND status IN ('pending','blocked') LIMIT 1").get()) {
      // Reassign only the excess after a remount or restart. Unreachable work yields first.
      this.db.prepare(`WITH overflow AS MATERIALIZED (
        SELECT id FROM outbox WHERE status IN ('pending','blocked') AND ${OCCUPIED_SQL}
        ORDER BY CASE WHEN status='blocked' OR NOT ${reachable} THEN 0 WHEN retryAt>? THEN 1
          WHEN key LIKE 'attention/%' OR key LIKE 'prompt/%' THEN 3 ELSE 2 END,id DESC
        LIMIT MAX(0,(SELECT count(*) FROM outbox WHERE ${OCCUPIED_SQL})-${MAX_ACTIVE_DELIVERIES})
      ) UPDATE outbox SET parked=id IN overflow WHERE status IN ('pending','blocked') AND parked<>(id IN overflow)`)
        .run(excluded, Date.now());
    }
    const available = `status IN ('pending','deferred')${paused.length ? ' AND ' + reachable : ''}`;
    const row = this.db.prepare(`SELECT *,${OWNER_NOTICE_SQL} AS ownerNotice FROM outbox WHERE parked=0 AND ${available} AND retryAt<=?
      ORDER BY CASE WHEN key LIKE 'attention/%' OR key LIKE 'prompt/%' THEN 0 WHEN key LIKE 'notice/final-pin/%' THEN 2 ELSE 1 END,id LIMIT 1`)
      .get(...(paused.length ? [excluded] : []), Date.now());
    if (!row) return undefined;
    const continuation = /^(?:attention\/final-widget-fallback\/)?final\//u.test(string(row.key)) ?
      this.db.prepare(`SELECT c.token FROM stream_continuations c JOIN bindings b ON b.threadId=c.threadId AND b.lastTurn=c.turnId
        WHERE c.deliveryKey=? AND c.topicId=b.topicId AND c.cwd=b.cwd`).get(string(row.key)) : undefined;
    return {
      ...deliveryContext(row), id: Number(row.id), key: string(row.key), text: string(row.text),
      markup: continuation ? { inline_keyboard: [[{ text: 'Continue', callback_data: `continue:${string(continuation.token)}` }]] } :
        row.markup === null ? null : object(JSON.parse(string(row.markup))),
      sessionName: typeof row.sessionName === 'string' ? row.sessionName : null,
      projectLabel: this.workspaceLabel(typeof row.projectCwd === 'string' ? row.projectCwd : null),
      richPlan: typeof row.richPlan === 'string' ? JSON.parse(row.richPlan) as RichDeliveryPart[] : null,
      nextPart: Number(row.nextPart), messageId: row.messageId === null ? null : Number(row.messageId),
    };
  }
  sending(id: number): void {
    this.db.prepare(`UPDATE outbox SET status='sending',messageId=CASE WHEN key IN (SELECT deliveryKey FROM widget_answers) THEN NULL ELSE messageId END
      WHERE id=? AND status IN ('pending','deferred')`).run(id);
  }
  saveRichPlan(id: number, parts: RichDeliveryPart[]): void {
    this.db.prepare("UPDATE outbox SET richPlan=? WHERE id=? AND status='sending'").run(JSON.stringify(parts), id);
  }
  pauseTextDelivery(id: number, parts: RichDeliveryPart[], nextPart: number, messageId: number | null, retryAt = 0): void {
    // Freeze the actual chunk boundaries (including any entity fallback) together with the cursor.
    this.db.prepare(`UPDATE outbox SET richPlan=?,nextPart=?,messageId=?,retryAt=?,status=${REQUEUE_SQL} WHERE id=? AND status='sending'`)
      .run(JSON.stringify(parts), nextPart, messageId, retryAt, id);
  }
  private queueFinalPin(row: Record<string, unknown> | undefined, messageId: number, pin: { ownerId: number; context: DeliveryContext }): void {
    if (!row || messageId < 1 || typeof row.topicId !== 'number' || typeof row.projectCwd !== 'string' || typeof row.sourceThreadId !== 'string' ||
        row.topicId !== pin.context.topicId || row.projectCwd !== pin.context.projectCwd || row.sourceThreadId !== pin.context.sourceThreadId) return;
    const key = string(row.key); const backup = 'attention/final-widget-fallback/';
    const original = key.startsWith(backup) ? key.slice(backup.length) : key;
    if (!original.startsWith('final/')) return;
    const plan: RichDeliveryPart[] = [{ method: 'pinChatMessage', params: { chat_id: pin.ownerId, message_id: messageId },
      pinContext: { threadId: row.sourceThreadId, topicId: row.topicId, cwd: row.projectCwd } }];
    this.db.prepare(`INSERT OR IGNORE INTO outbox(key,topicId,text,markup,at,status,projectCwd,sourceThreadId,sessionName,richPlan)
      VALUES(?,?,'',NULL,?,'deferred',?,?,?,?)`).run(`notice/final-pin/${original}`, row.topicId, Date.now(), row.projectCwd, row.sourceThreadId,
      typeof row.sessionName === 'string' ? row.sessionName : null, JSON.stringify(plan));
  }
  rememberFinalPin(id: number, messageId: number, pin: { ownerId: number; context: DeliveryContext } | undefined): void {
    if (pin) this.queueFinalPin(this.db.prepare('SELECT * FROM outbox WHERE id=?').get(id), messageId, pin);
  }
  finalPinUncertain(id: number): void {
    this.db.prepare("UPDATE outbox SET status='pin-uncertain' WHERE id=? AND status='sending'").run(id);
  }
  acceptRichPart(id: number, index: number, messageId: number | null, pin?: { ownerId: number; context: DeliveryContext }): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Another operation can report the topic missing while this confirmed part is in flight.
      const changed = this.db.prepare("UPDATE outbox SET nextPart=?,messageId=? WHERE id=? AND status IN ('sending','blocked') AND nextPart=?").run(index + 1, messageId, id, index).changes;
      if (changed && index === 0 && messageId !== null && pin) this.rememberFinalPin(id, messageId, pin);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  acceptApprovalPart(id: number, index: number, messageId: number): boolean {
    // Retirement can hold an in-flight send. Keep its receipt without releasing the hold.
    return this.db.prepare(`UPDATE outbox SET nextPart=?,messageId=?,status=CASE WHEN status='sending' THEN 'pending' ELSE status END
      WHERE id=? AND status IN ('sending','pending','held') AND nextPart=? AND key IN (
        SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='pending') RETURNING status`)
      .get(index + 1, messageId, id, index)?.status === 'pending';
  }
  pauseApprovalPart(id: number, index: number, retryAt: number): boolean {
    return this.db.prepare(`UPDATE outbox SET status=CASE WHEN status='sending' THEN 'pending' ELSE status END,retryAt=?
      WHERE id=? AND status IN ('sending','pending','held') AND nextPart=? AND key IN (
        SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='pending') RETURNING status`)
      .get(retryAt, id, index)?.status === 'pending';
  }
  completeApprovalDelivery(id: number, parts: number, armed = parts === 1): void {
    this.db.prepare(`UPDATE outbox SET status='sent',markup=CASE WHEN ?=1 THEN markup ELSE NULL END WHERE id=? AND status IN ('sending','pending')
      AND nextPart=? AND messageId IS NOT NULL AND key IN (
        SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='pending')`).run(Number(armed), id, parts);
  }
  delivered(id: number, messageId: number | null): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE outbox SET status='sent',messageId=? WHERE id=?").run(messageId, id);
      this.db.prepare('UPDATE topic_rename_menus SET messageId=? WHERE deliveryKey IN (SELECT key FROM outbox WHERE id=?)').run(messageId, id);
      this.db.prepare('UPDATE widget_answers SET messageId=? WHERE deliveryKey IN (SELECT key FROM outbox WHERE id=?)').run(messageId, id);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  uncertain(id: number): void { this.db.prepare("UPDATE outbox SET status='uncertain' WHERE id=?").run(id); }
  deliveryContexts(): DeliveryContext[] {
    return this.db.prepare(`SELECT DISTINCT topicId,projectCwd,sourceThreadId,${OWNER_NOTICE_SQL} AS ownerNotice FROM outbox WHERE status IN ('pending','blocked','deferred','held')`).all()
      .map(deliveryContext);
  }
  cancelContext(context: DeliveryContext): void {
    this.db.prepare(`UPDATE outbox SET status='cancelled' WHERE topicId IS ? AND projectCwd IS ? AND sourceThreadId IS ? AND ${OWNER_NOTICE_SQL}=? AND status IN ('pending','blocked','deferred','held')`).run(context.topicId, context.projectCwd, context.sourceThreadId, context.ownerNotice ? 1 : 0);
  }
  cancelDelivery(id: number): void { this.db.prepare("UPDATE outbox SET status='cancelled' WHERE id=? AND status IN ('pending','blocked','deferred','sending')").run(id); }
  pendingFinalCount(): number {
    return Number(this.db.prepare(`SELECT (SELECT count(*) FROM pending_finals) +
      (SELECT count(*) FROM outbox WHERE key LIKE 'final/%' AND status IN ('pending','blocked','deferred')) AS n`).get()?.n ?? 0);
  }
  cancelPrompt(key: string): number | undefined {
    const id = this.promptMessage(key);
    this.db.prepare("UPDATE outbox SET status=CASE WHEN key IN (SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity WHERE r.status='pending') THEN 'held' ELSE 'cancelled' END WHERE key=? AND status IN ('pending','held','sending')").run(key);
    return typeof id === 'number' ? id : undefined;
  }
  promptMessage(key: string): number | undefined {
    const id = this.db.prepare('SELECT messageId FROM outbox WHERE key=?').get(key)?.messageId;
    return typeof id === 'number' ? id : undefined;
  }
  uncertainCount(): number {
    const files = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_jobs'").get()
      ? Number(this.db.prepare("SELECT count(*) AS n FROM file_jobs WHERE status='uncertain'").get()?.n ?? 0) : 0;
    return files + Number(this.db.prepare("SELECT (SELECT count(*) FROM incoming WHERE status='uncertain')+(SELECT count(*) FROM outbox WHERE status='uncertain')+(SELECT count(*) FROM widget_cards WHERE everUncertain=1) AS n").get()?.n ?? 0);
  }
  prune(): void {
    this.db.prepare("DELETE FROM turn_stops WHERE status='completed' AND at<?").run(Date.now() - 7 * 24 * 60 * 60_000);
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.db.prepare('DELETE FROM file_proposals WHERE at<?').run(cutoff);
    this.db.prepare("DELETE FROM incoming WHERE at<? AND status IN ('done','rejected','not_sent')").run(cutoff);
    this.db.prepare("DELETE FROM agent_restarts WHERE json_extract(payload,'$.at')<? AND status IN ('sent','failed','dismissed')").run(cutoff);
    // The sent recovery card identifies both the attempt and the message allowed to recover it.
    this.db.prepare(`DELETE FROM outbox
      WHERE at<? AND status IN ('sent','cancelled','pin-uncertain')
        AND key NOT IN (SELECT c.deliveryKey FROM approval_cards c JOIN approval_requests r ON r.identity=c.requestIdentity
          WHERE r.status IN ('pending','consumed') AND (r.identity NOT LIKE 'mcp/%' OR c.ownerToken!=''))
        AND NOT (status='sent' AND key IN (
          SELECT 'topic-problem/' || attempt FROM topic_operations WHERE status IN ('failed','uncertain')
        ))`).run(cutoff);
    this.db.prepare(`DELETE FROM stream_continuations WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE key=stream_continuations.deliveryKey)
      OR NOT EXISTS (SELECT 1 FROM bindings WHERE threadId=stream_continuations.threadId AND lastTurn=stream_continuations.turnId)`).run();
    this.db.prepare(`DELETE FROM approval_cards WHERE at<? AND
      (requestIdentity IN (SELECT identity FROM approval_requests WHERE status='resolved') OR requestIdentity LIKE 'mcp/%' AND ownerToken='')
      AND deliveryKey NOT IN (SELECT key FROM outbox WHERE status='uncertain')`).run(cutoff);
    this.db.prepare(`DELETE FROM approval_requests WHERE (status='resolved' OR identity LIKE 'mcp/%' AND status='pending')
      AND at<? AND identity NOT IN (SELECT requestIdentity FROM approval_cards)`).run(cutoff);
    this.db.prepare('DELETE FROM async_answers WHERE at<? AND threadId NOT IN (SELECT threadId FROM host_watch)').run(cutoff);
    this.db.prepare('DELETE FROM question_progress WHERE at<?').run(cutoff);
    this.db.prepare('DELETE FROM turn_tasks WHERE at<? AND NOT EXISTS (SELECT 1 FROM bindings b WHERE b.threadId=turn_tasks.threadId AND b.taskTurnId=turn_tasks.turnId)').run(cutoff);
  }
}
