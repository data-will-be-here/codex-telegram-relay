import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { State } from '../src/state.js';
import { Outbox, TelegramError } from '../src/telegram.js';
import { FakeTelegram, fixture, message, messageBody, temporary } from './helpers.js';

test('a chat 429 yields to polling and serves urgent work before resuming the rejected text after restart', async t => {
  const temp = temporary();
  const home = join(temp.dir, 'private'), project = join(temp.dir, 'project');
  mkdirSync(project);
  const config = { ownerId: 42, roots: [project] };
  const telegram = new FakeTelegram();
  const call = telegram.call.bind(telegram);
  let now = Date.now(), attempts = 0;
  t.mock.method(Date, 'now', () => now);
  telegram.call = async (method, params) => {
    if (method === 'sendMessage' && ++attempts === 1) throw new TelegramError('Flood control', 429, 1);
    return call(method, params);
  };
  let state = new State(home);
  try {
    state.installTopic('a', 101, project, 'A'); state.installTopic('b', 102, project, 'B');
    state.enqueue('commentary/1', 101, 'Message');
    assert.equal(await new Outbox(state, telegram, config, 0).flushOne(), true);
    assert.equal(attempts, 1, 'a single flush must return without sleeping and retrying');
    state.enqueue('attention/urgent', 102, 'Priority');
    state.close(); state = new State(home);
    const sender = new Outbox(state, telegram, config, 0);
    now += 999;
    assert.equal(await sender.flushOne(), false);
    assert.equal(attempts, 1);
    now++;
    assert.ok(await sender.flushOne());
    assert.ok(await sender.flushOne());
    assert.deepEqual(telegram.sent().map(messageBody), ['Priority', 'Message']);
    assert.equal(state.uncertainCount(), 0);
  } finally { state.close(); temp.close(); }
});

test('a long flood wait keeps the accepted text prefix and permits incoming instructions while paused', async t => {
  const f = await fixture();
  let state = f.state;
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const body = 'prefix\n' + 'Long ordinary line.\n'.repeat(500) + 'end';
    const call = f.telegram.call.bind(f.telegram);
    let attempts = 0;
    f.telegram.call = async (method, params) => {
      if (method === 'sendMessage' && ++attempts === 2) throw new TelegramError('Slow down', 429, 120);
      return call(method, params);
    };
    state.enqueue('commentary/long', 101, body);
    await f.drain();
    assert.equal(f.telegram.sent().length, 1);
    await f.bridge.update(message(34, 102, 'Keep working'));
    assert.equal(f.codex.writes.length, 1);
    f.bridge.close();
    state.close(); state = new State(state.home);
    const sender = new Outbox(state, f.telegram, f.bridge.config, 0);
    now += 119_999;
    assert.equal(await sender.flushOne(), false);
    now++;
    while (await sender.flushOne()) { /* drain */ }
    assert.equal(f.telegram.sent().map(messageBody).join('').replace(/\s/gu, ''), body.replace(/\s/gu, ''));
    assert.equal(state.uncertainCount(), 0);
  } finally { if (state !== f.state) state.close(); f.close(); }
});

test('extended flood waits do not retry an uncertain part or restore a revoked route', async t => {
  const f = await fixture();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const call = f.telegram.call.bind(f.telegram);
    let attempts = 0;
    f.telegram.call = async (method, params) => {
      if (method === 'sendMessage') {
        if (++attempts === 1) throw new TelegramError('Flood', 429, 135);
        if (attempts === 2) throw new TelegramError('Connection lost', 0);
      }
      return call(method, params);
    };
    f.state.enqueue('commentary/a', 101, 'A'); await f.drain();
    f.state.enqueue('commentary/b', 102, 'B');
    f.bridge.config.roots = [f.projectB]; await f.drain();
    f.bridge.config.roots = [f.projectA, f.projectB];
    now += 135_000;
    await assert.rejects(f.drain(), /Connection lost/u);
    await f.drain();
    assert.equal(attempts, 2);
    assert.equal(f.state.uncertainCount(), 1);
    assert.deepEqual(f.telegram.sent(), []);
  } finally { f.close(); }
});

test('repair after a confirmed text prefix resumes the remaining parts exactly once', async () => {
  const f = await fixture();
  try {
    const body = 'Start\n' + 'Simple line.\n'.repeat(650) + 'End';
    const call = f.telegram.call.bind(f.telegram);
    let attempts = 0;
    f.telegram.call = async (method, params) => {
      if (method === 'sendMessage' && ++attempts === 2) throw new TelegramError('TOPIC_DELETED', 400);
      return call(method, params);
    };
    f.state.enqueue('commentary/repair', 101, body);
    await f.drain();
    assert.equal(f.telegram.sent().length, 1);
    f.state.installTopic('thread-a', 103, f.projectA, 'Repaired A');
    await f.drain();
    const sent = f.telegram.sent();
    assert.ok(sent.slice(1).every(part => part.message_thread_id === 103));
    assert.equal(sent.map(messageBody).join('').replace(/\s/gu, '') === body.replace(/\s/gu, ''), true);
  } finally { f.close(); }
});

test('a failed local deadline write preserves the pause and persists the original deadline on recovery', async t => {
  const f = await fixture();
  const db = new DatabaseSync(join(f.state.home, 'state.sqlite'));
  let state = f.state;
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const call = f.telegram.call.bind(f.telegram);
    let attempts = 0;
    f.telegram.call = async (method, params) => {
      if (method === 'sendMessage' && ++attempts === 1) throw new TelegramError('Flood', 429, 120);
      return call(method, params);
    };
    db.exec("CREATE TRIGGER blocked BEFORE INSERT ON settings WHEN NEW.key LIKE 'deliveryRetry/%' BEGIN SELECT RAISE(FAIL,'temporary storage failure'); END");
    state.enqueue('commentary/first', 101, 'First');
    await f.drain();
    state.enqueue('attention/second', 102, 'Second');
    await f.drain();
    assert.equal(attempts, 1);
    assert.equal(state.uncertainCount(), 0);
    db.exec('DROP TRIGGER blocked');
    now += 5000; await f.drain();
    f.bridge.close();
    state.close(); state = new State(state.home);
    const sender = new Outbox(state, f.telegram, f.bridge.config, 0);
    now += 114_999;
    assert.equal(await sender.flushOne(), false);
    now++; while (await sender.flushOne()) { /* drain */ }
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Second', 'First']);
  } finally { db.close(); if (state !== f.state) state.close(); f.close(); }
});
