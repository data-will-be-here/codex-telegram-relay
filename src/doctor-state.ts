import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export interface DoctorState {
  pending: number;
  uncertain: number;
  pendingFiles: number;
  uncertainFiles: number;
  inProgress: number;
  ownsScratch(cwd: string, threadId: string): boolean;
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid relay state path.');
  return stat;
}

function hasWal(file: string): boolean {
  const wal = regular(file + '-wal');
  if (!!wal !== !!regular(file + '-shm') || regular(file + '-journal')) throw new Error('Relay state is not ready.');
  return !!wal;
}

export function readDoctorState(home: string): DoctorState | undefined {
  const file = join(home, 'state.sqlite');
  const before = regular(file);
  if (!before) return;
  // A normal reader creates WAL sidecars on a closed database. An immutable reader ignores a live WAL.
  const live = hasWal(file);
  const db = new DatabaseSync(pathToFileURL(file).href + (live ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    const count = (sql: string): number => Number(db.prepare(sql).get()!.n);
    const pending = count("SELECT count(*) AS n FROM outbox WHERE status IN ('pending','blocked','deferred','held')") +
      (tables.has('pending_finals') ? count('SELECT count(*) AS n FROM pending_finals') : 0);
    const uncertain = count("SELECT count(*) AS n FROM incoming WHERE status='uncertain'") +
      count("SELECT count(*) AS n FROM outbox WHERE status='uncertain'") +
      (tables.has('widget_cards') ? count('SELECT count(*) AS n FROM widget_cards WHERE everUncertain=1') : 0);
    const pendingFiles = tables.has('file_jobs') ? count("SELECT count(*) AS n FROM file_jobs WHERE status IN ('preparing','pending')") : 0;
    const uncertainFiles = tables.has('file_jobs') ? count("SELECT count(*) AS n FROM file_jobs WHERE status='uncertain'") : 0;
    // Until the worker restarts these can describe either a live operation or an interrupted one.
    const inProgress = count("SELECT count(*) AS n FROM incoming WHERE status='dispatching'") +
      count("SELECT count(*) AS n FROM outbox WHERE status='sending'") +
      (tables.has('file_jobs') ? count("SELECT count(*) AS n FROM file_jobs WHERE status='sending'") : 0) +
      (tables.has('widget_cards') ? count("SELECT count(*) AS n FROM widget_cards WHERE delivery='sending'") : 0);
    const scratch = tables.has('new_sessions') ? db.prepare(`SELECT json_extract(payload,'$.cwd') AS cwd,
      json_extract(payload,'$.threadId') AS threadId FROM new_sessions
      WHERE status IN ('persisted','topic','ready') AND json_extract(payload,'$.kind')='scratch'`).all() : [];
    const after = regular(file);
    if (!after || after.ino !== before.ino || hasWal(file) !== live || (!live && after.mtimeMs !== before.mtimeMs)) {
      throw new Error('Relay state changed during inspection.');
    }
    return { pending, uncertain, pendingFiles, uncertainFiles, inProgress,
      ownsScratch: (cwd, threadId) => scratch.some(row => row.cwd === cwd && row.threadId === threadId) };
  } finally { db.close(); }
}
