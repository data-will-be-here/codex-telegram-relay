import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDoctorState } from '../src/doctor-state.js';
import { State } from '../src/state.js';
import { temporary } from './helpers.js';

const schema = `PRAGMA journal_mode=WAL;
  CREATE TABLE incoming(status TEXT);
  CREATE TABLE outbox(status TEXT);
  INSERT INTO incoming VALUES ('uncertain'), ('sent');
  INSERT INTO outbox VALUES ('pending'), ('blocked'), ('deferred'), ('held'), ('uncertain'), ('cancelled'), ('sending');`;

test('doctor reads a fresh relay schema without inventing pending ages or archive bytes', t => {
  const f = temporary(); t.after(f.close);
  const home = join(f.dir, 'private');
  new State(home).close();
  const state = readDoctorState(home);
  assert.ok(state);
  assert.deepEqual(state.storage.outbox, { rows: 0, pending: 0, oldestPendingAt: null });
  assert.deepEqual(state.storage.cachedReplies, { count: 0, textBytes: 0 });
  assert.equal(state.storage.sessionRecords, 0);
  assert.equal(state.storage.closedMenus, 0);
  assert.deepEqual(state.incoming, { notSent: 0, rejected: 0, uncertain: 0 });
});

test('doctor reads a closed legacy database without creating locks, journals or tables', t => {
  const f = temporary(); t.after(f.close);
  const home = join(f.dir, 'state #100%');
  assert.equal(readDoctorState(home), undefined);
  assert.deepEqual(readdirSync(f.dir), []);
  mkdirSync(home);
  const file = join(home, 'state.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec(schema); } finally { db.close(); }
  const before = readFileSync(file);
  const state = readDoctorState(home);
  assert.ok(state);
  assert.equal(state.pending, 4);
  assert.equal(state.uncertain, 2);
  assert.equal(state.pendingFiles, 0);
  assert.equal(state.uncertainFiles, 0);
  assert.partialDeepStrictEqual(state, { storage: { databaseBytes: before.length, walBytes: 0,
    outbox: { rows: 7, pending: 4, oldestPendingAt: null }, files: null, cachedReplies: null } });
  assert.equal(state.ownsScratch('scratch', 'test'), false);
  assert.deepEqual(readdirSync(home), ['state.sqlite']);
  assert.deepEqual(readFileSync(file), before);
});

for (const suffix of ['-wal', '-shm', '-journal']) test(`doctor refuses an isolated ${suffix} without repairing it`, t => {
  const f = temporary(); t.after(f.close);
  const file = join(f.dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  try { db.exec(schema); } finally { db.close(); }
  writeFileSync(file + suffix, 'partial');
  const names = readdirSync(f.dir);
  assert.throws(() => readDoctorState(f.dir));
  assert.deepEqual(readdirSync(f.dir), names);
  assert.equal(readFileSync(file + suffix, 'utf8'), 'partial');
});

test('doctor leaves a corrupt database intact and reports failure instead of empty counters', t => {
  const f = temporary(); t.after(f.close);
  const file = join(f.dir, 'state.sqlite');
  writeFileSync(file, 'invalid database');
  assert.throws(() => readDoctorState(f.dir));
  assert.deepEqual(readdirSync(f.dir), ['state.sqlite']);
  assert.equal(readFileSync(file, 'utf8'), 'invalid database');
});

test('doctor reports unknown ages for invalid timestamps without discarding queue counts', t => {
  const f = temporary(); t.after(f.close);
  const db = new DatabaseSync(join(f.dir, 'state.sqlite'));
  try {
    db.exec(`${schema}
      ALTER TABLE outbox ADD COLUMN at INTEGER;
      UPDATE outbox SET at=1000;
      UPDATE outbox SET at='PRIVATE_TIMESTAMP' WHERE status='blocked';
      CREATE TABLE file_jobs(status TEXT, at INTEGER);
      INSERT INTO file_jobs VALUES ('pending',9223372036854775807);`);
  } finally { db.close(); }
  assert.partialDeepStrictEqual(readDoctorState(f.dir), { storage: {
    outbox: { rows: 7, pending: 4, oldestPendingAt: null },
    files: { rows: 1, pending: 1, oldestPendingAt: null },
  } });
});

test('doctor reads committed WAL data, counts queues separately and matches only owned scratch sessions', t => {
  const f = temporary(); t.after(f.close);
  const file = join(f.dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`${schema}
      PRAGMA wal_checkpoint(TRUNCATE);
      ALTER TABLE outbox ADD COLUMN at INTEGER;
      UPDATE outbox SET at=CASE status WHEN 'blocked' THEN 5000 WHEN 'pending' THEN 6000
        WHEN 'held' THEN 7000 WHEN 'deferred' THEN 8000 ELSE 1 END;
      CREATE TABLE pending_finals(turnId TEXT);
      INSERT INTO pending_finals VALUES ('one'), ('two');
      CREATE TABLE widget_cards(everUncertain INTEGER, delivery TEXT);
      INSERT INTO widget_cards VALUES (1,'uncertain'), (0,'sending');
      CREATE TABLE widget_answers(text TEXT);
      INSERT INTO widget_answers VALUES ('é'), ('🗂');
      CREATE TABLE file_jobs(status TEXT);
      INSERT INTO file_jobs VALUES ('preparing'), ('pending'), ('sending'), ('sent'), ('uncertain'), ('rejected');
      CREATE TABLE new_sessions(status TEXT, payload TEXT);
      INSERT INTO new_sessions VALUES
        ('ready', '{"kind":"scratch","cwd":"tmp","threadId":"one"}'),
        ('failed', '{"kind":"scratch","cwd":"tmp","threadId":"two"}'),
        ('ready', '{"kind":"project","cwd":"tmp","threadId":"three"}');
      BEGIN IMMEDIATE;
      INSERT INTO outbox VALUES ('pending', 2);
      INSERT INTO widget_answers VALUES ('uncommitted');`);
    const main = readFileSync(file), wal = readFileSync(file + '-wal');
    const names = readdirSync(f.dir);
    const state = readDoctorState(f.dir);
    assert.ok(state);
    assert.equal(state.pending, 6);
    assert.equal(state.uncertain, 3);
    assert.equal(state.pendingFiles, 2);
    assert.equal(state.uncertainFiles, 1);
    assert.equal(state.inProgress, 3);
    assert.ok(wal.length > 0);
    assert.partialDeepStrictEqual(state, { storage: { databaseBytes: main.length, walBytes: wal.length,
      outbox: { rows: 7, pending: 4, oldestPendingAt: 5000 },
      cachedReplies: { count: 2, textBytes: 6 } } });
    assert.equal(state.ownsScratch('tmp', 'one'), true);
    assert.equal(state.ownsScratch('other', 'one'), false);
    assert.equal(state.ownsScratch('tmp', 'two'), false);
    assert.equal(state.ownsScratch('tmp', 'three'), false);
    const redacted = readDoctorState(f.dir, { redact: true });
    assert.ok(redacted);
    assert.deepEqual(redacted.storage, state.storage);
    assert.equal(redacted.ownsScratch('tmp', 'one'), false);
    assert.deepEqual(readdirSync(f.dir), names);
    assert.deepEqual(readFileSync(file), main);
    assert.deepEqual(readFileSync(file + '-wal'), wal);
    db.exec('ROLLBACK');
  } finally { db.close(); }
});
