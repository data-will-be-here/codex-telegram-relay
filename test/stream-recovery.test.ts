import assert from 'node:assert/strict';
import { test } from 'node:test';
import { array, object, string, type Json } from '../src/types.js';
import { click, fixture, message, messageBody } from './helpers.js';
import { Bridge } from '../src/bridge.js';
import { State } from '../src/state.js';
import { TelegramError } from '../src/telegram.js';

const disconnected = 'stream disconnected before completion: stream closed before response.completed';
const transport = 'stream disconnected before completion: Transport error: network error: error decoding response body';
const failed = (message = disconnected): Json => ({ id: 'broken', status: 'failed', error: { message }, items: [] });
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function report(f: Fixture, turn = failed()): Promise<void> {
  f.codex.histories.set('thread-a', [turn]);
  await f.bridge.notification('turn/completed', { threadId: 'thread-a', turn });
  await f.drain();
}

function action(card: Json): string {
  const buttons = array(object(card.reply_markup).inline_keyboard).flatMap(array).map(object);
  const button = buttons.find(item => item.text === 'Continue');
  assert.ok(button);
  return string(button.callback_data);
}

function interactive(f: Fixture): void {
  const read = f.codex.read.bind(f.codex);
  f.codex.read = async id => ({ ...await read(id), source: 'vscode', canAcceptDirectInput: true });
}

test('a stream failure explains the interruption and one deliberate click starts only the remaining work', async () => {
  const f = await fixture();
  try {
    interactive(f);
    f.codex.sessions[0]!.status = 'systemError';
    await report(f); await report(f);
    assert.equal(f.telegram.sent().length, 1);
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /Codex.*stream.*already.*Continue/su);
    const data = action(card);
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(click(1, data));
    await f.bridge.update(click(2, data));
    assert.equal(f.codex.writes.length, 1);
    const write = f.codex.writes[0]!;
    assert.equal(write.method, 'start');
    assert.equal(write.params.threadId, 'thread-a');
    assert.match(string(write.params.text), /verify.*remaining/isu);
    assert.doesNotMatch(string(write.params.text), /stream closed before response.completed/u);
  } finally { f.close(); }
});

test('a transport decoding failure preserves the partial response and offers a continuation', async () => {
  const f = await fixture();
  try {
    await report(f, { ...failed(transport), items: [{ type: 'agentMessage', phase: 'final_answer', text: 'Partial result' }] });
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /Partial result/u);
    assert.match(messageBody(card), /Codex.*stream/su);
    action(card);
  } finally { f.close(); }
});

test('ordinary errors, transient retries, explicit stops and quoted errors never offer continuation', async () => {
  const f = await fixture();
  try {
    await f.bridge.notification('error', { threadId: 'thread-a', turnId: 'broken', willRetry: true, error: failed().error });
    await f.drain();
    assert.equal(f.telegram.sent().length, 0);
    await report(f, { ...failed('Quota exceeded'), items: [{ type: 'agentMessage', text: disconnected }] });
    await report(f, { ...failed(), id: 'later', status: 'interrupted' });
    await report(f, { ...failed(), id: 'done', status: 'completed' });
    f.state.reserveTurnStop('thread-a', 'stop');
    await report(f, { ...failed(), id: 'stop' });
    assert.equal(f.telegram.sent().length, 4);
    assert.ok(f.telegram.sent().every(card => !card.reply_markup));
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});

test('a continuation checks owner, topic, message, native requests, fresh history, and direct-input permission', async () => {
  const f = await fixture();
  try {
    interactive(f);
    await report(f);
    const data = action(f.telegram.sent()[0]!);
    await f.bridge.update(click(1, data, 101, 9));
    await f.bridge.update(click(2, data, 102));
    const wrong = click(3, data);
    object(object(wrong.callback_query).message).message_id = 1002;
    await f.bridge.update(wrong);
    await f.bridge.update(click(4, data + 'x'));
    Object.assign(f.codex, { hasThreadRequest: () => true });
    await f.bridge.update(click(5, data));
    Object.assign(f.codex, { hasThreadRequest: () => false });
    f.codex.histories.set('thread-a', [{ ...failed(), id: 'different' }, failed()]);
    await f.bridge.update(click(6, data));
    f.codex.histories.set('thread-a', [failed('Usage limit')]);
    await f.bridge.update(click(7, data));
    f.codex.histories.set('thread-a', [failed(), { id: 'running', status: 'inProgress' }]);
    await f.bridge.update(click(8, data));
    f.codex.histories.set('thread-a', [failed()]);
    f.codex.sessions[0]!.status = 'active';
    await f.bridge.update(click(9, data));
    f.codex.sessions[0]!.status = 'idle';
    const read = f.codex.read.bind(f.codex);
    f.codex.read = async id => ({ ...await read(id), canAcceptDirectInput: false });
    await f.bridge.update(click(10, data));
    assert.equal(f.codex.writes.length, 0);
    f.codex.read = read;
    await Promise.all([f.bridge.update(click(11, data)), f.bridge.update(click(12, data))]);
    assert.deepEqual(f.codex.writes.map(w => w.method), ['start']);
  } finally { f.close(); }
});

test('a newer completed turn appearing during the final checks invalidates an old button even at idle', async () => {
  const f = await fixture();
  try {
    interactive(f);
    await report(f);
    const read = f.codex.read.bind(f.codex);
    f.codex.read = async id => {
      f.codex.histories.set('thread-a', [{ id: 'newer', status: 'completed' }, failed()]);
      return read(id);
    };
    await f.bridge.update(click(1, action(f.telegram.sent()[0]!)));
    assert.deepEqual(f.codex.writes, []);
  } finally { f.close(); }
});

test('a late duplicate from the failed turn cannot consume the new compact-mode reply', async () => {
  const f = await fixture();
  try {
    interactive(f);
    await report(f);
    f.codex.start = async () => {
      await f.bridge.notification('turn/completed', { threadId: 'thread-a', turn: failed() });
      return { turn: { id: 'continued' } };
    };
    await f.bridge.update(click(1, action(f.telegram.sent()[0]!)));
    await f.bridge.notification('item/completed', { threadId: 'thread-a', turnId: 'continued',
      item: { type: 'agentMessage', id: 'next', phase: 'commentary', text: 'Checking progress' } });
    await f.drain();
    assert.equal(messageBody(f.telegram.sent().at(-1)!), 'Checking progress');
  } finally { f.close(); }
});

test('when local journaling prevents a new instruction, the unused button is still live', async () => {
  const f = await fixture();
  try {
    interactive(f);
    await report(f);
    const data = action(f.telegram.sent()[0]!);
    const begin = f.state.beginInputWrite.bind(f.state);
    f.state.beginInputWrite = () => { throw new Error('Unavailable journal'); };
    await f.bridge.update(message(1));
    f.state.beginInputWrite = begin;
    assert.equal(f.state.inputStatus(1), 'not_sent');
    await f.bridge.update(click(2, data));
    assert.equal(f.codex.writes.length, 1);
  } finally { f.close(); }
});

test('a lost final receipt cannot authorize a continuation', async () => {
  const f = await fixture();
  try {
    interactive(f);
    const call = f.telegram.call.bind(f.telegram);
    f.telegram.call = async (method, params) => {
      const result = await call(method, params);
      if (method === 'sendMessage') throw new TelegramError('Lost receipt', 0);
      return result;
    };
    await assert.rejects(report(f), /Lost receipt/u);
    await f.bridge.update(click(1, action(f.telegram.sent()[0]!)));
    assert.deepEqual(f.codex.writes, []);
  } finally { f.close(); }
});

test('a confirmed button survives a restart but an uncertain start is never replayed, even after reopening SQLite', async () => {
  const f = await fixture();
  let state = f.state;
  let bridge = f.bridge;
  const restart = async () => {
    bridge.close(); state.close();
    state = new State(f.state.home);
    bridge = new Bridge(f.bridge.config, state, f.codex, f.telegram);
    await bridge.discover();
  };
  try {
    interactive(f);
    await report(f);
    const data = action(f.telegram.sent()[0]!);
    await restart();
    const start = f.codex.start.bind(f.codex);
    f.codex.start = async (id, text) => { await start(id, text); throw new Error('RPC disconnected'); };
    await assert.rejects(bridge.update(click(1, data)), /RPC disconnected/u);
    assert.equal(state.inputStatus(1), 'uncertain');
    await restart();
    await bridge.update(click(1, data));
    await bridge.update(click(2, data));
    assert.equal(f.codex.writes.length, 1);
  } finally { bridge.close(); state.close(); f.close(); }
});

test('an uncertain ordinary replacement instruction also disables the old continuation', async () => {
  const f = await fixture();
  try {
    interactive(f);
    await report(f);
    const start = f.codex.start.bind(f.codex);
    f.codex.start = async (id, text) => { await start(id, text); throw new Error('RPC disconnected'); };
    await assert.rejects(f.bridge.update(message(1)), /RPC disconnected/u);
    await f.bridge.update(click(2, action(f.telegram.sent()[0]!)));
    assert.equal(f.codex.writes.length, 1);
  } finally { f.close(); }
});
