import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { DeliveryQueueFullError, State } from '../src/state.js';
import { Outbox } from '../src/telegram.js';
import { type RpcRequest } from '../src/types.js';
import { fixture, message, messageBody } from './helpers.js';

const request: RpcRequest = { id: 'approval-b', method: 'item/commandExecution/requestApproval', params: {
  threadId: 'thread-b', turnId: 'turn-b', itemId: 'command-b', command: 'echo review-in-b', availableDecisions: ['accept', 'cancel'],
} };

function fillProject(state: State): void {
  for (let i = 0; i < 1000; i++) state.enqueue(`reply/thread-a/${i}`, 101, 'Offline A');
}

function fillOfflineProject(f: Awaited<ReturnType<typeof fixture>>, state: State): void {
  fillProject(state);
  renameSync(f.projectA, join(f.dir, 'away'));
}

for (const restart of [false, true]) test(`a full offline project permits one ${restart ? 'held' : 'new'} live approval in another project`, async () => {
  const f = await fixture();
  let state = f.state, bridge = f.bridge;
  let drain = f.drain;
  try {
    f.codex.pending.add(request.id);
    if (restart) {
      await bridge.request(request);
      const key = state.next()!.key;
      bridge.close(); state.close(); state = new State(state.home);
      const sender = new Outbox(state, f.telegram, f.bridge.config, 0);
      drain = async () => { while (await sender.flushOne()) { /* drain */ } };
      bridge = new Bridge(f.bridge.config, state, f.codex, f.telegram);
      await bridge.discover();
      assert.equal(state.approvalReceipt(key)?.status, 'held');
      await drain();
      assert.equal(f.telegram.sent().length, 0, 'old controls cannot be sent before live replay');
    }
    fillOfflineProject(f, state);
    await bridge.request(request);
    await drain();
    await bridge.request(request); await bridge.flushApproval(); await drain();
    const sent = f.telegram.sent();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.message_thread_id, 102);
    assert.match(messageBody(sent[0]!), /review-in-b/u);
    assert.ok(sent[0]!.reply_markup);
    assert.equal(f.codex.writes.length, 0);
    assert.equal(f.codex.hasRequest(request.id), true);
  } finally { bridge.close(); if (state !== f.state) state.close(); f.close(); }
});

test('revoking access cancels an admitted approval even if the full neighbouring project stays offline', async () => {
  const f = await fixture();
  try {
    fillOfflineProject(f, f.state);
    f.codex.pending.add(request.id);
    await f.bridge.request(request);
    const key = f.state.next()!.key;
    assert.match(key, /^prompt\/approval\//u);
    f.bridge.config.roots = [f.projectA];
    await f.drain();
    assert.equal(f.state.approvalReceipt(key)?.status, 'cancelled');
    f.bridge.config.roots = [f.projectA, f.projectB];
    await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

test('a live approval waits for space without blocking output or claiming an unqueued card was sent', async () => {
  const f = await fixture(); const original = Date.now; let now = original(); Date.now = () => now;
  try {
    const sender = new Outbox(f.state, f.telegram, f.bridge.config, 0);
    fillProject(f.state);
    f.codex.pending.add(request.id);
    await f.bridge.request(request);
    assert.equal(await f.bridge.flushApproval(), false, 'a full queue must let the sender drain');
    await f.bridge.update(message(1, 102, '/approvals'));
    await sender.flushOne(); await sender.flushOne(); // Free capacity and deliver the diagnostic.
    const notice = f.telegram.sent().find(p => p.message_thread_id === 102);
    assert.ok(notice);
    assert.match(messageBody(notice), /queue.*full|waiting for space/iu);
    assert.equal(notice.reply_markup, undefined);
    now += 10_000;
    await Promise.all([f.bridge.flushApproval(), f.bridge.flushApproval()]);
    await sender.flushOne();
    await f.bridge.request(request); await f.bridge.flushApproval(); await sender.flushOne();
    const cards = f.telegram.sent().filter(p => messageBody(p).includes('review-in-b'));
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.message_thread_id, 102);
    assert.ok(cards[0]!.reply_markup);
    assert.equal(f.codex.writes.length, 0);
  } finally { Date.now = original; f.close(); }
});

test('an approval waiting for its first admission cannot follow a new topic or an already resolved request', async () => {
  const f = await fixture();
  try {
    fillProject(f.state);
    f.codex.pending.add(request.id);
    await f.bridge.request(request);
    f.codex.pending.delete(request.id);
    await f.bridge.notification('serverRequest/resolved', { threadId: 'thread-b', requestId: request.id });
    f.codex.pending.add('moved');
    await f.bridge.request({ ...request, id: 'moved' });
    f.state.installTopic('thread-b', 103, f.projectB, 'New destination');
    f.bridge.config.roots = [f.projectB]; await f.drain();
    await f.bridge.flushApproval(); await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

test('a failed live check leaves output free and /approvals can admit the waiting request once', async () => {
  const f = await fixture();
  try {
    f.codex.pending.add(request.id);
    const enqueue = f.state.enqueue.bind(f.state);
    f.state.enqueue = () => { throw new DeliveryQueueFullError(); };
    await f.bridge.request(request); f.state.enqueue = enqueue;
    const read = f.codex.read.bind(f.codex);
    f.codex.read = async () => { throw new RpcError('temporary read failure', true); };
    assert.equal(await f.bridge.flushApproval(), false);
    f.codex.read = read;
    await f.bridge.update(message(1, 102, '/approvals')); await f.drain();
    await f.bridge.flushApproval(); await f.drain();
    assert.equal(f.telegram.sent().length, 1);
    assert.match(messageBody(f.telegram.sent()[0]!), /review-in-b/u);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

for (const timing of ['before', 'during']) test(`a waiting approval survives its own project going offline ${timing} the live check`, async () => {
  const f = await fixture();
  try {
    f.codex.pending.add(request.id);
    const enqueue = f.state.enqueue.bind(f.state);
    f.state.enqueue = () => { throw new DeliveryQueueFullError(); };
    await f.bridge.request(request); f.state.enqueue = enqueue;
    const away = join(f.dir, 'away');
    const read = f.codex.read.bind(f.codex);
    if (timing === 'before') renameSync(f.projectB, away);
    else f.codex.read = async id => {
      const thread = await read(id);
      renameSync(f.projectB, away);
      return thread;
    };
    assert.equal(await f.bridge.flushApproval(), false);
    await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    f.codex.read = read;
    renameSync(away, f.projectB);
    await f.bridge.update(message(1, 102, '/approvals')); await f.drain();
    await f.bridge.flushApproval(); await f.drain();
    const sent = f.telegram.sent();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.message_thread_id, 102);
    assert.match(messageBody(sent[0]!), /review-in-b/u);
    assert.ok(sent[0]!.reply_markup);
    assert.equal(f.codex.hasRequest(request.id), true);
    assert.deepEqual(f.codex.writes, []);
  } finally { f.close(); }
});

test('a destination change during the native approval check invalidates the waiting admission', async () => {
  const f = await fixture();
  try {
    f.codex.pending.add(request.id);
    const enqueue = f.state.enqueue.bind(f.state);
    f.state.enqueue = () => { throw new DeliveryQueueFullError(); };
    await f.bridge.request(request); f.state.enqueue = enqueue;
    const read = f.codex.read.bind(f.codex);
    f.codex.read = async id => {
      const thread = await read(id);
      f.state.installTopic('thread-b', 103, f.projectB, 'Repaired topic');
      return thread;
    };
    await f.bridge.flushApproval(); await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

test('an unrelated enqueue error does not authorize an automatic approval retry', async () => {
  const f = await fixture();
  try {
    f.codex.pending.add(request.id);
    const enqueue = f.state.enqueue.bind(f.state);
    f.state.enqueue = () => { throw new Error('ordinary storage failure'); };
    await assert.rejects(f.bridge.request(request), /ordinary storage failure/u);
    f.state.enqueue = enqueue;
    await f.bridge.flushApproval(); await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});
