import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { deliveryRetryAt } from './delivery-limit.js';

interface QueueSummary {
  rows: number;
  pending: number;
  oldestPendingAt: number | null;
}

export interface DoctorState {
  pending: number;
  uncertain: number;
  pendingFiles: number;
  uncertainFiles: number;
  inProgress: number;
  pauseSeconds: number;
  incoming: { notSent: number; rejected: number; uncertain: number };
  storage: {
    databaseBytes: number;
    walBytes: number;
    outbox: QueueSummary;
    files: QueueSummary | null;
    cachedReplies: { count: number; textBytes: number | null } | null;
    sessionRecords: number | null;
    closedMenus: number | null;
  };
  ownsScratch(cwd: string, threadId: string): boolean;
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid relay state path.');
  return stat;
}

function walSize(file: string): number | undefined {
  const wal = regular(file + '-wal');
  if (!!wal !== !!regular(file + '-shm') || regular(file + '-journal')) throw new Error('Relay state is not ready.');
  return wal?.size;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column);
}

function queueSummary(db: DatabaseSync, table: 'outbox' | 'file_jobs'): QueueSummary {
  const pending = table === 'outbox' ? "status IN ('pending','blocked','deferred','held')" : "status IN ('preparing','pending')";
  // Missing or malformed times make the age unknown, even when other rows are dated.
  const dated = hasColumn(db, table, 'at');
  const oldest = dated ? `min(CASE WHEN typeof(at)='integer' AND at BETWEEN 1 AND ? THEN at ELSE 0 END) FILTER (WHERE ${pending})` : 'NULL';
  const row = db.prepare(`SELECT count(*) AS rows, count(*) FILTER (WHERE ${pending}) AS pending,
    ${oldest} AS oldest FROM ${table}`).get(...(dated ? [Date.now()] : []))!;
  return { rows: Number(row.rows), pending: Number(row.pending), oldestPendingAt: row.oldest ? Number(row.oldest) : null };
}

export function readDoctorState(home: string, options: { redact?: boolean; ownerId?: number | undefined } = {}): DoctorState | undefined {
  const file = join(home, 'state.sqlite');
  const before = regular(file);
  if (!before) return;
  // A normal reader creates WAL sidecars on a closed database. An immutable reader ignores a live WAL.
  const live = walSize(file) !== undefined;
  const db = new DatabaseSync(pathToFileURL(file).href + (live ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    const count = (sql: string): number => Number(db.prepare(sql).get()!.n);
    const outbox = queueSummary(db, 'outbox');
    const files = tables.has('file_jobs') ? queueSummary(db, 'file_jobs') : null;
    const pending = outbox.pending +
      (tables.has('pending_finals') ? count('SELECT count(*) AS n FROM pending_finals') : 0);
    const received = db.prepare(`SELECT count(*) FILTER (WHERE status='not_sent') AS notSent,
      count(*) FILTER (WHERE status='rejected') AS rejected, count(*) FILTER (WHERE status='uncertain') AS uncertain,
      count(*) FILTER (WHERE status IN ('checking','dispatching')) AS active FROM incoming`).get()!;
    const incoming = { notSent: Number(received.notSent), rejected: Number(received.rejected), uncertain: Number(received.uncertain) };
    const uncertain = incoming.uncertain +
      count("SELECT count(*) AS n FROM outbox WHERE status='uncertain'") +
      (tables.has('widget_cards') ? count('SELECT count(*) AS n FROM widget_cards WHERE everUncertain=1') : 0);
    const uncertainFiles = tables.has('file_jobs') ? count("SELECT count(*) AS n FROM file_jobs WHERE status='uncertain'") : 0;
    // Until the worker restarts these can describe either a live operation or an interrupted one.
    const inProgress = Number(received.active) +
      count("SELECT count(*) AS n FROM outbox WHERE status='sending'") +
      (tables.has('file_jobs') ? count("SELECT count(*) AS n FROM file_jobs WHERE status='sending'") : 0) +
      (tables.has('widget_cards') ? count("SELECT count(*) AS n FROM widget_cards WHERE delivery='sending'") : 0);
    const cachedReplies = tables.has('widget_answers') ? {
      count: count('SELECT count(*) AS n FROM widget_answers'),
      textBytes: hasColumn(db, 'widget_answers', 'text') ? count('SELECT coalesce(sum(octet_length(text)),0) AS n FROM widget_answers') : null,
    } : null;
    const sessionRecords = tables.has('new_sessions') ? count('SELECT count(*) AS n FROM new_sessions') : null;
    const closedMenus = tables.has('topic_rename_menus') && hasColumn(db, 'topic_rename_menus', 'closed')
      ? count('SELECT count(*) AS n FROM topic_rename_menus WHERE closed=1') : null;
    const retryAt = options.ownerId !== undefined && tables.has('settings') ? deliveryRetryAt(db, options.ownerId) : 0;
    const scratch = !options.redact && tables.has('new_sessions') ? db.prepare(`SELECT json_extract(payload,'$.cwd') AS cwd,
      json_extract(payload,'$.threadId') AS threadId FROM new_sessions
      WHERE status IN ('persisted','topic','ready') AND json_extract(payload,'$.kind')='scratch'`).all() : [];
    const after = regular(file);
    const walBytes = walSize(file);
    if (!after || after.ino !== before.ino || (walBytes !== undefined) !== live || (!live && after.mtimeMs !== before.mtimeMs)) {
      throw new Error('Relay state changed during inspection.');
    }
    return { pending, uncertain, pendingFiles: files?.pending ?? 0, uncertainFiles, inProgress, incoming,
      pauseSeconds: Number.isSafeInteger(retryAt) ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : 0,
      storage: { databaseBytes: after.size, walBytes: walBytes ?? 0, outbox, files, cachedReplies, sessionRecords, closedMenus },
      ownsScratch: (cwd, threadId) => scratch.some(row => row.cwd === cwd && row.threadId === threadId) };
  } finally { db.close(); }
}
