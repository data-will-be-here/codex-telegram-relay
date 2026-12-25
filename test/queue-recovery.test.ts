import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DeliveryQueueFullError, State } from '../src/state.js';
import { Outbox } from '../src/telegram.js';
import { FakeTelegram, fixture, messageBody, temporary } from './helpers.js';

test('one stalled delivery can lend only one slot to a reachable route, including while its neighbour is sending', async () => {
  const f = await fixture();
  try {
    f.state.enqueue('reply/a', 101, 'A');
    for (let i = 0; i < 999; i++) f.state.enqueue(`reply/b/${i}`, 102, 'B');
    renameSync(f.projectA, join(f.dir, 'away'));
    assert.throws(() => f.state.enqueue('reply/a2', 101, 'A2'), DeliveryQueueFullError);
    f.state.enqueue('reply/b/999', 102, 'B');
    f.state.enqueue('reply/b/999', 102, 'B');
    assert.throws(() => f.state.enqueue('reply/b/1000', 102, 'B'), /full/iu);
    const active = f.state.next([{ topicId: 101, projectCwd: f.projectA, sourceThreadId: 'thread-a', ownerNotice: false }])!;
    f.state.sending(active.id);
    assert.throws(() => f.state.enqueue('reply/b/1000', 102, 'B'), /full/iu);
    f.state.uncertain(active.id);
    f.state.enqueue('reply/b/1000', 102, 'B');
    assert.equal(f.state.uncertainCount(), 1);
    f.state.enqueue('reply/b/0', 102, 'Never repeat');
    renameSync(join(f.dir, 'away'), f.projectA);
    assert.equal(f.state.next()!.key, 'reply/a');
  } finally { f.close(); }
});

test('promoted finals can lend slots while offline and stay durable when the reserve fills', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 1000; i++) f.state.enqueue(`final/thread-a/${i}`, 101, 'A');
    assert.equal(f.state.next()!.key, 'final/thread-a/0');
    renameSync(f.projectA, join(f.dir, 'away'));
    for (let i = 0; i < 50; i++) f.state.enqueue(`reply/b/${i}`, 102, `B${i}`);
    assert.throws(() => f.state.enqueue('reply/b/50', 102, 'B50'), DeliveryQueueFullError);
    await f.drain();
    assert.deepEqual(f.telegram.sent().map(messageBody), Array.from({ length: 50 }, (_, i) => `B${i}`));
    assert.equal(f.state.pendingFinalCount(), 1000);
    renameSync(join(f.dir, 'away'), f.projectA);
    assert.equal(f.state.next()!.key, 'final/thread-a/0');
  } finally { f.close(); }
});

test('a topic awaiting repair lends slots without hiding reachable finals and notices', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 1000; i++) f.state.enqueue(`reply/a/${i}`, 101, 'A');
    f.state.missingTopic(f.state.binding('thread-a')!);
    f.state.enqueue('reply/b', 102, 'B');
    f.state.enqueue('final/thread-b/new', 102, 'Final');
    f.state.enqueueOwnerNotice('attention/status/check', 102, 'Status');
    await f.drain();
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Status', 'B', 'Final']);
    assert.ok(f.state.sessionDeliveryBusy('thread-a'));
    assert.equal(f.state.pendingFinalCount(), 0);
    f.state.installTopic('thread-a', 101, f.projectA, 'Repaired A');
    assert.equal(f.state.next()?.key, 'reply/a/0');
  } finally { f.close(); }
});

test('a confirmed widget prefix survives restart without taking a slot from an already full queue', () => {
  const temp = temporary();
  const home = join(temp.dir, 'private'), a = join(temp.dir, 'a'), b = join(temp.dir, 'b');
  mkdirSync(a); mkdirSync(b);
  let state = new State(home);
  try {
    state.installTopic('thread-a', 101, a, 'A');
    const binding = state.installTopic('thread-b', 102, b, 'B');
    for (let i = 0; i < 1000; i++) state.enqueue(`reply/a/${i}`, 101, 'A');
    renameSync(a, join(temp.dir, 'away'));
    const paused = [{ topicId: 101, projectCwd: a, sourceThreadId: 'thread-a', ownerNotice: false }];
    const parts = [1, 2].map(n => ({ method: 'sendWidget' as const, params: { html: String(n) } }));
    state.enqueueWidgetAnswer('final/thread-b/new', binding, 'Result', 'a'.repeat(32), parts);
    const delivery = state.next(paused)!;
    state.sending(delivery.id);
    state.acceptRichPart(delivery.id, 0, 1234);
    state.close(); state = new State(home);
    new Outbox(state, new FakeTelegram(), { ownerId: 42, roots: [a, b] }, 0);
    for (let i = 0; i < 50; i++) state.enqueue(`reply/b/${i}`, 102, 'B');
    assert.throws(() => state.enqueue('reply/b/50', 102, 'B'), DeliveryQueueFullError);
    const resumed = state.next(paused)!;
    assert.equal(resumed.id, delivery.id);
    assert.equal(resumed.nextPart, 1);
    assert.equal(resumed.messageId, 1234);
  } finally { state.close(); temp.close(); }
});

for (const outcome of ['restored', 'revoked'] as const) test(`ordinary deliveries survive restart when a full offline project is ${outcome}`, async () => {
  const temp = temporary();
  const home = join(temp.dir, 'private');
  const a = join(temp.dir, 'a'), b = join(temp.dir, 'b'), away = join(temp.dir, 'away');
  mkdirSync(a); mkdirSync(b);
  const config = { ownerId: 42, roots: [a, b] };
  const telegram = new FakeTelegram();
  let state = new State(home);
  let outbox = new Outbox(state, telegram, config, 0);
  const restart = () => {
    state.close();
    state = new State(home);
    outbox = new Outbox(state, telegram, config, 0);
  };
  const drain = async () => { while (await outbox.flushOne()) { /* Drain reachable deliveries. */ } };
  const sent = () => telegram.sent().map(message => [message.message_thread_id, messageBody(message)]);
  const backlog = Array.from({ length: 1000 }, (_, i) => `A${i}`);
  const reserve = Array.from({ length: 50 }, (_, i) => `B${i}`);
  try {
    state.installTopic('thread-a', 101, a, 'A');
    state.installTopic('thread-b', 102, b, 'B');
    for (const text of backlog) state.enqueue(`reply/${text}`, 101, text);
    assert.throws(() => state.enqueue('reply/B0', 102, 'B0'), /full/iu);
    renameSync(a, away);
    restart();
    for (const text of reserve) state.enqueue(`reply/${text}`, 102, text);
    assert.throws(() => state.enqueue('reply/B50', 102, 'B50'), /full/iu);
    restart();
    assert.throws(() => state.enqueue('reply/B50', 102, 'B50'), /full/iu);
    assert.ok(await outbox.flushOne());
    assert.deepEqual(sent(), [[102, 'B0']]);

    if (outcome === 'revoked') {
      config.roots = [b];
      await drain();
      config.roots = [a, b];
    }
    renameSync(away, a);
    restart();
    if (outcome === 'restored') {
      assert.throws(() => state.enqueue('reply/B50', 102, 'B50'), /full/iu);
      for (let i = 0; i < 49; i++) assert.ok(await outbox.flushOne());
      assert.throws(() => state.enqueue('reply/B50', 102, 'B50'), /full/iu);
      assert.ok(await outbox.flushOne());
    }
    state.enqueue('reply/B50', 102, 'B50');
    state.enqueue('reply/B0', 102, 'B0');
    state.enqueue('reply/A0', 101, 'A0');
    await drain();
    assert.deepEqual(sent(), [
      [102, 'B0'],
      ...(outcome === 'restored' ? backlog.map(text => [101, text]) : []),
      ...reserve.slice(1).map(text => [102, text]),
      [102, 'B50'],
    ]);
    assert.equal(state.uncertainCount(), 0);
    assert.deepEqual(state.deliveryContexts(), []);
  } finally { state.close(); temp.close(); }
});
