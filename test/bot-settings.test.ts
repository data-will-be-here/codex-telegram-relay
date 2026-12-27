import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBotProfile, inspectBot, requireTopics } from '../src/bot-settings.js';
import { TelegramError } from '../src/telegram.js';
import { type Json, type Telegram } from '../src/types.js';

const ready = { id: 45, is_bot: true, username: 'example_bot', has_topics_enabled: true,
  allows_users_to_create_topics: false, can_join_groups: false, has_topic_sidebar: false };

function server(profile: Json, update?: (body: Json) => void, webhook: unknown = { url: '' }) {
  const calls: string[] = [], changes: Json[] = [];
  const telegram: Telegram = {
    async call(method, params = {}) {
      calls.push(method);
      if (method === 'getMe') return { ...profile };
      if (method === 'getWebhookInfo') return webhook;
      if (method !== 'setMySettings') throw new Error('Unexpected bot operation');
      changes.push(params);
      if (update) update(params);
      else Object.assign(profile, params);
      return true;
    },
  };
  return { telegram, calls, changes };
}

test('a matching dedicated bot needs no write, regardless of unrelated features', async () => {
  const f = server({ ...ready, supports_guest_queries: true, can_read_all_group_messages: true, active_usernames: ['second'] });
  const result = await applyBotProfile(f.telegram, ready.id);
  assert.deepEqual(f.calls, ['getMe', 'getWebhookInfo']);
  assert.equal(result.username, 'example_bot');
  assert.equal('supports_guest_queries' in result, false);
});

test('disable manual topic creation with one explicit false and leave every other setting alone', async () => {
  const f = server({ ...ready, allows_users_to_create_topics: true, can_join_groups: undefined, has_topic_sidebar: null });
  await applyBotProfile(f.telegram, ready.id);
  assert.deepEqual(f.changes, [{ allows_users_to_create_topics: false }]);
  assert.deepEqual(f.calls, ['getMe', 'getWebhookInfo', 'setMySettings', 'getMe']);
});

test('after a lost write response verify the actual identity and both topic settings without a second write', async () => {
  for (const outcome of ['applied', 'lost', 'wrong-bot', 'missing', 'partial']) {
    const profile: Json = { ...ready, has_topics_enabled: false, allows_users_to_create_topics: true };
    const f = server(profile, changes => {
      if (outcome !== 'lost') Object.assign(profile, changes);
      if (outcome === 'wrong-bot') profile.id = ready.id + 1;
      if (outcome === 'missing') delete profile.allows_users_to_create_topics;
      if (outcome === 'partial') profile.allows_users_to_create_topics = true;
      throw new TelegramError('transport', 0);
    });
    if (outcome === 'applied') await applyBotProfile(f.telegram, ready.id);
    else await assert.rejects(applyBotProfile(f.telegram, ready.id), /topic|mismatch/iu);
    assert.deepEqual(f.changes, [{ has_topics_enabled: true, allows_users_to_create_topics: false }]);
  }
});

test('an acknowledgement without a confirmed profile cannot complete setup', async () => {
  const f = server({ ...ready, has_topics_enabled: false }, () => {});
  await assert.rejects(applyBotProfile(f.telegram, ready.id), /topics/iu);
  assert.equal(f.changes.length, 1);
});

test('an unsupported optional appearance update does not block working private topics', async () => {
  const f = server({ ...ready, has_topic_sidebar: true }, () => { throw new TelegramError('private reason', 400); });
  const after = await applyBotProfile(f.telegram, ready.id);
  assert.equal(after.has_topic_sidebar, true);
  assert.deepEqual(f.calls, ['getMe', 'getWebhookInfo', 'setMySettings', 'getMe']);
});

test('legacy start tolerates missing user controls, new pairing rejects them without a blind write', async () => {
  const f = server({ ...ready, allows_users_to_create_topics: undefined, can_join_groups: true });
  const bot = await inspectBot(f.telegram);
  requireTopics(bot, false);
  assert.throws(() => requireTopics(bot, true));
  await assert.rejects(applyBotProfile(f.telegram, ready.id), /private topics/iu);
  assert.deepEqual(f.changes, []);
});

test('a wrong bot, invalid identity or unsafe webhook never authorizes a settings write', async () => {
  for (const value of [{ id: 0 }, { id: -1 }, { id: 46 }, { id: '45' }, { is_bot: false }]) {
    const f = server({ ...ready, ...value, can_join_groups: true });
    await assert.rejects(applyBotProfile(f.telegram, ready.id), /identity/iu);
    assert.deepEqual(f.calls, ['getMe']);
  }
  for (const webhook of [null, {}, { url: 0 }, { url: 'https://private.example/path' }]) {
    const f = server({ ...ready, has_topics_enabled: false }, undefined, webhook);
    await assert.rejects(applyBotProfile(f.telegram, ready.id), /webhook/iu);
    assert.deepEqual(f.changes, []);
  }
});
