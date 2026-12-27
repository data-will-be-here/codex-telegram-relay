import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readConfig } from '../src/config.js';
import { temporary } from './helpers.js';
import { acquireRelayLock } from '../src/relay-lock.js';

function configure(mode: 'wrong' | 'confirm' | 'locked' | 'replaced' | 'headless') {
  const temp = temporary();
  const home = join(temp.dir, 'private');
  mkdirSync(home, { mode: 0o700 });
  const token = '12345:' + 'synthetic-only-'.repeat(2);
  const trace = join(temp.dir, 'calls');
  const config = JSON.stringify({ version: 1, ownerId: 42, roots: [temp.dir], codexBinary: process.execPath,
    ...(mode === 'replaced' ? { botId: 12346 } : {}) });
  const release = mode === 'locked' ? acquireRelayLock(home) : undefined;
  try {
    writeFileSync(join(home, 'config.json'), config, { mode: 0o600 });
    writeFileSync(join(home, 'bot.token'), token, { mode: 0o600 });
    const fixture = join(temp.dir, 'fixture.mjs');
    writeFileSync(fixture, `
      import { appendFileSync } from 'node:fs';
      if (${mode !== 'headless'}) {
        Object.defineProperty(process.stdin, 'isTTY', { value: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true });
        process.stdin.setRawMode = () => {};
      }
      const bot = { id: 12345, is_bot: true, username: 'dedicated_bot', has_topics_enabled: true, allows_users_to_create_topics: true };
      globalThis.fetch = async (url, options) => {
        const method = new URL(url).pathname.split('/').at(-1);
        appendFileSync(${JSON.stringify(trace)}, method + '\\n');
        if (method === 'setMySettings') Object.assign(bot, JSON.parse(options.body));
        const result = method === 'getMe' ? bot : method === 'getWebhookInfo' ? {url:''} : method === 'getMyCommands' ? [] : true;
        return Response.json({ok:true,result});
      };
    `);
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(fixture).href, cli, 'bot', 'configure'], {
      env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: home }, cwd: temp.dir, encoding: 'utf8',
      windowsHide: true, input: mode === 'wrong' ? '42\n' : '12345\n', timeout: 30_000,
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /synthetic-only/u);
    assert.equal(existsSync(join(home, 'state.sqlite')), false);
    assert.equal(readFileSync(join(home, 'bot.token'), 'utf8'), token);
    const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [];
    if (mode !== 'confirm') {
      assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), config);
      assert.equal(result.status, 1, output);
      assert.deepEqual(calls, mode === 'locked' ? [] : mode === 'replaced' ? ['getMe'] : ['getMe', 'getWebhookInfo']);
    } else {
      assert.equal(result.status, 0, output);
      const saved = readConfig(home);
      assert.equal(saved.botId, 12345);
      assert.equal(saved.ownerId, 42);
      assert.equal(saved.botSetup?.pending, false);
      assert.deepEqual(calls.filter(c => !c.endsWith('MyCommands')), ['getMe', 'getWebhookInfo', 'getMe', 'getWebhookInfo', 'setMySettings', 'getMe']);
    }
  } finally { release?.(); temp.close(); }
}

for (const mode of ['wrong', 'confirm', 'locked', 'replaced', 'headless'] as const) {
  test(`bot configure protects the original pairing on a legacy installation (${mode})`, () => configure(mode));
}
