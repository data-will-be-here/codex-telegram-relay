import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Topics, topicTitle } from '../src/topics.js';
import { State } from '../src/state.js';
import { TelegramError } from '../src/telegram.js';
import { temporary, FakeTelegram } from './helpers.js';

function setup() {
  const temp = temporary(); const state = new State(join(temp.dir, 'state')); const telegram = new FakeTelegram();
  const config = { version: 1 as const, ownerId: 42, roots: [temp.dir], codexBinary: process.execPath };
  return { temp, state, telegram, config, topics: new Topics(config, state, telegram), close: () => { state.close(); temp.close(); } };
}

test('a custom topic name survives discovery, restart and recovery, and can be reset', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir };
    const first = (await f.topics.ensure(session))!;
    assert.equal((await f.topics.rename(first, 'Исследование 🎁')).status, 'confirmed');
    assert.equal((await f.topics.ensure(session))?.title, 'Исследование 🎁');
    f.state.close();
    const reopened = new State(join(f.temp.dir, 'state'));
    try {
      const topics = new Topics(f.config, reopened, f.telegram);
      assert.equal((await topics.ensure(session))?.title, 'Исследование 🎁');
      reopened.missingTopic(reopened.binding(session.id)!);
      const restored = (await topics.ensure(session))!;
      assert.notEqual(restored.topicId, first.topicId);
      assert.equal(restored.title, 'Исследование 🎁');
      await topics.rename(restored, null);
      assert.equal(reopened.binding(session.id)?.title, topicTitle(session));
      assert.equal(reopened.binding(session.id)?.customTitle, null);
    } finally { reopened.close(); }
  } finally { f.close(); }
});

test('uncertain manual rename retries the same intent, even when its target equals the saved title', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir };
    const binding = (await f.topics.ensure(session))!;
    let attempts = 0;
    const call = f.telegram.call.bind(f.telegram);
    f.telegram.call = async (method, params) => {
      if (method === 'editForumTopic') { attempts++; throw new TelegramError(attempts === 1 ? 'Response lost' : 'TOPIC_NOT_MODIFIED', attempts === 1 ? 0 : 400); }
      return call(method, params);
    };
    assert.equal((await f.topics.rename(binding, binding.title)).status, 'pending');
    assert.equal(f.state.binding(session.id)?.titlePending, 1);
    await f.topics.ensure(session); assert.equal(attempts, 1);
    f.state.deferTopicTitle(session.id, 0);
    await new Topics(f.config, f.state, f.telegram).ensure(session);
    assert.equal(attempts, 2);
    assert.equal(f.state.binding(session.id)?.customTitle, binding.title);
    assert.equal(f.state.binding(session.id)?.titlePending, 0);
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 1);
  } finally { f.close(); }
});

test('manual rename validates names, rolls back rejections, and respects durable global rate limits', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir };
    const binding = (await f.topics.ensure(session))!;
    for (const invalid of ['', '  ', 'a'.repeat(129), 'a\nb', 'a\0b', '\ud800'])
      await assert.rejects(f.topics.rename(binding, invalid), /single-line/u);
    const emojiName = '🎁'.repeat(128);
    await f.topics.rename(binding, emojiName);
    assert.equal(f.state.binding(session.id)?.title, emojiName);
    f.telegram.call = async () => { throw new TelegramError('Bad Request: synthetic rejection', 400); };
    await assert.rejects(f.topics.rename(binding, 'Rejected'), /rejected/u);
    assert.equal(f.state.binding(session.id)?.customTitle, emojiName);
    assert.equal(f.state.binding(session.id)?.titlePending, 0);
    f.telegram.call = async () => { throw new TelegramError('Too Many Requests', 429, 60); };
    assert.equal((await f.topics.rename(binding, 'Waiting')).status, 'pending');
    assert.equal(f.state.binding(session.id)?.customTitle, 'Waiting');
    let attempts = 0; f.telegram.call = async () => { attempts++; return true; };
    await assert.rejects(f.topics.rename(binding, 'Another'), /waiting to retry/u);
    assert.equal(attempts, 0);
  } finally { f.close(); }
});

test('discovery and manual rename serialize; a changed binding cannot receive an old confirmation', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir };
    const binding = (await f.topics.ensure(session))!;
    f.state.confirmTopicTitle(session.id, 'Legacy');
    let release!: () => void; let entered!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const call = f.telegram.call.bind(f.telegram); const names: unknown[] = [];
    f.telegram.call = async (method, params) => {
      if (method === 'editForumTopic') {
        names.push(params?.name);
        if (names.length === 1) { entered(); await waiting; }
      }
      return call(method, params);
    };
    const discovery = f.topics.ensure(session); await started;
    const rename = f.topics.rename(binding, 'Manual'); release();
    await Promise.all([discovery, rename]);
    assert.deepEqual(names, [topicTitle(session), 'Manual']);
    assert.equal(f.state.binding(session.id)?.title, 'Manual');
    f.telegram.call = async () => { f.state.installTopic(session.id, 999, session.cwd, 'Replacement'); return true; };
    await assert.rejects(f.topics.rename(f.state.binding(session.id)!, 'Stale'), /binding changed/u);
    assert.equal(f.state.binding(session.id)?.title, 'Replacement');
  } finally { f.close(); }
});

test('queued rename rechecks its prompt and discovery can adopt a newly eligible directory', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir };
    const binding = (await f.topics.ensure(session))!;
    let valid = true;
    const rename = f.topics.rename(binding, 'Cancelled before dispatch', () => valid);
    valid = false;
    await assert.rejects(rename, /closed or expired/u);
    assert.equal(f.telegram.calls.some(c => c.method === 'editForumTopic'), false);
    f.state.sessionDirectory(session.id, join(f.temp.dir, 'revoked-root'));
    assert.equal((await f.topics.ensure(session))?.cwd, f.temp.dir);
    await f.topics.rename(f.state.binding(session.id)!, 'Eligible again');
    assert.equal(f.state.binding(session.id)?.title, 'Eligible again');
  } finally { f.close(); }
});

test('a definite creation rejection waits for explicit retry and never stops other sessions', async () => {
  const f = setup();
  try {
    const call = f.telegram.call.bind(f.telegram); let fail = true;
    f.telegram.call = async (method, params = {}) => {
      if (method === 'createForumTopic' && fail) { fail = false; f.telegram.calls.push({ method, params }); throw new TelegramError('Bad Request: synthetic permission error', 400); }
      return call(method, params);
    };
    const session = { id: 'thread-a', cwd: f.temp.dir };
    assert.equal(await f.topics.ensure(session), undefined);
    assert.equal(f.state.topicOperation(session.id)?.status, 'failed');
    await f.topics.ensure(session);
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 1);
    assert.ok(await f.topics.ensure({ id: 'thread-b', cwd: f.temp.dir }));
    assert.ok(await f.topics.retry('thread-a'));
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 3);
    await assert.rejects(f.topics.retry('thread-a'), /saved binding to topic #/u);
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 3);
  } finally { f.close(); }
});

test('discovery and explicit repair respect the full Telegram deadline while an existing topic can be bound', async t => {
  const f = setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    f.telegram.call = async () => { throw new TelegramError('Too Many Requests', 429, 125); };
    await f.topics.ensure({ id: 'thread-a', cwd: f.temp.dir });
    await f.topics.ensure({ id: 'thread-b', cwd: f.temp.dir });
    assert.equal(f.state.topicOperation('thread-a')?.status, 'retry');
    let attempts = 0;
    f.telegram.call = async () => { attempts++; return { message_thread_id: 101 }; };
    assert.equal(await f.topics.ensure({ id: 'thread-a', cwd: f.temp.dir }), undefined);
    now += 60_001;
    await assert.rejects(f.topics.retry('thread-a'), /65 seconds.*\/bind/u);
    assert.equal(f.topics.bind('thread-b', 202).topicId, 202);
    now += 64_998;
    await assert.rejects(f.topics.retry('thread-a'), /1 second\b/u);
    assert.equal(attempts, 0);
    now++;
    assert.ok(await f.topics.retry('thread-a'));
    assert.equal(attempts, 1);
  } finally { f.close(); }
});

test('binding the saved topic is idempotent but another healthy binding cannot be moved', async () => {
  const f = setup();
  try {
    f.state.bind('thread-a', 101, f.temp.dir, 'A');
    assert.equal(f.topics.bind('thread-a', 101).topicId, 101);
    assert.throws(() => f.topics.bind('thread-a', 103), /already bound to topic #101/u);
    assert.equal(f.state.binding('thread-a')?.topicId, 101);
    assert.equal(f.telegram.calls.length, 0);
  } finally { f.close(); }
});

test('topic repair cannot hijack another session, bypass roots, unignore a session or race in-flight creation', () => {
  const f = setup();
  try {
    f.state.bind('thread-b', 102, f.temp.dir, 'B');
    f.state.beginTopic('thread-a', f.temp.dir, 'A');
    assert.throws(() => f.topics.bind('thread-a', 103), /in progress/u);
    const attempt = f.state.topicOperation('thread-a')!;
    f.state.topicResult('thread-a', attempt.attempt, 'uncertain');
    assert.throws(() => f.topics.bind('thread-a', 102), /another session/u);
    const ignored = new Topics({ ...f.config, ignoredThreadIds: ['thread-a'] }, f.state, f.telegram);
    assert.throws(() => ignored.bind('thread-a', 103), /ignored/u);
    const outside = new Topics({ ...f.config, roots: [join(f.temp.dir, 'missing')] }, f.state, f.telegram);
    assert.throws(() => outside.bind('thread-a', 103), /outside/u);
    assert.equal(f.topics.bind('thread-a', 103).topicId, 103);
    assert.equal(f.state.binding('thread-b')?.topicId, 102);
  } finally { f.close(); }
});

test('automatic scope recovers a topic outside selected roots without unignoring sessions', () => {
  const f = setup();
  try {
    f.state.beginTopic('thread-new', f.temp.dir, 'New');
    const attempt = f.state.topicOperation('thread-new')!;
    f.state.topicResult('thread-new', attempt.attempt, 'uncertain');
    const config = { ...f.config, roots: [], sessionScope: 'all' as const };
    const ignored = new Topics({ ...config, ignoredThreadIds: ['thread-new'] }, f.state, f.telegram);
    assert.throws(() => ignored.bind('thread-new', 103), /ignored/u);
    const automatic = new Topics(config, f.state, f.telegram);
    assert.equal(automatic.bind('thread-new', 103).topicId, 103);
  } finally { f.close(); }
});

test('static project/id titles remain bounded without splitting Unicode', () => {
  assert.equal(topicTitle({id:'1234567890',cwd:join('root','project')}),'project · 12345678');
  const long=topicTitle({id:'1234567890',cwd:join('root','🎁'.repeat(100))});
  assert.ok(long.length<=128);
  assert.ok(long.endsWith(' · 12345678'));
  assert.ok(!/[\uD800-\uDBFF] · /u.test(long));
});

test('a lost rename response retries idempotently, accepts not-modified and never recreates the topic', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir, status: 'idle' };
    const binding = (await f.topics.ensure(session))!;
    f.state.confirmTopicTitle('thread-a', 'legacy status title');
    const call = f.telegram.call.bind(f.telegram); let renames = 0;
    f.telegram.call = async (method, params = {}) => {
      if (method === 'editForumTopic') { renames++; throw new TelegramError(renames === 1 ? 'Rename response lost' : 'Bad Request: TOPIC_NOT_MODIFIED', renames === 1 ? 0 : 400); }
      return call(method, params);
    };
    assert.equal((await f.topics.ensure(session))?.topicId, binding.topicId);
    await new Topics(f.config, f.state, f.telegram).ensure(session);
    assert.equal(renames, 1);
    f.state.deferTopicTitle(session.id, 0);
    await f.topics.ensure(session);
    assert.equal(renames, 2);
    assert.equal(f.state.binding(session.id)?.title, topicTitle(session));
    await f.topics.ensure(session);
    assert.equal(renames, 2);
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 1);
  } finally { f.close(); }
});

test('rename rate limits persist globally and do not block existing topic delivery', async () => {
  const f = setup();
  try {
    const a = { id: 'thread-a', cwd: f.temp.dir, status: 'active' };
    const b = { ...a, id: 'thread-b' };
    const first = (await f.topics.ensure(a))!; const second = (await f.topics.ensure(b))!;
    f.state.confirmTopicTitle('thread-a', 'legacy status title');
    let renames = 0;
    f.telegram.call = async () => { renames++; throw new TelegramError('Too Many Requests', 429, 60); };
    assert.equal((await f.topics.ensure(a))?.topicId, first.topicId);
    assert.equal((await f.topics.ensure(b))?.topicId, second.topicId);
    assert.equal(renames, 1);
    assert.equal(f.state.topicOperations().length, 0);
    f.state.enqueue('final/a/while-rename-waits', first.topicId, 'Answer');
    assert.equal(f.state.next()?.text, 'Answer');
  } finally { f.close(); }
});

test('a missing topic detected during title sync uses the same journaled recovery as failed delivery', async () => {
  const f = setup();
  try {
    const session = { id: 'thread-a', cwd: f.temp.dir, status: 'active' };
    const first = (await f.topics.ensure(session))!;
    f.state.enqueue('final/a/saved', first.topicId, 'Saved');
    f.state.confirmTopicTitle('thread-a', 'legacy status title');
    const call = f.telegram.call.bind(f.telegram);
    f.telegram.call = async (method, params = {}) => {
      if (method === 'editForumTopic') throw new TelegramError('Bad Request: message thread not found', 400);
      return call(method, params);
    };
    assert.equal(await f.topics.ensure(session), undefined);
    assert.equal(f.state.topicOperation(session.id)?.status, 'missing');
    assert.equal(f.state.next(), undefined);
    const restored = (await f.topics.ensure(session))!;
    assert.notEqual(restored.topicId, first.topicId);
    assert.equal(f.state.next()?.topicId, restored.topicId);
    assert.equal(f.telegram.calls.filter(c => c.method === 'createForumTopic').length, 2);
  } finally { f.close(); }
});
