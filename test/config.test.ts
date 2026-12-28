import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync, realpathSync, unlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { assertFreshSetup, codexCandidates, loadConfig, readConfig, saveConfig, updateConfig, validateBinary, findCodex, type Config } from '../src/config.js';
import { temporary } from './helpers.js';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

test('concurrent local writers merge changes and an interrupted writer releases its lock without publishing', async () => {
  const f = temporary();
  try {
    saveConfig(f.dir, { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath });
    const path = join(f.dir, 'config.json'); const original = readFileSync(path, 'utf8');
    const script = `
      import { updateConfig } from ${JSON.stringify(new URL('../src/config.js', import.meta.url).href)};
      updateConfig(process.argv[1], config => {
        config.ignoredThreadIds = [...(config.ignoredThreadIds ?? []), process.argv[2]];
        if (process.argv[2] === 'interrupted') process.exit(37);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      });
    `;
    const options = { windowsHide: true, timeout: 30_000 };
    const args = ['--input-type=module', '-e', script, f.dir];
    const interrupted = spawnSync(process.execPath, [...args, 'interrupted'], { ...options, encoding: 'utf8' });
    assert.equal(interrupted.status, 37, interrupted.stderr);
    assert.equal(readFileSync(path, 'utf8'), original);
    // Windows may prevent replacement until a reader closes its handle.
    const fd = process.platform === 'win32' ? undefined : openSync(path, 'r');
    try {
      const results = await Promise.allSettled(['first', 'second'].map(id => promisify(execFile)(process.execPath, [...args, id], options)));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      if (fd !== undefined) assert.equal(readFileSync(fd, 'utf8'), original, 'Readers holding the previous file see a complete old snapshot.');
    } finally { if (fd !== undefined) closeSync(fd); }
    assert.deepEqual(readConfig(f.dir).ignoredThreadIds?.sort(), ['first', 'second']);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { f.close(); }
});

test('repeated setup, invalid preferences and linked configuration files preserve the original pairing', () => {
  const f = temporary();
  try {
    const path = join(f.dir, 'config.json'); const token = '12345:' + 'synthetic'.repeat(4);
    const config: Config = { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath };
    saveConfig(f.dir, config, token);
    const before = readFileSync(path, 'utf8');
    assert.throws(() => saveConfig(f.dir, { ...config, ownerId: 99 }, 'replacement'), /already exists/u);
    assert.throws(() => updateConfig(f.dir, current => { current.ownerId = 99; }), /paired owner/u);
    assert.throws(() => updateConfig(f.dir, current => { current.roots = []; }), /Invalid configuration/u);
    linkSync(path, join(f.dir, 'linked'));
    assert.throws(() => updateConfig(f.dir, current => { current.sessionScope = 'all'; }), /link/u);
    assert.equal(readFileSync(path, 'utf8'), before);
    assert.equal(readFileSync(join(f.dir, 'bot.token'), 'utf8').trim(), token);
  } finally { f.close(); }
});

test('a fresh pairing cannot adopt an orphaned token, database or SQLite sidecar', () => {
  const f = temporary();
  try {
    const config: Config = { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath };
    for (const name of ['bot.token', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'state.sqlite-journal']) {
      const home = join(f.dir, 'profile-' + name);
      assertFreshSetup(home);
      assert.equal(existsSync(home), false);
      mkdirSync(home);
      writeFileSync(join(home, name), 'original', { mode: 0o600 });
      assert.throws(() => assertFreshSetup(home), /existing|already|restore/iu);
      assert.equal(existsSync(join(home, 'config.lock')), false);
      assert.throws(() => saveConfig(home, config, 'replacement'), /existing|already|restore/iu);
      assert.equal(readFileSync(join(home, name), 'utf8'), 'original');
      if (name !== 'bot.token') assert.equal(existsSync(join(home, 'bot.token')), false);
      assert.throws(() => readConfig(home), { code: 'ENOENT' });
    }
  } finally { f.close(); }
});

test('a pinned bot and its unfinished setup survive preference changes and cannot be reassigned', () => {
  const f = temporary();
  try {
    const botSetup = { version: 1 as const, pending: true, pairingUpdateId: 0, retryAt: Date.now() + 30_000 };
    const config: Config = { version: 1, ownerId: 42, botId: 12345, botSetup, roots: [f.dir], codexBinary: process.execPath };
    saveConfig(f.dir, config, '12345:' + 'synthetic'.repeat(4));
    const saved = loadConfig(f.dir);
    assert.equal(saved.config.botId, config.botId);
    assert.deepEqual(saved.config.botSetup, botSetup);
    updateConfig(f.dir, current => { current.sessionScope = 'all'; });
    assert.deepEqual(readConfig(f.dir).botSetup, botSetup);
    const before = readFileSync(join(f.dir, 'config.json'), 'utf8');
    assert.throws(() => updateConfig(f.dir, current => { current.botId = 98765; }), /paired bot/u);
    assert.throws(() => updateConfig(f.dir, current => { delete current.botId; }), /paired bot/u);
    assert.equal(readFileSync(join(f.dir, 'config.json'), 'utf8'), before);
    updateConfig(f.dir, current => { current.botSetup = { version: 1, pending: false }; });
    const completed = loadConfig(f.dir);
    assert.deepEqual(completed.config.botSetup, { version: 1, pending: false });
    assert.equal(completed.config.botId, config.botId);
    assert.equal(completed.token, saved.token);
  } finally { f.close(); }
});

test('a legacy profile accepts an explicit bot identity without changing its owner', () => {
  const f = temporary();
  try {
    const legacy = { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath };
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify(legacy), { mode: 0o600 });
    const before = readConfig(f.dir);
    assert.equal(before.botId, undefined);
    assert.equal(before.botSetup, undefined);
    const botSetup = { version: 1 as const, pending: true, pairingUpdateId: Number.MAX_SAFE_INTEGER - 1, retryAt: 0 };
    updateConfig(f.dir, current => { current.botId = 12345; current.botSetup = botSetup; });
    assert.deepEqual(readConfig(f.dir), { ...before, botId: 12345, botSetup });
  } finally { f.close(); }
});

test('an invalid bot identity or setup cannot silently become an unpaired profile', () => {
  const f = temporary();
  try {
    const config: Config = { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath };
    const setup = { version: 1 as const, pending: true };
    assert.throws(() => saveConfig(f.dir, { ...config, botSetup: setup }, 'synthetic'), /Invalid bot/u);
    assert.equal(existsSync(join(f.dir, 'bot.token')), false);
    const invalid = [
      ...[null, '12345', 0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(botId => ({ botId })),
      { botSetup: setup },
      ...[null, {}, { version: 2, pending: true }, { version: 1, pending: 'true' },
        { ...setup, pairingUpdateId: -1 }, { ...setup, pairingUpdateId: '9' }, { ...setup, pairingUpdateId: Number.MAX_SAFE_INTEGER },
        { ...setup, retryAt: -1 }, { ...setup, retryAt: 1.5 }, { ...setup, retryAt: Number.MAX_SAFE_INTEGER + 1 },
      ].map(botSetup => ({ botId: 12345, botSetup })),
    ];
    for (const fields of invalid) {
      writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ ...config, ...fields }), { mode: 0o600 });
      assert.throws(() => readConfig(f.dir), /Invalid bot/u, JSON.stringify(fields));
    }
  } finally { f.close(); }
});

test('automatic Codex discovery prefers the current managed installation over a PATH executable', () => {
  const f = temporary(); const previousPath = process.env.PATH; const previousHome = process.env.CODEX_HOME;
  try {
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const pathBinary = join(f.dir, 'path', name);
    const managed = join(f.dir, 'codex-home', 'packages', 'app-server-daemon', 'current', 'bin', name);
    for (const binary of [pathBinary, managed]) { mkdirSync(dirname(binary), { recursive: true }); copyFileSync(process.execPath, binary); chmodSync(binary, 0o755); }
    process.env.PATH = dirname(pathBinary); process.env.CODEX_HOME = join(f.dir, 'codex-home');
    assert.equal(findCodex(), realpathSync(managed));
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    f.close();
  }
});

test('automatic candidates re-resolve the managed channel, then PATH, retaining the previous successful binary last', () => {
  const f = temporary(); const previousPath = process.env.PATH; const previousHome = process.env.CODEX_HOME;
  try {
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const managed = join(f.dir, 'codex-home', 'packages', 'app-server-daemon', 'current', 'bin', name);
    const pathBinary = join(f.dir, 'path', name); const previous = join(f.dir, 'previous', name);
    for (const binary of [managed, pathBinary, previous]) { mkdirSync(dirname(binary), { recursive: true }); copyFileSync(process.execPath, binary); chmodSync(binary, 0o755); }
    process.env.PATH = [dirname(pathBinary), dirname(pathBinary)].join(delimiter); process.env.CODEX_HOME = join(f.dir, 'codex-home');
    const config = { codexBinary: previous, codexSelection: { mode: 'auto' as const, source: 'path' as const } };
    assert.deepEqual(codexCandidates(config), [
      { binary: realpathSync(managed), source: 'managed' }, { binary: realpathSync(pathBinary), source: 'path' }, { binary: realpathSync(previous), source: 'previous' },
    ]);
    unlinkSync(managed);
    assert.deepEqual(codexCandidates(config).map(candidate => candidate.source), ['path', 'previous']);
    writeFileSync(pathBinary, 'not native');
    assert.deepEqual(codexCandidates(config), [{ binary: realpathSync(previous), source: 'previous' }]);
    copyFileSync(process.execPath, managed); chmodSync(managed, 0o755);
    assert.equal(codexCandidates(config)[0]!.source, 'managed', 'each attempt sees a newly installed current binary');
    assert.deepEqual(codexCandidates({ ...config, codexBinary: managed }).map(candidate => candidate.source), ['managed'], 'canonical duplicates retain the preferred source');
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    f.close();
  }
});

test('explicit and fixed executable choices never fall back, while legacy paths retain missing-only recovery', () => {
  const f = temporary(); const previousPath = process.env.PATH; const previousHome = process.env.CODEX_HOME;
  try {
    const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const managed = join(f.dir, 'codex-home', 'packages', 'app-server-daemon', 'current', 'bin', name);
    const pinned = join(f.dir, 'pinned', name); const missing = join(f.dir, 'missing', name);
    for (const binary of [managed, pinned]) { mkdirSync(dirname(binary), { recursive: true }); copyFileSync(process.execPath, binary); chmodSync(binary, 0o755); }
    process.env.PATH = ''; process.env.CODEX_HOME = join(f.dir, 'codex-home');
    assert.deepEqual(codexCandidates({ codexBinary: pinned }), [{ binary: realpathSync(pinned), source: 'fixed' }]);
    assert.deepEqual(codexCandidates({ codexBinary: missing }), [{ binary: realpathSync(managed), source: 'managed' }]);
    assert.throws(() => codexCandidates({ codexBinary: missing, codexSelection: { mode: 'fixed' } }), /native/u);
    assert.throws(() => codexCandidates({ codexBinary: pinned, codexSelection: { mode: 'auto' } }, missing), /native/u);
    assert.throws(() => codexCandidates({ codexBinary: pinned, codexSelection: { mode: 'auto' } }, ''), /absolute/u);
    writeFileSync(pinned, 'invalid');
    assert.throws(() => codexCandidates({ codexBinary: pinned }), /native/u);
    assert.throws(() => codexCandidates({ codexBinary: pinned, codexSelection: { mode: 'fixed' } }), /native/u);
  } finally {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
    f.close();
  }
});

test('selection preferences round-trip and deferred loading preserves the previous binary without writing preferences or token', () => {
  const f = temporary();
  try {
    const config: Config = { version: 1, ownerId: 42, roots: [f.dir], codexBinary: join(f.dir, 'removed', process.platform === 'win32' ? 'codex.exe' : 'codex'),
      codexSelection: { mode: 'auto', source: 'path' } };
    saveConfig(f.dir, config, String(12345) + ':' + 'synthetic'.repeat(4));
    const before = readFileSync(join(f.dir, 'config.json'), 'utf8'); const token = readFileSync(join(f.dir, 'bot.token'), 'utf8');
    assert.deepEqual(readConfig(f.dir).codexSelection, { mode: 'auto', source: 'path' });
    const loaded = loadConfig(f.dir, { deferBinary: true });
    assert.equal(loaded.config.codexBinary, config.codexBinary); assert.equal(loaded.binaryChanged, false);
    assert.deepEqual(loadConfig(f.dir, { deferBinary: true, codexBinary: process.execPath }).config.codexSelection, { mode: 'fixed' });
    assert.equal(readFileSync(join(f.dir, 'config.json'), 'utf8'), before);
    assert.equal(readFileSync(join(f.dir, 'bot.token'), 'utf8'), token);
    for (const selection of [{ mode: 'unknown' }, { mode: 'auto', source: 'other' }, { mode: 'fixed', source: 'managed' }, null, []]) {
      writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ ...config, codexSelection: selection }));
      assert.throws(() => readConfig(f.dir), /selection/u);
    }
  } finally { f.close(); }
});

test('saving configuration removes pre-existing broad Windows grants from both the directory and token file', { skip: process.platform !== 'win32' }, () => {
  const temp = temporary();
  try {
    const home = join(temp.dir, 'relay'); mkdirSync(home);
    const token = join(home, 'bot.token');
    assert.equal(spawnSync('icacls.exe', [home, '/grant', '*S-1-1-0:(OI)(CI)R'], { windowsHide: true }).status, 0);
    saveConfig(home, { version: 1, ownerId: 42, roots: [temp.dir], codexBinary: process.execPath }, String(12345) + ':' + 'synthetic'.repeat(4));
    const command = '$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $paths = @($env:RELAY_ACL_TEST_PATH, (Join-Path $env:RELAY_ACL_TEST_PATH "bot.token"), (Join-Path $env:RELAY_ACL_TEST_PATH "config.json")); $bad = @($paths | ForEach-Object { (Get-Acl -LiteralPath $_).Access | Where-Object { $_.AccessControlType -eq "Allow" -and $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -ne $sid } }); if ($bad.Count) { exit 1 }';
    const check = () => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, env: { ...process.env, RELAY_ACL_TEST_PATH: home } });
    assert.equal(check().status, 0, 'Initial pairing must protect the directory and all new files.');
    assert.equal(spawnSync('icacls.exe', [token, '/grant', '*S-1-5-11:R'], { windowsHide: true }).status, 0);
    updateConfig(home, current => { current.sessionScope = 'selected'; });
    assert.equal(check().status, 0, 'Private relay files must not retain broad explicit grants.');
    assert.equal(loadConfig(home).config.ownerId, 42);
  } finally { temp.close(); }
});

test('Windows protection ignores incompatible module paths inherited through npm from PowerShell 7', { skip: process.platform !== 'win32' }, () => {
  const f = temporary(); const previous = process.env.PSModulePath;
  try {
    const modules = join(f.dir, 'modules'); const security = join(modules, 'Microsoft.PowerShell.Security');
    mkdirSync(security, { recursive: true });
    writeFileSync(join(security, 'Microsoft.PowerShell.Security.psd1'), "@{ RootModule = 'missing-runtime.dll'; ModuleVersion = '99.0.0'; GUID = '2601270a-0448-4cbe-8f49-a063638be25c' }");
    process.env.PSModulePath = modules;
    assert.doesNotThrow(() => saveConfig(join(f.dir, 'home'), { version: 1, ownerId: 42, roots: [f.dir], codexBinary: process.execPath }, String(12345) + ':' + 'synthetic'.repeat(4)));
  } finally { if (previous === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = previous; f.close(); }
});

test('local session preferences persist without changing the bot token', () => {
  const temp = temporary();
  try {
    const config = { version: 1 as const, ownerId: 42, roots: [temp.dir], codexBinary: process.execPath };
    saveConfig(temp.dir, config, String(12345) + ':' + 'synthetic'.repeat(4));
    const before = readFileSync(join(temp.dir, 'bot.token'), 'utf8');
    const existing = { ...config, futurePreference: { keep: true } };
    writeFileSync(join(temp.dir, 'config.json'), JSON.stringify(existing));
    assert.equal(loadConfig(temp.dir).config.ignoredThreadIds, undefined);
    updateConfig(temp.dir, current => { current.ignoredThreadIds = ['thread-a']; });
    assert.deepEqual(loadConfig(temp.dir).config.ignoredThreadIds, ['thread-a']);
    assert.deepEqual(JSON.parse(readFileSync(join(temp.dir, 'config.json'), 'utf8')), { ...existing, ignoredThreadIds: ['thread-a'] });
    assert.equal(readFileSync(join(temp.dir, 'bot.token'), 'utf8'), before);
    writeFileSync(join(temp.dir, 'config.json'), JSON.stringify({ ...config, ignoredThreadIds: [42] }));
    assert.throws(() => loadConfig(temp.dir), /Invalid ignored session/u);
  } finally { temp.close(); }
});

test('automatic session scope persists with no project allowlist and invalid scopes are rejected', () => {
  const f = temporary();
  try {
    const config = { version: 1 as const, ownerId: 42, roots: [], codexBinary: process.execPath, sessionScope: 'all' as const, ignoredThreadIds: ['ignored'] };
    saveConfig(f.dir, config, String(12345) + ':' + 'synthetic'.repeat(4));
    const loaded = loadConfig(f.dir).config;
    assert.equal(loaded.sessionScope, 'all');
    assert.deepEqual(loaded.roots, []);
    assert.deepEqual(loaded.ignoredThreadIds, ['ignored']);
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ ...config, sessionScope: 'invalid' }));
    assert.throws(() => loadConfig(f.dir), /session scope/u);
  } finally { f.close(); }
});

test('a missing saved Codex binary is rediscovered without rewriting the token or saved config before compatibility checks', () => {
  const f = temporary(); const previousPath = process.env.PATH; const previousHome = process.env.CODEX_HOME;
  try {
    const binary = join(f.dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
    writeFileSync(binary, Buffer.from(process.platform === 'win32' ? '4d5a0000' : process.platform === 'darwin' ? 'cffaedfe' : '7f454c46', 'hex')); chmodSync(binary, 0o755);
    const home = join(f.dir, 'home');
    saveConfig(home, { version: 1, ownerId: 42, roots: [f.dir], codexBinary: join(f.dir, 'removed', process.platform === 'win32' ? 'codex.exe' : 'codex') }, String(12345) + ':' + 'synthetic'.repeat(4));
    const before = readFileSync(join(home, 'config.json'), 'utf8'); const token = readFileSync(join(home, 'bot.token'), 'utf8');
    process.env.PATH = f.dir;
    process.env.CODEX_HOME = join(f.dir, 'isolated-codex-home');
    const recovered = loadConfig(home, { recoverBinary: true });
    assert.equal(recovered.config.codexBinary, realpathSync(binary));
    assert.equal(recovered.binaryChanged, true);
    assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), before);
    assert.equal(readFileSync(join(home, 'bot.token'), 'utf8'), token);
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; f.close(); }
});

test('an existing invalid executable is not silently replaced, but an explicit native override preserves pairing', () => {
  const f = temporary();
  try {
    const invalid = join(f.dir, 'invalid.exe'); writeFileSync(invalid, 'not an executable');
    saveConfig(f.dir, { version: 1, ownerId: 42, roots: [f.dir], codexBinary: invalid }, String(12345) + ':' + 'synthetic'.repeat(4));
    assert.throws(() => loadConfig(f.dir, { recoverBinary: true }), /native/u);
    const recovered = loadConfig(f.dir, { codexBinary: process.execPath, recoverBinary: true });
    assert.equal(recovered.config.codexBinary, realpathSync(process.execPath));
    assert.equal(recovered.config.ownerId, 42);
    assert.equal(recovered.binaryChanged, true);
  } finally { f.close(); }
});

test('Unix native executable symlinks resolve without running a shell wrapper', { skip: process.platform === 'win32' }, () => {
  const temp = temporary();
  try {
    const link = join(temp.dir, 'codex');
    symlinkSync(process.execPath, link);
    assert.equal(validateBinary(link), realpathSync(process.execPath));
    const script = join(temp.dir, 'script');
    writeFileSync(script, '#!/bin/sh\nexit 0\n'); chmodSync(script, 0o755);
    assert.throws(() => validateBinary(script), /native/u);
  } finally { temp.close(); }
});

test('Unix npm launcher resolves the hoisted native platform package without executing JavaScript', { skip: process.platform === 'win32' }, () => {
  const temp = temporary(); const oldPath = process.env.PATH; const previousHome = process.env.CODEX_HOME;
  try {
    const root = join(temp.dir, 'lib', 'node_modules', '@openai', 'codex');
    const launcher = join(root, 'bin', 'codex.js');
    mkdirSync(dirname(launcher), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@openai/codex' }));
    writeFileSync(launcher, 'throw new Error("The launcher must not execute");');
    const triple = process.platform === 'darwin'
      ? `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-apple-darwin`
      : `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-unknown-linux-musl`;
    const platform = join(temp.dir, 'lib', 'node_modules', '@openai', `codex-${process.platform}-${process.arch}`);
    const native = join(platform, 'vendor', triple, 'bin', 'codex');
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(join(platform, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.0.0' }));
    symlinkSync(process.execPath, native);
    const bin = join(temp.dir, 'bin'); mkdirSync(bin); symlinkSync(launcher, join(bin, 'codex'));
    process.env.PATH = bin;
    process.env.CODEX_HOME = join(temp.dir, 'isolated-codex-home');
    assert.equal(findCodex(), realpathSync(process.execPath));
    assert.equal(validateBinary(join(bin, 'codex')), realpathSync(process.execPath));
  } finally { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome; temp.close(); }
});
