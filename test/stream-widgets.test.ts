import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramError } from '../src/telegram.js';
import { array, object, string, type Json } from '../src/types.js';
import { click, fixture } from './helpers.js';

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function disconnect(f: Fixture, status: 'idle' | 'systemError', partial?: string): Promise<void> {
  f.state.setViewMode('widgets');
  const threadId = 'thread-a', id = 'broken';
  await f.bridge.notification('turn/started', { threadId, turn: { id, status: 'inProgress', startedAt: Date.now() / 1000 } });
  const read = f.codex.read.bind(f.codex);
  f.codex.read = async thread => ({ ...await read(thread), source: 'vscode', canAcceptDirectInput: true });
  f.codex.sessions[0]!.status = status;
  const turn = { id, status: 'failed',
    error: { message: 'stream disconnected before completion: stream closed before response.completed' },
    items: partial ? [{ type: 'agentMessage', phase: 'final_answer', text: partial }] : [] };
  f.codex.histories.set(threadId, [turn]);
  await f.bridge.notification('turn/completed', { threadId, turn });
  await f.drain();
}

function buttons(card: Json): Json[] {
  return array(object(card.reply_markup).inline_keyboard).flatMap(array).map(object);
}

function clickAt(id: number, card: Json, label: string, messageId: number): Json {
  const button = buttons(card).find(item => item.text === label);
  assert.ok(button, `Missing ${label} button`);
  const update = click(id, string(button.callback_data));
  object(object(update.callback_query).message).message_id = messageId;
  return update;
}

test('only the final part of a disconnected widget result offers Text version and Continue', async () => {
  const f = await fixture();
  try {
    await disconnect(f, 'idle', 'Before\n\n| Item | Value |\n|---|---|\n| Example | 42 |\n\nPARTIAL_TAIL');
    const parts = f.telegram.calls.filter(c => c.method === 'sendWidget' || c.method === 'sendRichMessage');
    assert.deepEqual(parts.map(c => c.method), ['sendWidget', 'sendRichMessage', 'sendWidget']);
    assert.ok(parts.slice(0, -1).every(c => buttons(c.params).length === 0));
    const card = parts.at(-1)!.params, messageId = f.telegram.message;
    assert.deepEqual(buttons(card).map(b => b.text).sort(), ['Continue', 'Text version']);
    const before = f.telegram.calls.length;
    await f.bridge.update(clickAt(1, card, 'Text version', messageId)); await f.drain();
    assert.ok(f.telegram.calls.slice(before).some(c => c.method.startsWith('send') && JSON.stringify(c.params).includes('PARTIAL_TAIL')));
    await f.bridge.update(clickAt(2, card, 'Continue', messageId - 1));
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(clickAt(3, card, 'Continue', messageId));
    await f.bridge.update(clickAt(4, card, 'Continue', messageId));
    assert.deepEqual(f.codex.writes.map(w => [w.method, w.params.threadId]), [['start', 'thread-a']]);
    assert.doesNotMatch(string(f.codex.writes[0]!.params.text), /PARTIAL_TAIL/u);
    const updated = f.telegram.calls.find(c => c.method === 'editMessageReplyMarkup' && c.params.message_id === messageId);
    assert.ok(updated);
    assert.deepEqual(buttons(updated.params), buttons(card).filter(b => b.text === 'Text version'));
  } finally { f.close(); }
});

test('a lost result widget receipt leaves Continue usable only on the confirmed text backup', async () => {
  const f = await fixture();
  try {
    const call = f.telegram.call.bind(f.telegram);
    let lostId = 0;
    f.telegram.call = async (method, params) => {
      const result = await call(method, params);
      if (method === 'sendWidget') {
        lostId = f.telegram.message;
        throw new TelegramError('Lost result receipt', 0);
      }
      return result;
    };
    await disconnect(f, 'systemError');
    const widgets = f.telegram.calls.filter(c => c.method === 'sendWidget');
    assert.equal(widgets.length, 1);
    const original = widgets[0]!.params;
    const backup = f.telegram.sent().at(-1)!, backupId = f.telegram.message;
    assert.ok(lostId > 0 && backupId > lostId);
    assert.match(string(backup.text), /Full reply:/u);
    assert.deepEqual(buttons(backup).map(b => b.text), ['Continue']);
    await f.bridge.update(clickAt(1, original, 'Continue', lostId));
    await f.bridge.update(clickAt(2, backup, 'Continue', lostId));
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(clickAt(3, backup, 'Continue', backupId));
    await f.bridge.update(clickAt(4, backup, 'Continue', backupId));
    assert.deepEqual(f.codex.writes.map(w => [w.method, w.params.threadId]), [['start', 'thread-a']]);
    const updated = f.telegram.calls.find(c => c.method === 'editMessageReplyMarkup' && c.params.message_id === backupId);
    assert.ok(updated);
    assert.deepEqual(object(updated.params.reply_markup).inline_keyboard, []);
  } finally { f.close(); }
});
