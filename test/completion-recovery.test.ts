import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge } from '../src/bridge.js';
import { RpcError } from '../src/codex.js';
import { State } from '../src/state.js';
import { Outbox } from '../src/telegram.js';
import { fixture } from './helpers.js';

const threadId = 'thread-a';
const turn = (id: string) => ({ id, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'answer-' + id }] });
const complete = (bridge: Bridge, id: string) => bridge.notification('turn/completed', { threadId, turn: turn(id) });

async function missFirst(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  await complete(f.bridge, 't0');
  const read = f.codex.read.bind(f.codex);
  f.codex.read = async () => { throw new RpcError('read timed out', true); };
  try { await assert.rejects(complete(f.bridge, 't1'), /timed out/u); }
  finally { f.codex.read = read; }
}

for (const restart of [false, true]) test(`a later final cannot hide an earlier failed read across ${restart ? 'restart' : 'ordinary discovery'}`, async () => {
  const f = await fixture();
  let state = f.state;
  try {
    await missFirst(f);
    await complete(f.bridge, 't2');
    f.codex.histories.set(threadId, ['t2', 't1', 't0', 'old'].map(turn));
    let bridge = f.bridge;
    if (restart) {
      f.bridge.close(); state.close(); state = new State(state.home);
      bridge = new Bridge(f.bridge.config, state, f.codex, f.telegram);
    }
    await bridge.discover(); await bridge.discover();
    const outbox = new Outbox(state, f.telegram, bridge.config, 0);
    while (await outbox.flushOne()) { /* drain */ }
    const replies = f.telegram.sent().map(p => String(p.text)).join(' ');
    assert.deepEqual(replies.match(/answer-\w+/gu)?.sort(), ['answer-t0', 'answer-t1', 'answer-t2']);
    assert.equal(state.binding(threadId)?.lastTurn, 't2');
    assert.equal(f.codex.writes.length, 0);
    bridge.close();
  } finally { if (state !== f.state) state.close(); f.close(); }
});

test('a late repeat of an unresolved completion delivers it once without rewinding a newer cursor', async () => {
  const f = await fixture();
  try {
    await missFirst(f);
    await complete(f.bridge, 't2');
    await complete(f.bridge, 't1'); await f.drain();
    assert.equal(f.state.binding(threadId)?.lastTurn, 't2');
    assert.equal(f.telegram.sent().filter(p => String(p.text).includes('answer-t1')).length, 1);
    assert.equal(f.state.pendingFinalCount(), 0);
  } finally { f.close(); }
});

test('a short history can catch up but repeated absence produces one notice and releases the session', async () => {
  const f = await fixture();
  try {
    await missFirst(f);
    await complete(f.bridge, 't2');
    f.codex.histories.set(threadId, ['t2', 't0'].map(turn));
    await f.bridge.discover(); await f.drain();
    assert.equal(f.state.pendingFinalCount(), 1);
    const read = f.codex.turns.bind(f.codex);
    f.codex.turns = async () => { throw new RpcError('history timed out', true); };
    try { await assert.rejects(f.bridge.discover(), /history timed out/u); }
    finally { f.codex.turns = read; }
    await f.bridge.discover(); await f.drain();
    assert.equal(f.state.pendingFinalCount(), 1, 'neither the timeout nor reconnect preflight consumes a check');
    await f.bridge.discover(); await f.drain();
    assert.equal(f.state.pendingFinalCount(), 0, 'third successful check closes the gap');
    await f.bridge.discover();
    await f.drain();
    assert.equal(f.state.sessionDeliveryBusy(threadId), false);
    assert.equal(f.telegram.sent().filter(p => String(p.text).includes('Check this conversation in Codex')).length, 1);
  } finally { f.close(); }
});

test('temporary disconnection keeps the unresolved identity and recovers when the folder returns', async () => {
  const f = await fixture();
  try {
    await missFirst(f); await f.drain();
    const away = join(f.dir, 'away');
    renameSync(f.projectA, away);
    for (let i = 0; i < 4; i++) await f.bridge.discover();
    assert.equal(f.state.pendingFinalCount(), 1);
    renameSync(away, f.projectA);
    f.codex.histories.set(threadId, ['t1', 't0'].map(turn));
    await f.bridge.discover(); await f.drain();
    assert.equal(f.telegram.sent().filter(p => String(p.text).includes('answer-t1')).length, 1);
    assert.equal(f.state.pendingFinalCount(), 0);
  } finally { f.close(); }
});

for (const reason of ['ignore', 'scope']) test(`explicit ${reason} revocation retires pending results across reattachment`, async () => {
  const f = await fixture();
  try {
    await missFirst(f); await f.drain();
    const config = f.bridge.config;
    const roots = config.roots;
    if (reason === 'ignore') config.ignoredThreadIds = [threadId];
    else config.roots = [f.projectB];
    await f.bridge.discover();
    assert.equal(f.state.pendingFinalCount(), 0);
    config.ignoredThreadIds = []; config.roots = roots;
    f.codex.histories.set(threadId, ['t1', 't0'].map(turn));
    const bridge = new Bridge(config, f.state, f.codex, f.telegram);
    await bridge.discover(); await f.drain(); bridge.close();
    assert.equal(f.telegram.sent().some(p => String(p.text).includes('answer-t1')), false);
  } finally { f.close(); }
});

test('one notice replaces a known missing result beyond ten turns without importing unrelated history', async () => {
  const f = await fixture();
  try {
    await missFirst(f);
    await complete(f.bridge, 't11');
    f.codex.histories.set(threadId, Array.from({ length: 10 }, (_, n) => turn('t' + (11 - n))));
    await f.bridge.discover(); await f.bridge.discover(); await f.drain();
    await complete(f.bridge, 't1');
    assert.equal(f.state.binding(threadId)?.lastTurn, 't11');
    const bridge = new Bridge(f.bridge.config, f.state, f.codex, f.telegram);
    await bridge.discover(); await f.drain(); bridge.close();
    const messages = f.telegram.sent().map(p => String(p.text));
    assert.equal(messages.filter(text => text.includes('last 10 turns')).length, 1);
    assert.deepEqual(messages.join(' ').match(/answer-\w+/gu)?.sort(), ['answer-t0', 'answer-t11']);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

test('discovery cannot report an in-flight result as missing while its live read is still settling', async () => {
  const f = await fixture();
  try {
    f.codex.histories.set(threadId, Array.from({ length: 10 }, (_, n) => turn('past-' + n)));
    const read = f.codex.read.bind(f.codex);
    f.codex.read = async id => {
      f.codex.read = read;
      await f.bridge.discover();
      return read(id);
    };
    await complete(f.bridge, 'live');
    await f.drain();
    const replies = f.telegram.sent().map(p => String(p.text)).join(' ');
    assert.match(replies, /answer-live/u);
    assert.doesNotMatch(replies, /last 10 turns|answer-past/u);
  } finally { f.close(); }
});

test('a pending result does not follow a session into another allowed project or block the new route', async () => {
  const f = await fixture();
  try {
    await missFirst(f); await f.drain();
    f.codex.sessions[0]!.cwd = f.projectB;
    f.codex.histories.set(threadId, ['t1', 't0'].map(turn));
    await f.bridge.discover(); await f.drain();
    assert.equal(f.state.binding(threadId)?.cwd, f.projectB);
    assert.equal(f.state.sessionDeliveryBusy(threadId), false);
    assert.equal(f.state.pendingFinalCount(), 0);
    const bridge = new Bridge(f.bridge.config, f.state, f.codex, f.telegram);
    await bridge.discover(); await f.drain(); bridge.close();
    assert.equal(f.telegram.sent().some(p => String(p.text).includes('answer-t1')), false);
  } finally { f.close(); }
});

test('a failed final commit retains the pending identity and rolls back both the outbox and the cursor', async () => {
  const f = await fixture();
  const db = new DatabaseSync(join(f.state.home, 'state.sqlite'));
  try {
    await complete(f.bridge, 't0'); await f.drain();
    db.exec("CREATE TRIGGER stop_cursor BEFORE UPDATE OF lastTurn ON bindings WHEN NEW.lastTurn='t1' BEGIN SELECT RAISE(FAIL,'cursor unavailable'); END");
    await assert.rejects(complete(f.bridge, 't1'), /cursor unavailable/u);
    assert.equal(f.state.binding(threadId)?.lastTurn, 't0');
    assert.equal(f.state.deliveryExists('final/thread-a/t1'), false);
    assert.equal(f.state.pendingFinalCount(), 1);
    db.exec('DROP TRIGGER stop_cursor');
    f.codex.histories.set(threadId, ['t1', 't0'].map(turn));
    await f.bridge.discover(); await f.drain();
    assert.equal(f.state.binding(threadId)?.lastTurn, 't1');
    assert.equal(f.state.pendingFinalCount(), 0);
    assert.equal(f.telegram.sent().filter(p => String(p.text).includes('answer-t1')).length, 1);
  } finally { db.close(); f.close(); }
});
