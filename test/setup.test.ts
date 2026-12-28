import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readConfig } from '../src/config.js';
import { temporary } from './helpers.js';

type SetupCase = 'confirmed' | 'timeout' | 'rejected' | 'missing' | 'wrong-chat' | 'save-failed' | 'fresh'
  | 'conflict' | 'expired' | 'taken' | 'cancel-settings' | 'limit-settings' | 'limit-menu' | 'limit-welcome'
  | 'cancel-pair' | 'limit-preflight' | 'invalid-updates' | 'menu-401' | 'welcome-401';

function runSetup(outcome: SetupCase) {
  const temp = temporary();
  try {
    const home = join(temp.dir, 'private');
    const trace = join(temp.dir, 'calls.txt');
    const preload = join(temp.dir, 'setup-fixture.mjs');
    writeFileSync(join(temp.dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(temp.dir, 'app-server'), `import ${JSON.stringify(new URL('../../test/fake-proxy.mjs', import.meta.url).href)};`);
    writeFileSync(preload, `
      import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
      const outcome = ${JSON.stringify(outcome)};
      const input = process.stdin;
      Object.defineProperty(input, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      let tokenRead = false;
      input.setRawMode = on => {
        if (on && !tokenRead) queueMicrotask(() => {
          tokenRead = true;
          input.emit('keypress', '12345:' + 'synthetic-only-'.repeat(2), {});
          input.emit('keypress', '\\r', { name: 'return' });
        });
      };
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (text, ...args) => {
        if (String(text).includes('Press Enter to begin pairing')) {
          queueMicrotask(() => input.emit('data', Buffer.from(outcome === 'cancel-pair' ? 'cancel\\n' : '\\n')));
        }
        return write(text, ...args);
      };
      let challenge, profile = { has_topics_enabled: !['fresh','limit-settings','cancel-settings'].includes(outcome), allows_users_to_create_topics: false,
        can_join_groups: outcome === 'fresh', has_topic_sidebar: outcome === 'fresh' };
      const log = console.log;
      console.log = text => {
        const code = /Send (\\/start [a-f0-9]+)/.exec(text);
        if (code) challenge = code[1];
        else log(text);
      };
      globalThis.fetch = async (url, options) => {
        const method = new URL(url).pathname.split('/').at(-1);
        appendFileSync(${JSON.stringify(trace)}, method + '\\n');
        let result = true;
        if (method === ({ 'menu-401':'setMyCommands', 'welcome-401':'sendMessage' })[outcome])
          return Response.json({ ok:false, error_code:401, description:'private-error' }, {status:401});
        if (method === ({ 'limit-preflight':'getMe', 'limit-settings':'setMySettings', 'limit-menu':'setMyCommands', 'limit-welcome':'sendMessage' })[outcome])
          return Response.json({ ok:false, error_code:429, description:'private-error', parameters:{retry_after:120} }, {status:429});
        if (method === 'getMe') result = { id: 12345, is_bot: true, username: 'test_bot', ...profile };
        if (method === 'setMySettings') {
          if (outcome === 'cancel-settings' && process.argv[2] === 'setup') throw new Error('private-error');
          const saved = JSON.parse(readFileSync(${JSON.stringify(join(home, 'config.json'))}, 'utf8'));
          if (saved.botId !== 12345 || saved.ownerId !== 42 || saved.botSetup?.pending !== true) throw new Error('Unpaired');
          profile = JSON.parse(options.body);
          appendFileSync(${JSON.stringify(trace)}, JSON.stringify(profile) + '\\n');
        }
        if (method === 'getWebhookInfo') result = { url: '' };
        if (method === 'getUpdates') {
          if (outcome === 'invalid-updates') return Response.json({ok:true,result:{}});
          if (!challenge) throw new Error('Missing local pairing challenge.');
          if (outcome === 'taken') return Response.json({ ok:false, error_code:409, description:'private-error' }, {status:409});
          if (outcome === 'expired') { const now = Date.now(); Date.now = () => now + 320000; }
          if (outcome === 'save-failed') mkdirSync(${JSON.stringify(join(home, 'config.json'))}, { recursive: true });
          result = [{ update_id: 1, message: { chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: false }, text: challenge } }];
          if (outcome === 'conflict') result.push({ update_id:2, message:{ chat:{ id:43,type:'private' }, from:{ id:43,is_bot:false }, text:challenge } });
          if (outcome === 'fresh') {
            const candidate = (id, chat, user, text = challenge) => ({ update_id: id, message: { chat, from: user, text } });
            result = [
              candidate(1, { id: 41, type: 'group' }, { id: 41, is_bot: false }),
              candidate(2, { id: 41, type: 'private' }, { id: 41, is_bot: true }),
              candidate(3, { id: 41, type: 'private' }, { id: 42, is_bot: false }),
              candidate(4, { id: 41, type: 'private' }, { id: 41, is_bot: false }, '/start wrong'),
              candidate(5, { id: 42, type: 'private' }, { id: 42, is_bot: false }),
              candidate(6, { id: 42, type: 'private' }, { id: 42, is_bot: false }, '/help')
            ];
          }
        }
        if (method === 'sendMessage') {
          if (JSON.parse(options.body).chat_id !== 42) throw new Error('Wrong destination.');
          if (outcome === 'timeout') throw new Error('private-error');
          if (outcome === 'rejected') return Response.json({ ok: false, error_code: 403, description: 'private-error' }, { status: 403 });
          result = outcome === 'missing' ? {} : { message_id: 123, chat: { id: outcome === 'wrong-chat' ? 99 : 42 } };
        }
        if (method === 'getMyCommands') result = [];
        return Response.json({ ok: true, result });
      };
    `);
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const invoke = (args: string[]) => spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, ...args], {
      cwd: temp.dir, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: home, CODEX_HOME: join(temp.dir, 'codex') },
    });
    const setup = ['setup', '--scope', 'all', '--codex-bin', process.execPath];
    const run = invoke(setup);
    assert.ifError(run.error);
    const output = run.stdout + run.stderr;
    assert.doesNotMatch(output, /synthetic-only-|private-error/u);
    const calls = readFileSync(trace, 'utf8').trim().split('\n');
    if (['conflict','expired','taken','invalid-updates','limit-preflight','cancel-pair'].includes(outcome)) {
      assert.equal(existsSync(join(home, 'config.json')), false);
      assert.equal(existsSync(join(home, 'bot.token')), false);
      if (outcome === 'limit-preflight') {
        const retry = invoke(setup);
        assert.equal(retry.status, 1);
        assert.match(retry.stderr, /wait/iu);
        assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), calls);
      }
    } else if (outcome !== 'save-failed') {
      assert.equal(readConfig(home).ownerId, 42);
      assert.equal(existsSync(join(home, 'bot.token')), true);
      const saved = readConfig(home);
      assert.equal(saved.botId, 12345);
      assert.equal(saved.botSetup?.pairingUpdateId, outcome === 'fresh' ? 5 : 1);
      assert.equal(saved.botSetup?.pending, outcome === 'cancel-settings' || outcome === 'limit-settings');
      if (outcome.startsWith('limit-')) {
        assert.ok((saved.botSetup?.retryAt ?? 0) > Date.now());
        const retry = invoke(['bot', 'configure']);
        assert.equal(retry.status, 1);
        assert.match(retry.stderr, /wait/iu);
        assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n'), calls);
      }
      if (outcome === 'cancel-settings') {
        const retry = invoke(['bot', 'configure']);
        assert.equal(retry.status, 0, retry.stderr);
        const next = readFileSync(trace, 'utf8').trim().split('\n').slice(calls.length);
        assert.equal(next.includes('getUpdates'), false);
        assert.equal(next.includes('sendMessage'), false);
        assert.equal(next.filter(method => method === 'setMySettings').length, 1);
        assert.equal(readConfig(home).botSetup?.pending, false);
      }
    }
    return { exit: run.status, output, calls };
  } finally { temp.close(); }
}

test('the installer can stop before consuming another bot’s updates', () => {
  const result = runSetup('cancel-pair');
  assert.equal(result.exit, 1);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
});

test('before pairing the installer remembers 429 without keeping a token or account', () => {
  assert.deepEqual(runSetup('limit-preflight').calls, ['getMe']);
});

for (const outcome of ['menu-401', 'welcome-401'] as const) test(`a lost credential is reported on ${outcome}`, () => {
  const result = runSetup(outcome);
  assert.equal(result.exit, 1);
  assert.match(result.output, /rejected this bot token/iu);
});

for (const outcome of ['conflict', 'expired', 'taken', 'invalid-updates'] as const) test(`pairing stops before writes on ${outcome}`, () => {
  const result = runSetup(outcome);
  assert.equal(result.exit, 1);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo', 'getUpdates']);
});

for (const outcome of ['limit-settings', 'limit-menu', 'limit-welcome'] as const) test(`setup respects retry_after across restart on ${outcome}`, () => {
  const result = runSetup(outcome);
  assert.equal(result.exit, 1);
  assert.equal(result.calls.at(-1), { 'limit-settings': 'setMySettings', 'limit-menu': 'setMyCommands', 'limit-welcome': 'sendMessage' }[outcome]);
});

test('a later explicit configure repairs an unconfirmed setup without polling or greeting again', () => {
  const result = runSetup('cancel-settings');
  assert.equal(result.exit, 1);
  assert.match(result.output, /bot configure/u);
  assert.ok(!result.calls.includes('sendMessage'));
});

test('a fresh bot can pair before enabling topics, and only the paired installation changes its profile', () => {
  const result = runSetup('fresh');
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /https:\/\/t\.me\/test_bot\?start=[a-f0-9]{24}/u);
  assert.match(result.output, /Restrict Bot Usage/u);
  const index = result.calls.indexOf('setMySettings');
  assert.deepEqual(result.calls.slice(0, index), ['getMe', 'getWebhookInfo', 'getUpdates', 'getMe', 'getWebhookInfo']);
  assert.deepEqual(JSON.parse(result.calls[index + 1]!), { has_topics_enabled: true, allows_users_to_create_topics: false,
    can_join_groups: false, has_topic_sidebar: false });
  assert.equal(result.calls[index + 2], 'getMe');
  assert.equal(result.calls.filter(method => method === 'setMySettings').length, 1);
});

test('setup reports local pairing independently of an unconfirmed greeting and never retries it', () => {
  for (const outcome of ['timeout', 'rejected', 'missing', 'wrong-chat'] as const) {
    const result = runSetup(outcome);
    assert.equal(result.exit, 1, result.output);
    assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo', 'getUpdates', 'getMe', 'getWebhookInfo',
      'getMyCommands', 'setMyCommands', 'getMyCommands', 'setMyCommands', 'sendMessage']);
    assert.match(result.output, /Pairing saved locally/u);
    assert.match(result.output, /npm start -- doctor[\s\S]+npm start/u);
    assert.match(result.output, /welcome message.*not confirmed/u);
    assert.doesNotMatch(result.output, /Telegram confirmed/u);
  }
});

test('setup confirms the welcome receipt and continues to sync owner commands', () => {
  const result = runSetup('confirmed');
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Pairing saved locally[\s\S]+npm start -- doctor[\s\S]+npm start/u);
  assert.match(result.output, /Telegram confirmed/u);
  assert.equal(result.calls.filter(method => method === 'sendMessage').length, 1);
  assert.ok(result.calls.includes('setMyCommands'));
});

test('setup never reports pairing or sends a welcome message when the local save fails', () => {
  const result = runSetup('save-failed');
  assert.equal(result.exit, 1, result.output);
  assert.doesNotMatch(result.output, /Pairing saved locally|Telegram confirmed/u);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo', 'getUpdates']);
});
