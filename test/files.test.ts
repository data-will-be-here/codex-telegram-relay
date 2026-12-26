import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RpcError } from '../src/codex.js';
import { Files, MAX_EXPORT_BYTES } from '../src/files.js';
import { readConfig, type Config } from '../src/config.js';
import { TelegramClient, TelegramError } from '../src/telegram.js';
import { fixture } from './helpers.js';
import { type Json, type Telegram } from '../src/types.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

async function setup() {
  const f = await fixture();
  const home = f.state.home;
  const config: Config = { version: 1, ownerId: 42, roots: [f.projectA, f.projectB], codexBinary: process.execPath, outgoingFiles: true };
  const save = (): void => writeFileSync(join(home, 'config.json'), JSON.stringify(config), { mode: 0o600 });
  save();
  const files = new Files(home); files.startWorker(42, f.state.deliveryLimit);
  const path = join(f.projectA, 'demo.txt'); writeFileSync(path, 'synthetic demo');
  const calls: { method: string; params: Json; name: string; bytes: Buffer }[] = [];
  const telegram: Telegram = {
    call: (...args) => f.telegram.call(...args),
    upload: async (method, params, file) => {
      calls.push({ method, params, ...file });
      return { message_id: 900, chat: { id: params.chat_id }, message_thread_id: params.message_thread_id };
    },
  };
  const flush = (adapter = telegram, signal = new AbortController().signal) => files.flushOne(adapter, binding => f.bridge.allowsFile(binding), signal);
  return { ...f, home, config, save, files, path, calls, messages: f.telegram, telegram, flush, close: () => { files.close(); f.close(); } };
}

test('owned scratch export works in selected scope and cannot export a neighboring conversation', async () => {
  const f = await setup();
  try {
    const root = join(f.dir, 'conversations'); const cwd = join(root, 'operation'); const neighbor = join(root, 'other');
    mkdirSync(cwd, { recursive: true }); mkdirSync(neighbor);
    f.config.newSessions = { projects: [], scratchRoot: root }; f.bridge.config.newSessions = f.config.newSessions; f.save();
    f.state.createNewSession({ id: 'operation', status: 'ready', kind: 'scratch', root, cwd, threadId: 'scratch-thread',
      topicId: null, menuKey: 'notice/menu', token: 'token', expires: 0, choices: [], page: 0 });
    f.state.bind('scratch-thread', 777, cwd, 'No project');
    f.codex.sessions.push({ id: 'scratch-thread', cwd, name: 'Research', status: 'idle' }); await f.bridge.discover();
    const own = join(cwd, 'report.md'); const foreign = join(neighbor, 'report.md');
    writeFileSync(own, 'own report'); writeFileSync(foreign, 'neighbor report');
    assert.throws(() => f.files.enqueue({ path: foreign, session: 'scratch-thread' }, cwd, ''), /outside|project/iu);
    const receipt = f.files.enqueue({ path: own, session: 'scratch-thread' }, cwd, '');
    assert.equal(await f.flush(), true); assert.equal(f.files.status(receipt.id).status, 'sent');
    assert.match(String(f.calls[0]!.params.caption), /^» No project • Research/u);
    assert.equal(f.calls[0]!.params.message_thread_id, 777);
  } finally { f.close(); }
});

test('legacy file producers use the same automatic scratch root as the relay without saved creation settings', async () => {
  const f = await setup();
  try {
    const root = readConfig(f.home).newSessions!.scratchRoot!; const cwd = join(root, 'automatic-operation');
    mkdirSync(cwd, { recursive: true });
    f.state.createNewSession({ id: 'automatic-operation', status: 'ready', kind: 'scratch', root, cwd, threadId: 'automatic-thread',
      topicId: null, menuKey: 'notice/menu', token: 'token', expires: 0, choices: [], page: 0 });
    f.state.bind('automatic-thread', 778, cwd, 'No project');
    f.codex.sessions.push({ id: 'automatic-thread', cwd, name: 'Automatic', status: 'idle' }); await f.bridge.discover();
    const report = join(cwd, 'report.md'); writeFileSync(report, 'automatic report');
    const receipt = f.files.enqueue({ path: report, session: 'automatic-thread' }, cwd, '');
    assert.equal(await f.flush(), true); assert.equal(f.files.status(receipt.id).status, 'sent');
    assert.equal(JSON.parse(readFileSync(join(f.home, 'config.json'), 'utf8')).newSessions, undefined);
  } finally { f.close(); }
});

test('export producer runs in another process alongside singleton State, without a bot token', async () => {
  const f = await setup();
  try {
    const run = spawnSync(process.execPath, [cli, 'send-file', f.path, '--session', 'thread-a', '--no-wait'], {
      encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: f.home, CODEX_THREAD_ID: 'thread-b' },
    });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.status, 'pending'); assert.equal(result.session, 'thread-a');
    assert.equal(await f.flush(), true);
    assert.equal(f.files.status(result.id).status, 'sent');
    assert.equal(f.calls[0]!.params.chat_id, 42); assert.equal(f.calls[0]!.params.message_thread_id, 101);
    assert.equal(f.calls[0]!.bytes.toString(), 'synthetic demo');
    assert.match(String(f.calls[0]!.params.caption), /project-a/u);
    assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
  } finally { f.close(); }
});

test('export captions keep the task name saved when the file was queued', async () => {
  const f = await setup();
  try {
    f.codex.sessions[0]!.name = 'File task'; await f.bridge.discover();
    f.files.enqueue({ path: f.path, session: 'thread-a' }, f.projectA, '');
    f.codex.sessions[0]!.name = 'Renamed task'; await f.bridge.discover();
    await f.flush();
    assert.match(String(f.calls[0]!.params.caption), /^» project-a • File task\n\n/u);
  } finally { f.close(); }
});

test('exports default off and local preferences need no credential or Codex executable', async () => {
  const f = await setup();
  try {
    delete f.config.outgoingFiles; f.save();
    assert.equal(readConfig(f.home).outgoingFiles, undefined);
    assert.throws(() => f.files.enqueue({ path: f.path }, f.projectA, ''), /disabled/u);
    const run = spawnSync(process.execPath, [cli, 'files', 'enable'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: f.home } });
    assert.equal(run.status, 0, run.stderr); assert.equal(readConfig(f.home).outgoingFiles, true);
    assert.equal(f.files.enqueue({ path: f.path }, f.projectA, '').status, 'pending');
  } finally { f.close(); }
});

test('concurrent producer processes and cleanup preserve every reserved snapshot', async () => {
  const f = await setup(); let running = true;
  const pump = (async () => { while (running) { await f.flush(); await new Promise(done => setTimeout(done, 5)); } })();
  try {
    const code = `import { Files } from ${JSON.stringify(new URL('../src/files.js', import.meta.url).href)};
      const files = new Files(process.argv[1]);
      const results = [];
      try { for (let i=0;i<3;i++) results.push(files.enqueue({path:process.argv[2],session:'thread-a',requestId:process.argv[3]+'-'+i})); }
      finally { files.close(); }
      console.log(JSON.stringify(results));`;
    const batches = await Promise.all(Array.from({ length: 4 }, (_, index) => new Promise<{ id: string }[]>((done, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.home, f.path, `parallel-${index}`], { windowsHide: true });
      let output = ''; let errors = '';
      child.stdout.on('data', data => { output += String(data); }); child.stderr.on('data', data => { errors += String(data); });
      child.once('error', reject);
      child.once('close', status => { if (status === 0) done(JSON.parse(output)); else reject(new Error(errors)); });
    })));
    running = false; await pump;
    while (await f.flush()) { /* Complete any remaining requests. */ }
    for (const result of batches.flat()) assert.equal(f.files.status(result.id).status, 'sent');
    assert.equal(f.calls.length, 12); assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
  } finally { running = false; await pump; f.close(); }
});

test('changing the installation owner before queueing requires a new relay generation', async () => {
  const f = await setup();
  try {
    f.config.ownerId = 43; f.save();
    assert.throws(() => f.files.enqueue({ path: f.path, session: 'thread-a' }), /Restart/u);
    assert.equal(await f.flush(), false); assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('an unexpected upload receipt remains uncertain, visible in status, without replay', async () => {
  const f = await setup();
  try {
    const result = f.files.enqueue({ path: f.path, session: 'thread-a' });
    await f.flush({ ...f.telegram, upload: async () => ({ message_id: 99, chat: { id: 7 }, message_thread_id: 101 }) });
    assert.equal(f.files.status(result.id).status, 'uncertain'); assert.equal(f.state.uncertainCount(), 1);
    assert.equal(await f.flush(), false);
  } finally { f.close(); }
});

test('session selection fails closed for ambiguous projects and honors explicit session over environment', async () => {
  const f = await setup();
  try {
    f.state.bind('thread-another', 103, f.projectA, 'Another');
    assert.throws(() => f.files.enqueue({ path: f.path }, f.projectA, ''), /exactly one/u);
    assert.throws(() => f.files.enqueue({ path: f.path, session: 'thread-' }, f.projectA, ''), /exactly one/u);
    const result = f.files.enqueue({ path: f.path, session: 'thread-a' }, f.projectA, 'thread-b');
    assert.equal(result.session, 'thread-a');
  } finally { f.close(); }
});

test('reject outside-project paths, relay private files, hard links, oversize and empty files', async () => {
  const f = await setup();
  try {
    const outside = join(f.projectB, 'other.txt'); writeFileSync(outside, 'synthetic');
    assert.throws(() => f.files.enqueue({ path: outside, session: 'thread-a' }), /inside this session/u);
    const hard = join(f.projectA, 'hard.txt'); linkSync(f.path, hard);
    assert.throws(() => f.files.enqueue({ path: hard, session: 'thread-a' }), /without links/u);
    const huge = join(f.projectA, 'large.bin'); writeFileSync(huge, ''); truncateSync(huge, MAX_EXPORT_BYTES + 1);
    assert.throws(() => f.files.enqueue({ path: huge, session: 'thread-a' }), /49,000,000/u);
    const empty = join(f.projectA, 'empty.bin'); writeFileSync(empty, '');
    assert.throws(() => f.files.enqueue({ path: empty, session: 'thread-a' }), /nonempty/u);
    f.state.bind('thread-home', 104, f.dir, 'Parent');
    f.config.roots.push(f.dir); f.save();
    assert.throws(() => f.files.enqueue({ path: join(f.home, 'config.json'), session: 'thread-home' }), /outside relay private/u);
    assert.throws(() => f.files.enqueue({ path: f.path + '\x00', session: 'thread-a' }), /Invalid export path/u);
    if (process.platform === 'win32') assert.throws(() => f.files.enqueue({ path: f.path + ':stream', session: 'thread-a' }), /alternate streams/u);
  } finally { f.close(); }
});

test('directory junctions and symlinks cannot export another project', async () => {
  const f = await setup();
  try {
    const outside = join(f.projectB, 'other.txt'); writeFileSync(outside, 'synthetic');
    const link = join(f.projectA, 'link'); symlinkSync(f.projectB, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => f.files.enqueue({ path: join(link, 'other.txt'), session: 'thread-a' }), /links/u);
  } finally { f.close(); }
});

test('queued bytes remain stable after source mutation and repeated requests deduplicate', async () => {
  const f = await setup();
  try {
    const request = { path: f.path, session: 'thread-a', requestId: 'stable-request' };
    const first = f.files.enqueue(request);
    assert.equal(f.files.enqueue(request).id, first.id);
    writeFileSync(f.path, 'changed source');
    assert.throws(() => f.files.enqueue(request), /different content/u);
    await f.flush();
    assert.equal(f.calls[0]!.bytes.toString(), 'synthetic demo');
    assert.equal(await f.flush(), false); assert.equal(f.calls.length, 1);
    writeFileSync(f.path, 'synthetic demo');
    assert.equal(f.files.enqueue(request).status, 'sent');
  } finally { f.close(); }
});

test('tampered snapshots fail without network effects', async () => {
  const f = await setup();
  try {
    const result = f.files.enqueue({ path: f.path, session: 'thread-a' });
    const name = readdirSync(join(f.home, 'outgoing'))[0]!;
    writeFileSync(join(f.home, 'outgoing', name), 'tampered');
    await f.flush();
    assert.equal(f.files.status(result.id).status, 'rejected'); assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('revoked opt-in, owner changes, ignored, closed and moved sessions cannot upload', async () => {
  for (const change of ['disabled', 'owner', 'ignored', 'closed', 'moved'] as const) {
    const f = await setup();
    try {
      const result = f.files.enqueue({ path: f.path, session: 'thread-a' });
      if (change === 'disabled') f.config.outgoingFiles = false;
      if (change === 'owner') f.config.ownerId = 43;
      if (change === 'ignored') f.config.ignoredThreadIds = ['thread-a'];
      if (change === 'closed') f.codex.sessions = f.codex.sessions.filter(session => session.id !== 'thread-a');
      if (change === 'moved') f.codex.sessions[0]!.cwd = f.projectB;
      f.save(); await f.flush();
      assert.equal(f.calls.length, 0, change);
      if (change !== 'owner') assert.equal(f.files.status(result.id).status, 'rejected');
      else assert.throws(() => f.files.status(result.id), /Unknown/u);
    } finally { f.close(); }
  }
});

test('a temporary Codex outage defers unsent uploads without extending their original expiry', async () => {
  for (const failure of ['list', 'read', 'metadata']) {
    const f = await setup();
    try {
      const current = f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'live-file' });
      const expired = f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'expiring-file' });
      const list = f.codex.list.bind(f.codex); const read = f.codex.read.bind(f.codex);
      if (failure === 'list') f.codex.list = async () => { throw new RpcError('Codex is disconnected.', false); };
      if (failure === 'read') f.codex.read = async () => { throw new RpcError('Metadata timeout.', true); };
      if (failure === 'metadata') {
        f.codex.list = async () => [];
        f.codex.loaded = async () => ['thread-a'];
      }
      await f.flush(); await f.flush();
      assert.equal(await f.flush(), false, 'A failed check must not immediately spin on the same job.');
      assert.equal(f.calls.length, 0);
      assert.equal(f.files.status(current.id).status, 'pending', failure);
      assert.equal(f.files.status(expired.id).status, 'pending', failure);
      f.codex.list = list; f.codex.read = read;
      const db = new DatabaseSync(join(f.home, 'state.sqlite'));
      try {
        db.prepare('UPDATE file_jobs SET at=? WHERE id=?').run(Date.now() - 11 * 60_000, expired.id);
        db.exec('UPDATE file_jobs SET retryAt=0');
      } finally { db.close(); }
      await f.flush();
      assert.equal(f.files.status(expired.id).status, 'rejected');
      assert.equal(f.files.status(current.id).status, 'sent');
      assert.equal(f.calls.length, 1);
    } finally { f.close(); }
  }
});

test('a verified missing native thread and route retirement during a failed check reject unsent files', async () => {
  for (const reason of ['missing', 'retired']) {
    const f = await setup();
    try {
      const request = f.files.enqueue({ path: f.path, session: 'thread-a' });
      f.codex.read = async id => {
        if (reason === 'missing') throw new RpcError(`Codex rejected the request: thread not loaded: ${id}`, false);
        f.state.setSessionArchived(id, true);
        throw new RpcError('Codex is disconnected.', false);
      };
      await f.flush();
      assert.equal(f.calls.length, 0);
      assert.equal(f.files.status(request.id).status, 'rejected');
    } finally { f.close(); }
  }
});

test('a slow file upload leaves the ordinary outbox and questions usable', async () => {
  const f = await setup();
  try {
    f.files.enqueue({ path: f.path, session: 'thread-a' });
    let release!: () => void;
    const hold = new Promise<void>(done => { release = done; });
    const uploading = f.flush({ ...f.telegram, upload: async (...args) => { await hold; return f.telegram.upload!(...args); } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await f.flush(), false, 'Only one active upload');
    f.state.enqueue('test/file-upload', 101, 'Question while uploading?', { inline_keyboard: [[{ text: 'Continue', callback_data: 'test' }]] });
    await f.drain();
    assert.equal(f.calls.length, 0);
    // Native callbacks/text use the independent sender; this message reached it before the file completed.
    assert.equal(f.state.next(), undefined);
    assert.ok(f.messages.sent().some(message => String(message.text).includes('Question while uploading?')));
    release(); await uploading; assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test('unknown outcomes and shutdown aborts stay uncertain and never replay', async () => {
  for (const abort of [false, true]) {
    const f = await setup();
    try {
      const result = f.files.enqueue({ path: f.path, session: 'thread-a' });
      const controller = new AbortController(); let attempts = 0;
      const uploading = f.flush({ ...f.telegram, upload: async (_method, _params, _file, signal) => {
        attempts++;
        if (abort) await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        throw new TelegramError('unknown', 0);
      } }, controller.signal);
      if (abort) { await new Promise(resolve => setImmediate(resolve)); controller.abort(); }
      await uploading;
      assert.equal(f.files.status(result.id).status, 'uncertain');
      assert.equal(f.files.enqueue({ path: f.path, session: 'thread-a' }).status, 'uncertain');
      assert.equal(await f.flush(), false); assert.equal(attempts, 1);
    } finally { f.close(); }
  }
});

test('crash recovery marks sending uncertain, expires old pending and preserves unsent requests', async () => {
  const f = await setup();
  try {
    const sent = f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'crash-job' });
    const expired = f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'expired-job' });
    const pending = f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'pending-job' });
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    db.prepare("UPDATE file_jobs SET status='sending' WHERE id=?").run(sent.id);
    db.prepare('UPDATE file_jobs SET at=? WHERE id=?').run(Date.now() - 11 * 60_000, expired.id); db.close();
    f.files.startWorker(42, f.state.deliveryLimit);
    assert.equal(f.files.status(sent.id).status, 'uncertain'); assert.equal(f.files.status(expired.id).status, 'rejected');
    await f.flush(); assert.equal(f.files.status(pending.id).status, 'sent'); assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test('429 retains an unsent snapshot with a cooldown; 400 rejects and never falls back blindly', async t => {
  const f = await setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const result = f.files.enqueue({ path: f.path, session: 'thread-a' });
    await f.flush({ ...f.telegram, upload: async () => { throw new TelegramError('rate', 429, 60); } });
    assert.equal(f.files.status(result.id).status, 'pending'); assert.equal(await f.flush(), false);
    now += 60_000;
    await f.flush({ ...f.telegram, upload: async () => { throw new TelegramError('bad file', 400); } });
    assert.equal(f.files.status(result.id).status, 'rejected'); assert.equal(await f.flush(), false);
  } finally { f.close(); }
});

function setExport(home: string, action: 'enable' | 'disable'): void {
  const run = spawnSync(process.execPath, [cli, 'files', action], {
    encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: home },
  });
  assert.equal(run.status, 0, run.stderr);
}

test('export preferences report the saved state even when queue cleanup fails', async () => {
  const f = await setup();
  try {
    const request = f.files.enqueue({ path: f.path, session: 'thread-a' });
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    try {
      db.exec("CREATE TRIGGER pause_cleanup BEFORE UPDATE OF status ON file_jobs BEGIN SELECT RAISE(ABORT, 'private queue detail'); END");
      for (const action of ['disable', 'enable']) {
        const run = spawnSync(process.execPath, [cli, 'files', action], {
          encoding: 'utf8', windowsHide: true, env: { ...process.env, CODEX_TELEGRAM_RELAY_HOME: f.home },
        });
        assert.equal(run.status, 1);
        assert.equal(readConfig(f.home).outgoingFiles, action === 'enable');
        assert.match(run.stderr, action === 'enable' ? /enabled and saved/u : /disabled and saved/u);
        assert.match(run.stderr, /queue cleanup failed/u);
        assert.doesNotMatch(run.stderr, /private queue detail/u);
      }
      db.exec('DROP TRIGGER pause_cleanup');
    } finally { db.close(); }
    await f.flush();
    assert.equal(f.calls.length, 0);
    assert.equal(f.files.status(request.id).status, 'rejected');
  } finally { f.close(); }
});

test('disabling and re-enabling export during a 429 cooldown does not revive the upload after restart', async t => {
  const f = await setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const request = { path: f.path, session: 'thread-a' };
    const old = f.files.enqueue(request);
    await f.flush({ ...f.telegram, upload: async () => { throw new TelegramError('rate', 429, 60); } });
    assert.equal(f.files.status(old.id).status, 'pending');
    setExport(f.home, 'disable');
    setExport(f.home, 'enable');
    f.files.startWorker(42, f.state.deliveryLimit);
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    try { db.exec('UPDATE file_jobs SET retryAt=0'); } finally { db.close(); }
    await f.flush();
    assert.equal(f.calls.length, 0);
    assert.equal(f.files.status(old.id).status, 'rejected');
    assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
    const fresh = f.files.enqueue({ ...request, requestId: 'fresh-export' });
    assert.equal(await f.flush(), false);
    now += 60_000;
    await f.flush();
    assert.equal(f.files.status(fresh.id).status, 'sent');
    assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test('upload flood control survives worker restart and lets urgent chat messages go first', async t => {
  const f = await setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const first = f.files.enqueue({ path: f.path, session: 'thread-a' });
    await f.flush({ ...f.telegram, upload: async () => { throw new TelegramError('rate', 429, 120); } });
    f.files.startWorker(42, f.state.deliveryLimit);
    f.state.enqueue('attention/other', 102, 'Priority');
    now += 119_999;
    await f.drain();
    assert.equal(f.messages.sent().length, 0);
    assert.equal(await f.flush(), false);
    now++;
    assert.equal(await f.flush(), false);
    await f.drain();
    assert.equal(f.messages.sent().length, 1);
    assert.ok(await f.flush());
    assert.equal(f.files.status(first.id).status, 'sent');
  } finally { f.close(); }
});

test('a message 429 during file authorization pauses the claim and preserves the original ten-minute expiry', async t => {
  const f = await setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    const request = f.files.enqueue({ path: f.path, session: 'thread-a' });
    const call = f.messages.call.bind(f.messages);
    let attempts = 0;
    f.messages.call = async (method, params) => {
      if (method === 'sendMessage' && ++attempts === 1) throw new TelegramError('Flood', 429, 7200);
      return call(method, params);
    };
    f.state.enqueue('commentary/1', 102, 'Other project');
    await f.files.flushOne(f.telegram, async () => { await f.drain(); return true; }, new AbortController().signal);
    assert.equal(f.files.status(request.id).status, 'pending');
    assert.equal(f.calls.length, 0);
    now += 600_001;
    await f.flush();
    assert.equal(f.files.status(request.id).status, 'rejected');
    assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
    now += 6599998;
    await f.drain(); assert.equal(attempts, 1);
    now++;
    await f.drain(); assert.equal(attempts, 2);
  } finally { f.close(); }
});

test('a late file 429 cannot shorten a longer message pause', async t => {
  const f = await setup();
  try {
    let now = Date.now(); t.mock.method(Date, 'now', () => now);
    f.files.enqueue({ path: f.path, session: 'thread-a' });
    const call = f.messages.call.bind(f.messages);
    let attempts = 0;
    f.messages.call = async (method, params) => {
      if (method === 'sendMessage' && ++attempts === 1) throw new TelegramError('Flood', 429, 180);
      return call(method, params);
    };
    await f.flush({ ...f.telegram, upload: async () => {
      f.state.enqueue('commentary/a', 101, 'Message'); await f.drain();
      throw new TelegramError('Shorter', 429, 3);
    } });
    now += 179_999;
    assert.equal(await f.flush(), false);
    assert.equal(f.calls.length, 0);
    now++;
    assert.ok(await f.flush());
    assert.equal(f.calls.length, 1);
  } finally { f.close(); }
});

test('revocation cancels preparation and rejects a late 429 without disturbing an in-flight upload', async () => {
  const f = await setup();
  try {
    const request = { path: f.path, session: 'thread-a' };
    const active = f.files.enqueue({ ...request, requestId: 'active-upload' });
    const staged = f.files.enqueue({ ...request, requestId: 'staged-upload' });
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    try { db.prepare("UPDATE file_jobs SET status='preparing' WHERE id=?").run(staged.id); } finally { db.close(); }
    let during: string | undefined;
    await f.flush({ ...f.telegram, upload: async () => {
      Files.setEnabled(f.home, false);
      Files.setEnabled(f.home, true);
      during = f.files.status(active.id).status;
      throw new TelegramError('rate', 429, 60);
    } });
    assert.equal(during, 'sending');
    assert.equal(f.files.status(staged.id).status, 'rejected');
    assert.equal(f.files.status(active.id).status, 'rejected');
    assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
    assert.equal(await f.flush(), false);
  } finally { f.close(); }
});

test('a missing export directory defers only its own file and rechecks the route on return', async () => {
  const f = await setup();
  try {
    const request = f.files.enqueue({ path: f.path, session: 'thread-a' });
    const other = join(f.projectB, 'healthy.txt'); writeFileSync(other, 'other');
    const healthy = f.files.enqueue({ path: other, session: 'thread-b' });
    const offline = join(f.dir, 'offline');
    renameSync(f.projectA, offline);
    await f.bridge.discover();
    await f.flush(); await f.flush();
    assert.equal(f.files.status(request.id).status, 'pending');
    assert.equal(f.files.status(healthy.id).status, 'sent');
    assert.equal(f.calls.length, 1);
    renameSync(offline, f.projectA);
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    try {
      db.exec('UPDATE file_jobs SET retryAt=0');
      await f.flush();
      assert.equal(f.files.status(request.id).status, 'pending', 'Wait for native reattachment after remount');
      assert.equal(f.calls.length, 1);
      await f.bridge.discover();
      db.exec('UPDATE file_jobs SET retryAt=0');
    } finally { db.close(); }
    await f.flush();
    assert.equal(f.files.status(request.id).status, 'sent');
    assert.equal(f.calls[1]!.params.message_thread_id, 101);
  } finally { f.close(); }
});

test('queue admission is bounded and a legacy relay cannot silently accept exports', async () => {
  const f = await setup();
  try {
    for (let n = 0; n < 16; n++) f.files.enqueue({ path: f.path, session: 'thread-a', requestId: `request-${n}` });
    assert.throws(() => f.files.enqueue({ path: f.path, session: 'thread-a', requestId: 'request-overflow' }), /full/u);
    const db = new DatabaseSync(join(f.home, 'state.sqlite')); db.exec('DELETE FROM file_runtime'); db.close();
    assert.throws(() => f.files.enqueue({ path: f.path, session: 'thread-a' }), /Restart/u);
  } finally { f.close(); }
});

test('migration preserves an enabled legacy queue only until expiry or the first revocation', async () => {
  const f = await setup();
  try {
    const request = { path: f.path, session: 'thread-a' };
    const live = f.files.enqueue({ ...request, requestId: 'legacy-live' });
    const expired = f.files.enqueue({ ...request, requestId: 'legacy-expired' });
    const delayed = f.files.enqueue({ ...request, requestId: 'legacy-delayed' });
    const unknown = f.files.enqueue({ ...request, requestId: 'legacy-uploading' });
    const db = new DatabaseSync(join(f.home, 'state.sqlite'));
    try {
      db.exec('ALTER TABLE file_jobs DROP COLUMN exportGrant');
      db.prepare('UPDATE file_jobs SET at=? WHERE id=?').run(Date.now() - 11 * 60_000, expired.id);
      db.prepare('UPDATE file_jobs SET retryAt=? WHERE id=?').run(Date.now() + 60_000, delayed.id);
      db.prepare("UPDATE file_jobs SET status='sending' WHERE id=?").run(unknown.id);
    } finally { db.close(); }
    const migrated = new Files(f.home);
    try {
      migrated.startWorker(42, f.state.deliveryLimit);
      Files.setEnabled(f.home, true);
      assert.equal(migrated.status(expired.id).status, 'rejected');
      assert.equal(migrated.status(delayed.id).status, 'pending');
      await migrated.flushOne(f.telegram, binding => f.bridge.allowsFile(binding), new AbortController().signal);
      assert.equal(migrated.status(live.id).status, 'sent');
      Files.setEnabled(f.home, false);
      assert.equal(migrated.status(delayed.id).status, 'rejected');
      assert.equal(migrated.status(unknown.id).status, 'uncertain');
      assert.equal(f.calls.length, 1);
    } finally { migrated.close(); }
  } finally { f.close(); }
});

test('a change of grant while authorizing prevents upload even if queue cleanup was interrupted', async () => {
  const f = await setup();
  try {
    const stale = f.files.enqueue({ path: f.path, session: 'thread-a' });
    await f.files.flushOne(f.telegram, async () => {
      // Simulate exit between the settings write and the CLI's best-effort sweep of revoked snapshots.
      f.config.outgoingFileGrant = '12345678-9000-4000-8000-012345678901';
      f.save();
      return true;
    }, new AbortController().signal);
    assert.equal(f.calls.length, 0);
    assert.equal(f.files.status(stale.id).status, 'rejected');
    assert.deepEqual(readdirSync(join(f.home, 'outgoing')), []);
  } finally { f.close(); }
});

test('MP4 routes as video, other media remain lossless documents, and captions stay literal', async () => {
  const f = await setup();
  try {
    const mp4 = join(f.projectA, 'demo.mp4'); writeFileSync(mp4, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(12)]));
    f.files.enqueue({ path: mp4, session: 'thread-a', caption: '<b>literal & caption</b>' }); await f.flush();
    assert.equal(f.calls[0]!.method, 'sendVideo'); assert.match(String(f.calls[0]!.params.caption), /<b>literal & caption<\/b>/u);
    assert.equal(f.calls[0]!.params.parse_mode, undefined);
    f.files.enqueue({ path: mp4, session: 'thread-a', as: 'document' }); await f.flush();
    assert.equal(f.calls[1]!.method, 'sendDocument');
    assert.throws(() => f.files.enqueue({ path: f.path, session: 'thread-a', as: 'video' }), /MP4/u);
  } finally { f.close(); }
});

test('multipart upload pins the official endpoint, routes owner/topic and redacts transport errors', async () => {
  const token = '12345:synthetic-not-a-secret'; let called = 0;
  const telegram = new TelegramClient(token, async (url, init) => {
    called++; assert.equal(url, `https://api.telegram.org/bot${token}/sendDocument`); assert.equal(init!.redirect, 'error');
    assert.ok(init!.body instanceof FormData);
    const form = init!.body;
    assert.equal(form.get('chat_id'), '42'); assert.equal(form.get('message_thread_id'), '101');
    const file = form.get('document') as File; assert.equal(file.name, 'demo.txt'); assert.equal(await file.text(), 'demo');
    return new Response(JSON.stringify({ ok: true, result: { message_id: 5, chat: { id: 42 }, message_thread_id: 101 } }));
  });
  await telegram.upload('sendDocument', { chat_id: 42, message_thread_id: 101 }, { name: 'demo.txt', bytes: Buffer.from('demo') }, new AbortController().signal);
  assert.equal(called, 1);
  const broken = new TelegramClient(token, async () => { throw new Error(`failure https://api.telegram.org/bot${token}/sendDocument`); });
  await assert.rejects(broken.upload('sendDocument', {}, { name: 'test', bytes: Buffer.from('test') }, new AbortController().signal), error => !String(error).includes(token) && !Object.hasOwn(error as object, 'cause'));
});
