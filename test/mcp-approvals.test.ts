import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bridge } from '../src/bridge.js';
import { array, object, string, type Json, type RpcRequest } from '../src/types.js';
import { click, fixture, message, messageBody } from './helpers.js';

const request: RpcRequest = {
  id: 21, method: 'mcpServer/elicitation/request',
  params: {
    threadId: 'thread-a', turnId: 'turn-a', serverName: 'railway', mode: 'form',
    message: 'Allow Railway to run tool "accept-deploy"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'accept-deploy',
      tool_params: { environmentId: 'env-test' }, persist: ['session', 'always'] },
    environmentId: 'mcp-registration-scope',
  },
};

function button(card: Json, label: string): string {
  const control = array(object(card.reply_markup).inline_keyboard).flatMap(array).map(object).find(item => item.text === label);
  assert.ok(control, `Missing ${label} button`);
  return string(control.callback_data);
}

function clickAt(id: number, data: string, messageId: number): Json {
  const update = click(id, data);
  object(object(update.callback_query).message).message_id = messageId;
  return update;
}

function stagedReviewItems(): Json[] {
  return [{
    type: 'mcpToolCall', server: 'railway', tool: 'get-staged-changes', status: 'completed', readOnlyHint: true,
    arguments: { projectId: 'proj-test', environmentId: 'env-test' },
    result: { structuredContent: {
      project: { id: 'proj-test', name: 'Relay test project' },
      environment: { id: 'env-test', name: 'Staging' },
      resources: [{ action: 'update', kind: 'service', name: 'Web',
        changes: [{ displayName: 'Replicas', from: '1', to: '2' }] }],
      destructive: false, managedDatabaseEdits: [], sharedVariables: [],
      staged: { status: 'STAGED' },
    } },
  }, {
    type: 'mcpToolCall', server: 'railway', tool: 'describe-environment', status: 'completed', readOnlyHint: true,
  }];
}

test('Railway deployment review answers the live MCP approval and ordinary messages resume in the same topic', async () => {
  const f = await fixture();
  try {
    f.codex.sessions[0]!.status = 'active';
    f.codex.histories.set('thread-a', [{ id: 'turn-a', status: 'inProgress', items: stagedReviewItems() }]);
    f.codex.pending.add(request.id);
    await f.bridge.request(request); await f.bridge.request(request); await f.drain();
    assert.equal(f.telegram.sent().length, 1);
    const card = f.telegram.sent()[0]!;
    assert.equal(card.message_thread_id, 101);
    const text = messageBody(card);
    assert.match(text, /MCP tool approval/);
    assert.match(text, /accept-deploy/);
    assert.match(text, /Staging \(env-test\)/);
    assert.match(text, /Web.*Replicas/s);
    assert.doesNotMatch(text, /mcp-registration-scope/);
    const accept = button(card, 'Allow once');
    await f.bridge.update(message(1, 101, 'Какой прогресс?'));
    await f.bridge.update(message(2, 101, 'Продолжай'));
    await f.drain();
    assert.equal(f.codex.writes.length, 0);
    assert.equal(f.telegram.calls.filter(call => call.method === 'setMessageReaction').length, 0);
    assert.equal(f.telegram.sent().length, 2, 'one reminder while the same approval is pending');
    await f.bridge.update(click(3, accept, 102));
    await f.bridge.update(click(4, accept, 101, 99));
    await f.bridge.update(clickAt(5, accept, 1234));
    assert.equal(f.codex.writes.length, 0);
    await f.bridge.update(click(6, accept));
    await f.bridge.update(click(7, accept));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: 21, result: { action: 'accept', content: {} } } }]);
    assert.ok(f.telegram.calls.some(call => call.method === 'editMessageText' && /Approved once/.test(string(call.params.text))));
    await f.bridge.update(message(8, 101, 'Continue with the outcome'));
    assert.equal(f.codex.writes.at(-1)?.method, 'steer');
    assert.equal(f.telegram.calls.filter(call => call.method === 'setMessageReaction').length, 1);
  } finally { f.close(); }
});

test('Railway itself can ask to deploy staged changes with an empty form and no Codex approval metadata', async () => {
  const f = await fixture();
  try {
    f.codex.sessions[0]!.status = 'active';
    f.codex.histories.set('thread-a', [{ id: 'turn-a', status: 'inProgress', items: stagedReviewItems() }]);
    const form = { ...request, params: { ...request.params, _meta: null,
      message: 'Deploy the staged changes to Relay test project / Staging? Changes web.' } };
    f.codex.pending.add(form.id);
    await f.bridge.request(form); await f.drain();
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /Deploy the staged changes to Relay test project \/ Staging\?/);
    assert.match(messageBody(card), /Web.*Replicas/s);
    await f.bridge.update(click(1, button(card, 'Allow once')));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: 21, result: { action: 'accept', content: {} } } }]);
  } finally { f.close(); }
});

test('a Railway server form cannot approve a deployment based on a snapshot for a different environment', async () => {
  const f = await fixture();
  try {
    f.codex.sessions[0]!.status = 'active';
    f.codex.histories.set('thread-a', [{ id: 'turn-a', status: 'inProgress', items: stagedReviewItems() }]);
    f.codex.pending.add(request.id);
    await f.bridge.request({ ...request, params: { ...request.params, _meta: null,
      message: 'Deploy the staged changes to Relay test project / Production?' } });
    await f.drain();
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /matching review of staged changes is unavailable/);
    assert.doesNotMatch(JSON.stringify(card.reply_markup), /Allow once/);
    await f.bridge.update(click(1, button(card, 'Decline')));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: 21, result: { action: 'decline', content: null } } }]);
  } finally { f.close(); }
});

test('a verification challenge has a private fallback and /stop interrupts the waiting turn', async () => {
  const f = await fixture();
  try {
    f.codex.sessions[0]!.status = 'active';
    const turn = { id: 'turn-a', status: 'inProgress', items: [] };
    f.codex.histories.set('thread-a', [turn]);
    const stopped: Json[] = [];
    Object.assign(f.codex, { interrupt: async (threadId: string, turnId: string) => {
      stopped.push({ threadId, turnId });
      f.codex.pending.delete(request.id);
      await f.bridge.notification('serverRequest/resolved', { threadId, requestId: request.id });
      f.codex.sessions[0]!.status = 'idle';
      turn.status = 'interrupted';
      await f.bridge.notification('turn/completed', { threadId, turn });
    } });
    f.codex.pending.add(request.id);
    await f.bridge.request({ ...request, params: { threadId: 'thread-a', turnId: 'turn-a', serverName: 'example',
      mode: 'openai/userVerification', title: 'Secret verification title', challenge: 'SECRET_CHALLENGE' } });
    await f.drain();
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /native identity verification.*\/stop/s);
    assert.doesNotMatch(JSON.stringify(card), /SECRET_CHALLENGE|Secret verification title/);
    assert.equal(array(object(card.reply_markup).inline_keyboard).length, 0);
    await f.bridge.update(message(1, 101, 'Additional instruction'));
    assert.equal(f.codex.writes.length, 0);
    assert.equal(f.telegram.calls.filter(call => call.method === 'setMessageReaction').length, 0);
    await f.bridge.update(message(2, 101, '/stop'));
    assert.deepEqual(stopped, [{ threadId: 'thread-a', turnId: 'turn-a' }]);
    await f.bridge.update(message(3, 101, 'Continue'));
    assert.equal(f.codex.writes.at(-1)?.method, 'start');
  } finally { f.close(); }
});

test('a deployment with no verified staged changes can be declined but cannot be approved', async () => {
  const f = await fixture();
  try {
    f.codex.pending.add(request.id);
    await f.bridge.request(request); await f.drain();
    const card = f.telegram.sent()[0]!;
    assert.match(messageBody(card), /matching review of staged changes is unavailable/);
    assert.doesNotMatch(JSON.stringify(card.reply_markup), /Allow once/);
    await f.bridge.update(click(1, button(card, 'Decline')));
    assert.deepEqual(f.codex.writes, [{ method: 'respond', params: { id: 21, result: { action: 'decline', content: null } } }]);
  } finally { f.close(); }
});

test('identical MCP forms stay distinct and old cards are retired on reconnect', async () => {
  const f = await fixture();
  try {
    const params = { ...request.params, serverName: 'local-example',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'check_status', tool_params: {} } };
    const first = { ...request, id: 'first', params };
    const second = { ...request, id: 'second', params };
    f.codex.pending.add(first.id).add(second.id);
    await f.bridge.request(first); await f.bridge.request(second);
    await f.drain();
    const cards = f.telegram.sent();
    assert.equal(cards.length, 2);
    const original = button(cards[0]!, 'Allow once');
    const originalSecond = button(cards[1]!, 'Allow once');
    await f.bridge.update(clickAt(1, originalSecond, 1002));
    assert.equal(f.codex.writes[0]?.params.id, second.id);
    f.bridge.close();
    const bridge = new Bridge(f.bridge.config, f.state, f.codex, f.telegram);
    await bridge.expireMcpApprovalCards();
    assert.ok(f.telegram.calls.some(call => call.method === 'editMessageText' && call.params.message_id === 1001 &&
      /Connection ended/.test(string(call.params.text))));
    await bridge.discover();
    await bridge.update(clickAt(2, original, 1001));
    await bridge.request(first); await f.drain();
    const newCard = f.telegram.sent().filter(p => messageBody(p).includes('MCP tool approval')).at(-1)!;
    const newId = f.telegram.message;
    assert.notEqual(button(newCard, 'Allow once'), original);
    await bridge.update(clickAt(3, original, 1001));
    assert.equal(f.codex.writes.length, 1);
    await bridge.update(clickAt(4, button(newCard, 'Cancel request'), newId));
    assert.deepEqual(f.codex.writes[1], { method: 'respond', params: { id: first.id, result: { action: 'cancel', content: null } } });
    f.codex.pending.add(second.id);
    await bridge.request(second); await f.drain();
    assert.match(messageBody(f.telegram.sent().at(-1)!), /previous decision was recorded/);
    assert.equal(f.telegram.sent().filter(p => array(object(p.reply_markup).inline_keyboard).length).length, 3);
    bridge.close();
  } finally { f.close(); }
});
