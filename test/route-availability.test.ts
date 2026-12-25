import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { allowedDirectory } from '../src/config.js';
import { Outbox } from '../src/telegram.js';
import { fixture, messageBody } from './helpers.js';

test('a missing project root does not revoke a reachable neighbour in either selection order', async () => {
  const f = await fixture();
  try {
    const offline = join(f.dir, 'offline');
    for (const roots of [[offline, f.projectB], [f.projectB, offline]]) {
      f.bridge.config.roots = roots;
      f.state.enqueue(`final/thread-b/${roots[0] === offline ? 'first' : 'last'}`, 102, 'Available');
      await f.drain();
      assert.equal(allowedDirectory(f.projectB, roots), true);
    }
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Available', 'Available']);
  } finally { f.close(); }
});

test('a missing multipart receipt leaves the answer uncertain after the directory returns', async () => {
  const f = await fixture();
  try {
    const away = join(f.dir, 'away');
    const call = f.telegram.call.bind(f.telegram);
    f.telegram.call = async (method, params) => {
      const result = await call(method, params);
      if (method === 'sendMessage' && f.telegram.sent().length === 1) { renameSync(f.projectA, away); return {}; }
      return result;
    };
    f.state.enqueue('final/thread-a/unconfirmed', 101, 'x'.repeat(8000));
    await assert.rejects(f.drain(), /receipt/u);
    renameSync(away, f.projectA);
    await f.drain();
    assert.equal(f.telegram.sent().length, 1);
    assert.equal(f.state.uncertainCount(), 1);
  } finally { f.close(); }
});

for (const change of ['scope', 'ignore', 'move', 'link'] as const) test(`an explicit ${change} change retires an offline route even after recovery`, async () => {
  const f = await fixture();
  try {
    f.state.enqueue('final/thread-a/revoked', 101, 'Revoked');
    const away = join(f.dir, 'away');
    renameSync(f.projectA, away);
    await f.drain();
    assert.equal(f.state.pendingFinalCount(), 1);
    if (change === 'scope') f.bridge.config.roots = [f.projectB];
    if (change === 'ignore') f.bridge.config.ignoredThreadIds = ['thread-a'];
    if (change === 'move') f.state.installTopic('thread-a', 101, f.projectB, 'Moved');
    if (change === 'link') {
      f.bridge.config.roots = [f.projectA];
      symlinkSync(f.projectB, f.projectA, process.platform === 'win32' ? 'junction' : 'dir');
    }
    await f.drain();
    assert.equal(f.state.pendingFinalCount(), 0);
    if (change === 'link') renameSync(f.projectA, join(f.dir, 'old-link'));
    renameSync(away, f.projectA);
    f.bridge.config.roots = [f.projectA, f.projectB]; f.bridge.config.ignoredThreadIds = [];
    f.state.installTopic('thread-a', 101, f.projectA, 'Restored');
    await f.drain();
    assert.deepEqual(f.telegram.sent(), []);
  } finally { f.close(); }
});

test('a full offline queue does not block a healthy final or an owner diagnostic', async () => {
  const f = await fixture();
  try {
    f.bridge.config.sessionScope = 'all';
    for (let i = 0; i < 1000; i++) f.state.enqueue(`filler/${i}`, 101, 'Offline');
    renameSync(f.projectA, join(f.dir, 'away'));
    f.state.enqueue('final/thread-b/online', 102, 'Online');
    f.state.enqueueOwnerNotice('attention/status/local', 101, 'Owner diagnostic');
    await f.drain();
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Owner diagnostic', 'Online']);
    assert.equal(f.state.uncertainCount(), 0);
    assert.equal(f.state.pendingFinalCount(), 0);
  } finally { f.close(); }
});

test('a live widget waits for the directory to return without being retired', async () => {
  const f = await fixture(); const original = Date.now; let now = original(); Date.now = () => now;
  try {
    f.state.setViewMode('widgets');
    await f.bridge.notification('turn/started', { threadId: 'thread-a', turn: { id: 'live', status: 'inProgress', startedAt: now / 1000 } });
    const away = join(f.dir, 'away'); renameSync(f.projectA, away); now += 3000;
    const sender = new Outbox(f.state, f.telegram, f.bridge.config, 0);
    await sender.flushWidget(f.bridge.widgetDelivery());
    assert.equal(f.telegram.calls.some(c => c.method === 'sendWidget'), false);
    renameSync(away, f.projectA); now += 6000;
    await sender.flushWidget(f.bridge.widgetDelivery());
    assert.equal(f.telegram.calls.filter(c => c.method === 'sendWidget').length, 1);
  } finally { Date.now = original; f.close(); }
});

for (const rich of [false, true]) test(`a ${rich ? 'rich' : 'plain'} answer interrupted by an offline project resumes at the first unsent part`, async () => {
  const f = await fixture();
  try {
    const text = rich ? '| Key | Text |\n| --- | --- |\n' +
      Array.from({ length: 100 }, (_, i) => `| ${i} | ${'description '.repeat(24)} |`).join('\n') : 'x'.repeat(8000);
    const method = rich ? 'sendRichMessage' : 'sendMessage';
    const away = join(f.dir, 'away');
    const call = f.telegram.call.bind(f.telegram); let first = true;
    f.telegram.call = async (name, params) => {
      const result = await call(name, params);
      if (first && name === method) { first = false; renameSync(f.projectA, away); }
      return result;
    };
    f.state.enqueue('final/thread-a/multipart', 101, text);
    await f.drain();
    assert.equal(f.telegram.calls.filter(c => c.method === method).length, 1);
    assert.equal(f.telegram.calls.some(c => c.method === 'pinChatMessage'), false);
    assert.equal(f.state.pendingFinalCount(), 1);
    renameSync(away, f.projectA);
    const resumed = new Outbox(f.state, f.telegram, f.bridge.config, 0);
    while (await resumed.flushOne()) { /* Drain with a new sender. */ }
    assert.equal(f.state.pendingFinalCount(), 0);
    assert.equal(f.state.uncertainCount(), 0);
    assert.deepEqual(f.telegram.calls.filter(c => c.method === 'pinChatMessage').map(c => c.params.message_id), [1001]);
    if (rich) {
      const parts = f.telegram.calls.filter(c => c.method === method).map(c => JSON.stringify(c.params.rich_message));
      assert.ok(parts.length > 1);
      assert.equal(new Set(parts).size, parts.length);
    } else assert.equal(f.telegram.sent().map(messageBody).join(''), text);
  } finally { f.close(); }
});

test('a temporarily unavailable project pauses without blocking the next final and resumes once', async () => {
  const f = await fixture();
  try {
    f.state.enqueue('final/thread-a/offline', 101, 'Offline');
    f.state.enqueue('final/thread-b/online', 102, 'Online');
    const away = join(f.dir, 'away');
    renameSync(f.projectA, away);
    await f.drain();
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Online']);
    assert.equal(f.state.pendingFinalCount(), 1);
    assert.equal(f.state.uncertainCount(), 0);
    renameSync(away, f.projectA);
    await f.drain();
    assert.deepEqual(f.telegram.sent().map(messageBody), ['Online', 'Offline']);
    assert.equal(f.state.pendingFinalCount(), 0);
  } finally { f.close(); }
});
