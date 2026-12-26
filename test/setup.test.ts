import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readConfig } from '../src/config.js';
import { temporary } from './helpers.js';

type Greeting = 'confirmed' | 'timeout' | 'rejected' | 'missing' | 'wrong-chat' | 'save-failed';

function runSetup(outcome: Greeting) {
  const temp = temporary();
  try {
    const home = join(temp.dir, 'private');
    const trace = join(temp.dir, 'calls.txt');
    const preload = join(temp.dir, 'setup-fixture.mjs');
    writeFileSync(join(temp.dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(temp.dir, 'app-server'), `import ${JSON.stringify(new URL('../../test/fake-proxy.mjs', import.meta.url).href)};`);
    writeFileSync(preload, `
      import { appendFileSync, mkdirSync } from 'node:fs';
      const outcome = ${JSON.stringify(outcome)};
      const input = process.stdin;
      Object.defineProperty(input, 'isTTY', { value: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true });
      input.setRawMode = on => {
        if (on) queueMicrotask(() => {
          input.emit('keypress', '12345:' + 'synthetic-only-'.repeat(2), {});
          input.emit('keypress', '\\r', { name: 'return' });
        });
      };
      let challenge;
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
        if (method === 'getMe') result = { is_bot: true, has_topics_enabled: true, username: 'test_bot' };
        if (method === 'getWebhookInfo') result = { url: '' };
        if (method === 'getUpdates') {
          if (!challenge) throw new Error('Missing local pairing challenge.');
          if (outcome === 'save-failed') mkdirSync(${JSON.stringify(join(home, 'config.json'))}, { recursive: true });
          result = [{ update_id: 1, message: { chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: false }, text: challenge } }];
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
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, cli, 'setup', '--scope', 'all', '--codex-bin', process.execPath], {
      cwd: temp.dir, encoding: 'utf8', windowsHide: true, timeout: 30_000,
      env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: home, CODEX_HOME: join(temp.dir, 'codex') },
    });
    assert.ifError(run.error);
    const output = run.stdout + run.stderr;
    assert.doesNotMatch(output, /synthetic-only-|private-error/u);
    const calls = readFileSync(trace, 'utf8').trim().split('\n');
    if (outcome !== 'save-failed') {
      assert.equal(readConfig(home).ownerId, 42);
      assert.equal(existsSync(join(home, 'bot.token')), true);
    }
    return { exit: run.status, output, calls };
  } finally { temp.close(); }
}

test('setup reports local pairing independently of an unconfirmed greeting and never retries it', () => {
  for (const outcome of ['timeout', 'rejected', 'missing', 'wrong-chat'] as const) {
    const result = runSetup(outcome);
    assert.equal(result.exit, 1, result.output);
    assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo', 'getUpdates', 'sendMessage']);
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
