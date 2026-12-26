import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelegramError } from '../src/telegram.js';
import { array, object, string, type Json, type RpcRequest } from '../src/types.js';
import { click, fixture, message, messageBody } from './helpers.js';

function request(mode: string): RpcRequest {
  return { id: 21, method: 'mcpServer/elicitation/request', params: {
    threadId: 'thread-a', turnId: 'turn-a', serverName: 'example', mode,
    message: 'PRIVATE_PROMPT', requestedSchema: { type: 'object', properties: { secret: { type: 'string' } } },
  } };
}

function buttons(card: Json): Json[] {
  return array(object(card.reply_markup).inline_keyboard).flatMap(array).map(object);
}

function clickAt(id: number, data: string, messageId: number): Json {
  const update = click(id, data);
  object(object(update.callback_query).message).message_id = messageId;
  return update;
}

async function loseReceipt(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  const call = f.telegram.call.bind(f.telegram);
  f.telegram.call = async (method, params) => {
    const result = await call(method, params);
    if (method === 'sendMessage') throw new TelegramError('Lost acknowledgement', 0);
    return result;
  };
  try { await assert.rejects(f.drain(), /Lost acknowledgement/u); }
  finally { f.telegram.call = call; }
}

for (const action of ['decline', 'cancel']) test(`an MCP form requiring input permits one explicit ${action}, never an empty acceptance`, async () => {
  const f = await fixture();
  try {
    const form = request('form');
    f.codex.pending.add(form.id);
    await f.bridge.request(form); await f.drain();
    const card = f.telegram.sent()[0]!;
    const controls = buttons(card);
    assert.deepEqual(controls.map(c => c.text), ['Decline', 'Cancel request']);
    const data = string(controls[action === 'decline' ? 0 : 1]!.callback_data);
    const id = f.telegram.message;
    await f.bridge.update(clickAt(1, data.slice(0, -1) + 'a', id));
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(clickAt(2, data, id));
    await f.bridge.update(clickAt(3, data, id));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: form.id, result: { action, content: null } } }]);
    await f.bridge.update(message(4, 101, 'Continue'));
    assert.equal(f.codex.writes.at(-1)?.method, 'start');
  } finally { f.close(); }
});

for (const lost of [false, true]) test(`/approvals rotates a ${lost ? 'lost' : 'sent'} MCP card and preserves exactly one decision`, async () => {
  const f = await fixture();
  try {
    const form = request('form');
    form.params.requestedSchema = { type: 'object', properties: {} };
    form.params._meta = { codex_approval_kind: 'mcp_tool_call', tool_name: 'check_status', tool_params: {} };
    f.codex.pending.add(form.id);
    await f.bridge.request(form);
    if (lost) await loseReceipt(f); else await f.drain();
    const original = f.telegram.message;
    const old = string(buttons(f.telegram.sent()[0]!)[0]!.callback_data);
    await f.bridge.update(message(1, 101, '/approvals')); await f.drain();
    const replacement = f.telegram.message;
    const card = f.telegram.sent().at(-1)!;
    assert.deepEqual(buttons(card).map(c => c.text), ['Allow once', 'Decline', 'Cancel request']);
    const fresh = string(buttons(card)[0]!.callback_data);
    assert.notEqual(fresh, old);
    if (!lost) assert.ok(f.telegram.calls.some(c => c.method === 'editMessageText' && c.params.message_id === original &&
      /replaced/u.test(string(c.params.text))));
    await f.bridge.update(clickAt(2, old, original));
    await f.bridge.update(clickAt(3, fresh, original));
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(clickAt(4, fresh, replacement));
    await f.bridge.update(clickAt(5, fresh, replacement));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: form.id, result: { action: 'accept', content: {} } } }]);
  } finally { f.close(); }
});

for (const mode of ['url', 'openai/userVerification']) test(`/approvals restores private ${mode} status without exposing details or creating a decision`, async () => {
  const f = await fixture();
  try {
    const form = request(mode);
    Object.assign(form.params, { url: 'https://example.invalid/PRIVATE_URL', title: 'PRIVATE_TITLE', challenge: 'PRIVATE_CHALLENGE' });
    f.codex.pending.add(form.id);
    await f.bridge.request(form);
    if (mode === 'url') await loseReceipt(f); else await f.drain();
    await f.bridge.update(message(1, 101, 'Yes'));
    await f.bridge.update(message(2, 101, 'Continue'));
    await f.drain();
    assert.equal(f.telegram.sent().length, 2);
    await f.bridge.update(message(3, 101, '/approvals')); await f.drain();
    const [card, reminder, recovered] = f.telegram.sent();
    assert.match(messageBody(card!), mode === 'url' ? /browser/u : /identity verification/u);
    assert.equal(messageBody(recovered!), messageBody(card!));
    assert.match(messageBody(reminder!), /Codex.*\/approvals.*\/stop/su);
    assert.doesNotMatch(JSON.stringify(f.telegram.calls), /PRIVATE_|example\.invalid|Choose a decision/u);
    assert.ok(f.telegram.sent().every(card => buttons(card).length === 0));
    assert.equal(f.telegram.calls.some(c => c.method === 'setMessageReaction'), false);
    assert.equal(f.codex.writes.length, 0);
    f.codex.pending.delete(form.id);
    await f.bridge.notification('serverRequest/resolved', { threadId: 'thread-a', requestId: form.id });
    await f.bridge.update(message(4, 101, '/approvals')); await f.drain();
    assert.equal(f.telegram.sent().filter(p => messageBody(p) === messageBody(card!)).length, 2);
    assert.equal(f.codex.writes.length, 0);
  } finally { f.close(); }
});
