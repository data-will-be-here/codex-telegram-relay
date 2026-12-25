import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDoctorState } from '../src/doctor-state.js';
import { temporary } from './helpers.js';

const schema = `PRAGMA journal_mode=WAL;
  CREATE TABLE incoming(status TEXT);
  CREATE TABLE outbox(status TEXT);
  INSERT INTO incoming VALUES ('uncertain'), ('sent');
  INSERT INTO outbox VALUES ('pending'), ('blocked'), ('deferred'), ('held'), ('uncertain'), ('cancelled'), ('sending');`;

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

test('doctor reads committed WAL data, counts queues separately and matches only owned scratch sessions', t => {
  const f = temporary(); t.after(f.close);
  const file = join(f.dir, 'state.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`${schema}
      PRAGMA wal_checkpoint(TRUNCATE);
      CREATE TABLE pending_finals(turnId TEXT);
      INSERT INTO pending_finals VALUES ('one'), ('two');
      CREATE TABLE widget_cards(everUncertain INTEGER, delivery TEXT);
      INSERT INTO widget_cards VALUES (1,'uncertain'), (0,'sending');
      CREATE TABLE file_jobs(status TEXT);
      INSERT INTO file_jobs VALUES ('preparing'), ('pending'), ('sending'), ('sent'), ('uncertain'), ('rejected');
      CREATE TABLE new_sessions(status TEXT, payload TEXT);
      INSERT INTO new_sessions VALUES
        ('ready', '{"kind":"scratch","cwd":"tmp","threadId":"one"}'),
        ('failed', '{"kind":"scratch","cwd":"tmp","threadId":"two"}'),
        ('ready', '{"kind":"project","cwd":"tmp","threadId":"three"}');
      BEGIN IMMEDIATE;
      INSERT INTO outbox VALUES ('pending');`);
    const main = readFileSync(file), wal = readFileSync(file + '-wal');
    const names = readdirSync(f.dir);
    const state = readDoctorState(f.dir);
    assert.ok(state);
    assert.equal(state.pending, 6);
    assert.equal(state.uncertain, 3);
    assert.equal(state.pendingFiles, 2);
    assert.equal(state.uncertainFiles, 1);
    assert.equal(state.inProgress, 3);
    assert.equal(state.ownsScratch('tmp', 'one'), true);
    assert.equal(state.ownsScratch('other', 'one'), false);
    assert.equal(state.ownsScratch('tmp', 'two'), false);
    assert.equal(state.ownsScratch('tmp', 'three'), false);
    assert.deepEqual(readdirSync(f.dir), names);
    assert.deepEqual(readFileSync(file), main);
    assert.deepEqual(readFileSync(file + '-wal'), wal);
    db.exec('ROLLBACK');
  } finally { db.close(); }
});
