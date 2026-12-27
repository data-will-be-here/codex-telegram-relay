import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { temporary } from './helpers.js';

interface Scenario {
  args?: string[];
  discovery?: 'unavailable' | 'overflow';
  missingCodex?: boolean;
  badToken?: boolean;
  badConfig?: boolean;
  rejectBot?: boolean;
  botId?: number;
  pending?: boolean;
  bot?: Record<string, unknown>;
  webhook?: unknown;
  state?: 'legacy' | 'stored' | 'expired' | 'corrupt';
}

function diagnose(options: Scenario = {}) {
  const temp = temporary();
  try {
    const home = join(temp.dir, 'private'); mkdirSync(home, { mode: 0o700 });
    const trace = join(temp.dir, 'calls');
    writeFileSync(join(temp.dir, 'package.json'), '{"type":"module"}');
    const proxy = pathToFileURL(resolve('test/fake-proxy.mjs'));
    if (options.discovery) proxy.searchParams.set('discovery', options.discovery);
    writeFileSync(join(temp.dir, 'app-server'), `await import(${JSON.stringify(proxy.href)});`);
    const config = options.badConfig ? 'PRIVATE_CONFIG_MARKER' : JSON.stringify({ version: 1, ownerId: 987654321, botId: options.botId,
      botSetup: options.pending === undefined ? undefined : { version: 1, pending: options.pending },
      roots: [temp.dir], codexSelection: { mode: 'fixed' },
      codexBinary: options.missingCodex ? join(temp.dir, 'missing.exe') : process.execPath });
    const token = options.badToken ? 'INVALID_PRIVATE_TOKEN' : '123456789:synthetic-test-token-no-external-access';
    writeFileSync(join(home, 'config.json'), config, { mode: 0o600 });
    writeFileSync(join(home, 'bot.token'), token, { mode: 0o600 });
    const file = join(home, 'state.sqlite');
    if (options.state === 'legacy') {
      const db = new DatabaseSync(file);
      try {
        db.exec(`PRAGMA journal_mode=WAL;
          CREATE TABLE incoming(status TEXT); INSERT INTO incoming VALUES ('uncertain'),('dispatching');
          CREATE TABLE outbox(status TEXT); INSERT INTO outbox VALUES ('pending'),('deferred'),('sent'),('sending');
          CREATE TABLE file_jobs(status TEXT); INSERT INTO file_jobs VALUES ('uncertain'),('preparing'),('sending');`);
      } finally { db.close(); }
    } else if (options.state === 'stored' || options.state === 'expired') {
      const db = new DatabaseSync(file);
      const now = Date.now();
      try {
        db.exec(`PRAGMA journal_mode=WAL;
          CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
          INSERT INTO settings VALUES ('deliveryRetry/987654321', '${options.state === 'expired' ? now - 1 : now + 120_000}'),
            ('deliveryRetry/876543210', '${now + 600_000}');
          CREATE TABLE incoming(status TEXT);
          INSERT INTO incoming VALUES ('not_sent'), ('not_sent'), ('rejected'), ('uncertain'), ('checking'), ('dispatching'), ('done');
          CREATE TABLE outbox(status TEXT, at INTEGER);
          INSERT INTO outbox VALUES ('sent', 1), ('deferred', ${now - 125 * 60_000}), ('held', ${now - 30_000});
          CREATE TABLE pending_finals(turnId TEXT); INSERT INTO pending_finals VALUES ('PRIVATE_TURN');
          CREATE TABLE file_jobs(status TEXT, at INTEGER);
          INSERT INTO file_jobs VALUES ('uncertain', 1), ('preparing', ${now - 5 * 60_000});
          CREATE TABLE widget_answers(text TEXT); INSERT INTO widget_answers VALUES ('PRIVATE_é');
          CREATE TABLE new_sessions(status TEXT, payload TEXT); INSERT INTO new_sessions VALUES ('failed', '{"id":"PRIVATE_SESSION"}');
          CREATE TABLE topic_rename_menus(closed INTEGER); INSERT INTO topic_rename_menus VALUES (1), (0);`);
      } finally { db.close(); }
    } else if (options.state === 'corrupt') writeFileSync(file, 'PRIVATE_DB_MARKER');
    const files = readdirSync(home).sort();
    const before = options.state && readFileSync(file);
    const bot = { id: 123456789, is_bot: true, username: 'private_bot', has_topics_enabled: true,
      allows_users_to_create_topics: false, can_join_groups: false, has_topic_sidebar: false, ...options.bot };
    const preload = join(temp.dir, 'telegram.mjs');
    writeFileSync(preload, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async input => {
  const method = new URL(String(input)).pathname.split('/').at(-1);
  appendFileSync(${JSON.stringify(trace)}, method + '\\n');
  if (${!!options.rejectBot} && method === 'getMe') return Response.json({ ok: false, error_code: 401, description: 'PRIVATE_REMOTE_ERROR' }, { status: 401 });
  const result = method === 'getMe' ? ${JSON.stringify(bot)} : { url: ${JSON.stringify(options.webhook ?? '')} };
  return Response.json({ ok: true, result });
};`);
    const child = spawnSync(process.execPath, ['--no-warnings', '--import', pathToFileURL(preload).href, resolve('dist/src/cli.js'), 'doctor', ...(options.args ?? [])],
      { cwd: temp.dir, encoding: 'utf8', windowsHide: true, timeout: 20_000, env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: home } });
    if (child.error) throw child.error;
    const output = child.stdout + child.stderr;
    assert.ok(!output.includes(token));
    assert.deepEqual(readdirSync(home).sort(), files);
    if (before) assert.deepEqual(readFileSync(file), before);
    assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), config);
    assert.equal(readFileSync(join(home, 'bot.token'), 'utf8'), token);
    return { exit: child.status, output, dir: temp.dir, calls: existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').sort() : [] };
  } finally { temp.close(); }
}

test('doctor checks Bot API and webhook even when the fixed Codex binary is missing', () => {
  const result = diagnose({ missingCodex: true });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Codex.*FAILED/u);
  assert.match(result.output, /Bot API: OK/u);
  assert.match(result.output, /Webhook: OK/u);
});

test('doctor rejects a different bot without disclosing either identity and still checks the webhook and Codex', () => {
  const result = diagnose({ args: ['--redact'], botId: 123456789, bot: { id: 234567890 } });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Bot identity: FAILED.*different bot/u);
  assert.match(result.output, /Webhook: OK/u);
  assert.match(result.output, /Native shared-daemon connection: OK/u);
  assert.doesNotMatch(result.output, /123456789|234567890|987654321|private_bot/u);
});

test('doctor verifies the relay profile without polling, changing settings or assuming access restrictions', () => {
  const result = diagnose({ args: ['--redact'], botId: 123456789, pending: false });
  assert.equal(result.exit, 0, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Bot identity: OK/u);
  assert.match(result.output, /Private topics: OK.*enabled/u);
  assert.match(result.output, /User topic creation and deletion: OK.*disabled/u);
  assert.match(result.output, /Joining groups: OK.*disabled/u);
  assert.match(result.output, /Topic sidebar: OK.*disabled/u);
  assert.match(result.output, /not verifiable with this bot token.*Restrict Bot Usage.*exceptions list.*@BotFather/u);
  assert.doesNotMatch(result.output, /WARNING|FAILED|123456789|987654321|private_bot/u);
});

test('doctor reports incomplete setup even when Telegram already shows the intended settings', () => {
  const result = diagnose({ botId: 123456789, pending: true });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Bot setup: FAILED.*pending/u);
  assert.match(result.output, /npm start -- bot configure/u);
  assert.match(result.output, /Private topics: OK/u);
  assert.match(result.output, /Webhook: OK/u);
});

test('doctor treats missing and differing settings as warnings for legacy profiles with private topics', () => {
  const result = diagnose({ bot: { allows_users_to_create_topics: true, can_join_groups: true, has_topic_sidebar: undefined } });
  assert.equal(result.exit, 0, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Bot identity: WARNING.*no saved bot ID/u);
  assert.match(result.output, /User topic creation and deletion: WARNING.*enabled/u);
  assert.match(result.output, /Joining groups: WARNING.*enabled/u);
  assert.match(result.output, /Topic sidebar: WARNING.*unverified/u);
});

for (const allowed of [true, undefined]) test(`doctor requires a verified topic restriction for the relay profile (reported ${allowed})`, () => {
  const result = diagnose({ botId: 123456789, pending: false, bot: { allows_users_to_create_topics: allowed } });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /User topic creation and deletion: FAILED/u);
  assert.match(result.output, /npm start -- bot configure/u);
});

test('doctor only warns about groups and sidebar settings for the relay profile', () => {
  const result = diagnose({ botId: 123456789, pending: false, bot: { can_join_groups: undefined, has_topic_sidebar: true } });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Joining groups: WARNING.*unverified/u);
  assert.match(result.output, /Topic sidebar: WARNING.*enabled/u);
});

for (const enabled of [false, undefined]) test(`doctor requires verified private topics on a legacy installation (reported ${enabled})`, () => {
  const result = diagnose({ bot: { has_topics_enabled: enabled } });
  assert.equal(result.exit, 1, result.output);
  assert.match(result.output, enabled === false ? /Private topics: FAILED.*disabled/u : /Private topics: FAILED.*unverified/u);
  assert.match(result.output, /npm start -- bot configure/u);
});

test('doctor rejects malformed bot and webhook responses independently and hides their contents', () => {
  const result = diagnose({ args: ['--redact'], bot: { id: 'PRIVATE_INVALID_ID' }, webhook: { url: 'PRIVATE_URL' } });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Bot API: FAILED.*getMe/u);
  assert.match(result.output, /Webhook: FAILED.*getWebhookInfo/u);
  assert.doesNotMatch(result.output, /PRIVATE_|private_bot/u);
});

test('doctor verifies Codex and reports pending setup with an invalid local token, skipping unauthorized API calls', () => {
  const result = diagnose({ badToken: true, botId: 123456789, pending: true });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, []);
  assert.match(result.output, /Bot setup: FAILED.*pending/u);
  assert.match(result.output, /Native shared-daemon connection: OK/u);
  assert.match(result.output, /Bot API: (?:FAILED|not checked).*token/iu);
});

test('doctor reports separate bot and webhook failures without disclosing remote responses', () => {
  const result = diagnose({ rejectBot: true, webhook: 'https://private.example/SECRET' });
  assert.equal(result.exit, 1, result.output);
  assert.deepEqual(result.calls, ['getMe', 'getWebhookInfo']);
  assert.match(result.output, /Native shared-daemon connection: OK/u);
  assert.match(result.output, /Bot API: FAILED.*authorization/u);
  assert.match(result.output, /Webhook: FAILED.*configured/u);
  assert.doesNotMatch(result.output, /private\.example|SECRET|PRIVATE_REMOTE_ERROR/u);
});

test('doctor --redact keeps diagnostic counts but omits session details, paths and bot identity', () => {
  const result = diagnose({ args: ['--redact'] });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Loaded interactive sessions: 2/u);
  assert.match(result.output, /Bot API: OK/u);
  assert.doesNotMatch(result.output, /Executable:|private_bot|987654321|\[eligible\]|\bidle\b/u);
  assert.ok(!result.output.includes(result.dir) && !result.output.includes(process.execPath));
});

test('an invalid configuration cannot expose local data via a parser error or trigger guessed credentials', () => {
  const result = diagnose({ badConfig: true, args: ['--redact'] });
  assert.equal(result.exit, 1, result.output);
  assert.match(result.output, /Configuration: FAILED/u);
  assert.doesNotMatch(result.output, /PRIVATE_|private_bot/u);
  assert.deepEqual(result.calls, []);
});

test('doctor reads a pre-upgrade queue without migrating it or changing its receipts', () => {
  const result = diagnose({ state: 'legacy', args: ['--redact'] });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Messages: 2 pending, 1 uncertain/u);
  assert.match(result.output, /Files: 1 pending, 1 uncertain/u);
  assert.match(result.output, /In progress or interrupted: 3/u);
  assert.match(result.output, /[Cc]heck Telegram and Codex before retrying/u);
  assert.match(result.output, /Outbox: 4 rows, oldest pending unavailable/u);
  assert.match(result.output, /File jobs: 3 rows, oldest pending unavailable/u);
});

test('doctor --redact reports only storage aggregates, pending ages and incoming outcomes', () => {
  const result = diagnose({ state: 'stored', args: ['--redact'] });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /SQLite: [1-9]\d* bytes, WAL: 0 bytes/u);
  assert.match(result.output, /Incoming: 2 not_sent, 1 rejected, 1 uncertain/u);
  assert.match(result.output, /In progress or interrupted: 2/u);
  assert.match(result.output, /Messages: 3 pending, 1 uncertain/u);
  assert.match(result.output, /Outbox: 3 rows, oldest pending 2h/u);
  assert.match(result.output, /Pending finals without timestamps: 1/u);
  assert.match(result.output, /File jobs: 2 rows, oldest pending 5m/u);
  assert.match(result.output, /Cached replies: 1 \(10 text bytes\)/u);
  assert.match(result.output, /Session creation records: 1, closed rename menus: 1/u);
  const pause = /Delivery paused: (\d+) seconds remaining/u.exec(result.output);
  assert.ok(pause && Number(pause[1]) > 0 && Number(pause[1]) <= 120);
  assert.doesNotMatch(result.output, /PRIVATE_|private_bot|987654321|876543210/u);
  assert.ok(!result.output.includes(result.dir));
});

test('doctor omits expired delivery pauses and pauses belonging to a different owner', () => {
  const result = diagnose({ state: 'expired', args: ['--redact'] });
  assert.equal(result.exit, 0, result.output);
  assert.doesNotMatch(result.output, /Delivery paused:|987654321|876543210/u);
});

test('doctor still checks both services when queue totals cannot be read', () => {
  const result = diagnose({ state: 'corrupt' });
  assert.equal(result.exit, 1, result.output);
  assert.match(result.output, /Queues: unavailable/u);
  assert.match(result.output, /Native shared-daemon connection: OK/u);
  assert.match(result.output, /Bot API: OK/u);
  assert.doesNotMatch(result.output, /PRIVATE_DB_MARKER|0 pending|SQLite:|Outbox:/u);
});

test('doctor --redact warns about unreadable metadata and counts the remaining session', () => {
  const result = diagnose({ args: ['--redact'], discovery: 'unavailable' });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Loaded interactive sessions: 1\b/u);
  assert.match(result.output, /Session metadata unavailable: 1\b/u);
  assert.doesNotMatch(result.output, /PRIVATE_|Discovery limit:/u);
});

test('doctor --redact reports the discovery limit when 65 interactive sessions are loaded', () => {
  const result = diagnose({ args: ['--redact'], discovery: 'overflow' });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Loaded interactive sessions: 64\b/u);
  assert.match(result.output, /Discovery limit: showing the first 64\b/u);
  assert.doesNotMatch(result.output, /PRIVATE_|Session metadata unavailable: [1-9]/u);
});
