import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
import { CodexClient, FirstMessageRequiredError, RpcError } from '../src/codex.js';
import { allowedDirectory, validateBinary } from '../src/config.js';
import { type Json } from '../src/types.js';
import { temporary } from './helpers.js';
import { permissionSignature } from '../src/permission-settings.js';
import { captureClearSettingsSnapshot, clearStartSettings, equivalentClearSettings, ClearSettingsError } from '../src/clear-settings.js';
import { daemonVersion, proxyVersion, readProxyVersion } from '../src/runtime-info.js';

test('version metadata accepts bounded Codex version tokens and treats unknown executables as informational', async () => {
  assert.equal(proxyVersion('codex-cli 0.170.0\r\n'), '0.170.0');
  assert.equal(proxyVersion('codex 0.170.0-alpha.1+build.7'), '0.170.0-alpha.1+build.7');
  assert.equal(daemonVersion('codex-tui/0.171.1 (Windows; PRIVATE_NATIVE_HOME)'), '0.171.1');
  assert.equal(daemonVersion('codex/0.171.1-alpha.2'), '0.171.1-alpha.2');
  for (const value of [null, 170, {}, 'v22.13.0', 'codex-cli 0.170.0 PRIVATE_NATIVE_HOME', 'codex-cli 0.170.0\nextra', 'codex-cli 1.2.3-' + 'a'.repeat(300)]) assert.equal(proxyVersion(value), null);
  assert.equal(await readProxyVersion(process.execPath), null, 'Node version is not a Codex proxy version');
  const temp = temporary();
  try { assert.equal(await readProxyVersion(join(temp.dir, 'missing-native-executable')), null); }
  finally { temp.close(); }
});

test('runtime metadata separates relay, proxy and daemon versions without assuming compatibility or exposing native paths', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const expectedVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.equal((records.find(record => record.method === 'initialize')!.params.clientInfo as Json).version, expectedVersion);
    assert.deepEqual(c.runtimeInfo(), { relayVersion: expectedVersion, proxyVersion: null, daemonVersion: '0.169.1', compatibility: 'unknown' });
    assert.ok(!JSON.stringify(c.runtimeInfo()).includes('PRIVATE_NATIVE_HOME'));
    assert.ok(!JSON.stringify(c.runtimeInfo()).includes('test peer'));
    assert.equal(records.some(record => ['turn/start', 'thread/settings/update', 'thread/start', 'config/value/write'].includes(record.method)), false);
  } finally { c.close(); }
});

test('malformed or missing native version metadata remains unknown without blocking a valid protocol', async () => {
  for (const userAgent of [undefined, null, 169, { version: '0.169.1' }, ['codex-tui/0.169.1'], 'v22.1.0', 'codex-tui/1.2.3-' + 'a'.repeat(300)]) {
    const c = new CodexClient();
    try {
      await c.connect(process.execPath, [resolve('test/fake-proxy.mjs'), '--initialize-result=' + JSON.stringify({ userAgent, codexHome: 'PRIVATE_NATIVE_HOME' })]);
      assert.equal(c.runtimeInfo().daemonVersion, null);
      assert.equal(c.runtimeInfo().proxyVersion, null);
      assert.equal(c.runtimeInfo().compatibility, 'unknown');
      assert.equal(await c.probeReadOnly(), true);
      assert.equal(c.runtimeInfo().compatibility, 'verified');
    } finally { c.close(); }
  }
});

test('compatibility requires a fresh bounded read-only response and resets on malformed data, rejection or disconnect', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    assert.equal(await c.probeReadOnly(), true);
    const copied = c.runtimeInfo(); copied.compatibility = 'unknown';
    assert.equal(c.runtimeInfo().compatibility, 'verified', 'diagnostics return a snapshot, not mutable client state');
    for (const loadedResult of [null, {}, { data: null }, { data: [1] }, { data: [''] }, { data: ['a\nb'] }, { data: ['a'.repeat(257)] }, { data: Array(10_001).fill('a') }]) {
      await c.call('test/runtime', { loadedResult });
      assert.equal(await c.probeReadOnly(), false);
      assert.equal(c.runtimeInfo().compatibility, 'unknown');
    }
    await c.call('test/runtime', { loadedResult: { data: [] } });
    assert.equal(await c.probeReadOnly(), true, 'a daemon with no loaded threads is still compatible');
    await c.call('test/runtime', { loadedError: true });
    assert.equal(await c.probeReadOnly(), false);
    assert.equal(c.runtimeInfo().compatibility, 'unknown');
    await c.call('test/runtime', { loadedError: false, loadedResult: { data: ['safe-id'] } });
    assert.equal(await c.probeReadOnly(), true);
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.equal(records.some(record => ['turn/start', 'turn/steer', 'thread/resume', 'thread/start', 'thread/settings/update', 'config/value/write'].includes(record.method)), false);
    c.close();
    assert.equal(c.runtimeInfo().compatibility, 'unknown');
  } finally { c.close(); }
});

test('clear creation carries the captured native permission selection rather than project defaults', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await c.call('thread/settings/update', { threadId: 'a', approvalsReviewer: 'auto_review' });
    const snapshot = await c.captureClearSettings('a', process.cwd());
    const start = snapshot.start;
    const thread = await c.createThread(process.cwd(), 'clear-capture', 'clear', snapshot);
    assert.equal(thread.id, 'new-thread');
    await c.validateClearSettings('new-thread', snapshot);
    assert.equal(c.clearSettingsCurrent('a', snapshot), true);
    assert.equal(c.clearSettingsCurrent('new-thread', snapshot), true);
    await c.call('thread/settings/update', { threadId: 'a', approvalsReviewer: 'user' });
    assert.equal(c.clearSettingsCurrent('a', snapshot), false, 'a delivered native settings change fences the final handoff');
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(records.find(record => record.method === 'thread/start')!.params,
      { cwd: process.cwd(), ephemeral: false, threadSource: 'clear-capture', sessionStartSource: 'clear', ...start });
  } finally { c.close(); }
});

test('clear snapshots preserve network and roots, detect native changes and reject unrepresentable or altered policies', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const settings = { cwd: process.cwd(), runtimeWorkspaceRoots: [process.cwd(), resolve('test')],
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [resolve('docs')], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      activePermissionProfile: { id: ':workspace' }, approvalPolicy: 'untrusted', approvalsReviewer: 'user' };
    await c.call('test/permissions', { settings });
    const snapshot = await c.captureClearSettings('a', process.cwd());
    assert.deepEqual(snapshot.start.config, { sandbox_workspace_write: { writable_roots: [resolve('docs')], network_access: true,
      exclude_tmpdir_env_var: true, exclude_slash_tmp: true } });
    assert.equal(equivalentClearSettings(snapshot, { ...settings, runtimeWorkspaceRoots: [...settings.runtimeWorkspaceRoots].reverse() }), true);
    await c.call('test/permissions', { startOverrides: { approvalsReviewer: 'auto_review' } });
    const thread = await c.createThread(process.cwd(), 'managed-change', 'clear', snapshot);
    assert.equal(thread.id, 'new-thread', 'the acknowledged ID is returned before qualification for durable recovery');
    await assert.rejects(c.validateClearSettings('new-thread', snapshot), error => error instanceof ClearSettingsError && /differ/u.test(error.message));
    const altered = structuredClone(snapshot); altered.start.approvalsReviewer = 'auto_review';
    assert.throws(() => clearStartSettings(altered, process.cwd()), ClearSettingsError);
    for (const patch of [{ activePermissionProfile: { id: 'custom' } }, { runtimeWorkspaceRoots: undefined },
      { sandboxPolicy: { type: 'workspaceWrite' } }, { approvalsReviewer: 'guardian_subagent' },
      { sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false, unknownRestriction: true } }]) {
      assert.throws(() => captureClearSettingsSnapshot({ ...settings, ...patch }, process.cwd()));
    }
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.equal(records.some(record => ['turn/start', 'config/value/write'].includes(record.method)), false);
  } finally { c.close(); }
});

test('native unsubscribe and interrupt target only the explicit thread and turn', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await c.unsubscribe('retired-thread'); await c.interrupt('active-thread', 'active-turn');
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(records.filter(record => ['thread/unsubscribe', 'turn/interrupt'].includes(record.method)).map(record => ({ method: record.method, params: record.params })), [
      { method: 'thread/unsubscribe', params: { threadId: 'retired-thread' } },
      { method: 'turn/interrupt', params: { threadId: 'active-thread', turnId: 'active-turn' } },
    ]);
  } finally { c.close(); }
});

test('cached permission status is read-only, unavailable before subscription, and returned as an isolated snapshot', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    assert.equal(c.permissionState('a'), undefined);
    await c.attach('a');
    const before = await c.call('test/records', {}) as Json[];
    const snapshot = c.permissionState('a')!; snapshot.approvalsReviewer = 'auto_review';
    assert.equal(c.permissionState('a')!.approvalsReviewer, 'user'); assert.equal(c.permissionState('unknown'), undefined);
    const after = await c.call('test/records', {}) as Json[];
    assert.equal(after.filter(r => r.method !== 'test/records').length, before.filter(r => r.method !== 'test/records').length);
  } finally { c.close(); }
});

test('native permission catalog is live and paginated; writes use only explicit permission fields and require an applied event', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await c.attach('a');
    await c.call('test/permissions', { pages: [
      { cursor: null, response: { data: [{ id: ':workspace', allowed: true }], nextCursor: 'next' } },
      { cursor: 'next', response: { data: [{ id: 'custom', allowed: false }], nextCursor: null } },
    ], requirements: { allowedApprovalsReviewers: ['user'] } });
    const snapshot = await c.permissionCatalog('a', process.cwd());
    assert.deepEqual(snapshot.profiles.map(profile => profile.id), [':workspace', 'custom']);
    assert.deepEqual(snapshot.requirements.allowedApprovalsReviewers, ['user']);
    assert.equal(snapshot.autoReview, true);
    await c.updatePermissions('a', { permissions: ':read-only', approvalPolicy: 'on-request' }, permissionSignature(snapshot.settings));
    const saved = await c.permissionCatalog('a', process.cwd());
    assert.equal((saved.settings.activePermissionProfile as Json).id, ':read-only');
    assert.equal(saved.settings.approvalsReviewer, 'user');
    await c.updatePermissions('a', { approvalsReviewer: 'auto_review' }, permissionSignature(saved.settings));
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(records.filter(record => record.method === 'thread/settings/update').map(record => record.params), [
      { threadId: 'a', permissions: ':read-only', approvalPolicy: 'on-request' },
      { threadId: 'a', approvalsReviewer: 'auto_review' },
    ]);
    assert.deepEqual(records.filter(record => record.method === 'thread/resume').map(record => record.params), [{ threadId: 'a', excludeTurns: true }]);
    assert.equal(records.some(record => ['turn/start', 'turn/steer', 'config/value/write', 'thread/start'].includes(record.method)), false);
    await assert.rejects(c.updatePermissions('a', { permissions: ':danger-full-access' }, permissionSignature(snapshot.settings)), /changed/u);
  } finally { c.close(); }
});

test('native external settings changes invalidate confirmation and missing applied event is uncertain without a repeated write', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]); await c.attach('a');
    const snapshot = await c.permissionCatalog('a', process.cwd());
    await c.call('thread/settings/update', { threadId: 'a', approvalsReviewer: 'auto_review' });
    await assert.rejects(c.updatePermissions('a', { permissions: ':danger-full-access' }, permissionSignature(snapshot.settings)), /changed/u);
    const current = await c.permissionCatalog('a', process.cwd());
    await c.call('test/permissions', { acknowledgementOnly: true });
    await assert.rejects(c.updatePermissions('a', { permissions: ':read-only' }, permissionSignature(current.settings)),
      error => error instanceof RpcError && error.uncertain);
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.equal(records.filter(record => record.method === 'thread/settings/update' && record.params.permissions).length, 1);
  } finally { c.close(); }
});

test('permission catalogs reject missing attachment, malformed requirements and looping cursors', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await assert.rejects(c.permissionCatalog('a', process.cwd()), /unavailable/u);
    await c.attach('a');
    await c.call('test/permissions', { requirements: [] });
    await assert.rejects(c.permissionCatalog('a', process.cwd()), /requirements/u);
    await c.call('test/permissions', { requirements: {}, features: [] });
    assert.equal((await c.permissionCatalog('a', process.cwd())).autoReview, false);
    await c.call('test/permissions', { pages: [{ cursor: null, response: { data: [], nextCursor: 'loop' } },
      { cursor: 'loop', response: { data: [], nextCursor: 'loop' } }] });
    await assert.rejects(c.permissionCatalog('a', process.cwd()), /cursor/u);
  } finally { c.close(); }
});

test('new thread creation and naming send only cwd, persistence and correlation fields', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await c.createThread(process.cwd(), 'codex-telegram-relay:new:operation');
    await c.setThreadName('new-thread', 'New conversation');
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(records.find(record => record.method === 'thread/start')!.params,
      { cwd: process.cwd(), ephemeral: false, threadSource: 'codex-telegram-relay:new:operation' });
    assert.deepEqual(records.find(record => record.method === 'thread/name/set')!.params,
      { threadId: 'new-thread', name: 'New conversation' });
    await c.createThread(process.cwd(), 'codex-telegram-relay:new:clear-operation', 'clear');
    const after = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(after.filter(record => record.method === 'thread/start').at(-1)!.params,
      { cwd: process.cwd(), ephemeral: false, threadSource: 'codex-telegram-relay:new:clear-operation', sessionStartSource: 'clear' });
    assert.equal(records.some(record => record.method === 'turn/start' || record.method === 'thread/fork'), false);
  } finally { c.close(); }
});

test('native proxy HTTP upgrade works; discovery excludes subagents and writes omit all policy overrides', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const sessions = await c.list(); assert.deepEqual(sessions.map(s => s.id), ['a', 'b']);
    await c.attach('a'); await c.start('a', 'hello'); await c.steer('a', 'turn-1', 'change');
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    const capabilities = records.find(x => x.method === 'initialize')!.params.capabilities as Json;
    assert.deepEqual(capabilities.optOutNotificationMethods, ['item/commandExecution/outputDelta', 'item/reasoning/textDelta']);
    assert.deepEqual(records.find(x => x.method === 'thread/resume')!.params, { threadId: 'a', excludeTurns: true });
    assert.deepEqual(records.find(x => x.method === 'turn/start')!.params, { threadId: 'a', input: [{ type: 'text', text: 'hello' }] });
    assert.deepEqual(records.find(x => x.method === 'turn/steer')!.params, { threadId: 'a', expectedTurnId: 'turn-1', input: [{ type: 'text', text: 'change' }] });
    const input = [{ type: 'text' as const, text: 'Look at this' }, { type: 'localImage' as const, path: join('private', 'image.png') }];
    await c.start('a', input); await c.steer('a', 'turn-1', input);
    const mediaRecords = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(mediaRecords.filter(x => x.method === 'turn/start').at(-1)!.params, { threadId: 'a', input });
    assert.deepEqual(mediaRecords.filter(x => x.method === 'turn/steer').at(-1)!.params, { threadId: 'a', expectedTurnId: 'turn-1', input });
  } finally { c.close(); }
});

test('native model catalog pagination and settings updates use exact fields without turns or permission overrides', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await c.call('test/models', { pages: [
      { cursor: null, response: { data: [{ model: 'model-one' }], nextCursor: 'second-page' } },
      { cursor: 'second-page', response: { data: [{ model: 'model-two' }], nextCursor: null } },
    ] });
    assert.deepEqual((await c.models()).map(m => m.model), ['model-one', 'model-two']);
    const selection = { model: 'model-two', effort: 'future-depth', serviceTier: 'future-speed' };
    await assert.rejects(c.updateSettings('a', selection), /unavailable/u);
    await c.attach('a');
    const before = (await c.call('test/records', {}) as unknown[]).length;
    await c.updateSettings('a', selection);
    assert.equal(c.permissionState('a')?.reasoningEffort, 'future-depth');
    assert.equal((await c.read('a')).model, 'model-two');
    const records = await c.call('test/records', {}) as { method: string; params: Json }[];
    assert.deepEqual(records.filter(r => r.method === 'model/list').map(r => r.params), [
      { limit: 100, includeHidden: false }, { limit: 100, includeHidden: false, cursor: 'second-page' },
    ]);
    assert.deepEqual(records.filter(r => r.method === 'thread/settings/update').map(r => r.params), [
      { threadId: 'a', model: 'model-two', effort: 'future-depth', serviceTier: 'future-speed' },
    ]);
    assert.ok(!records.slice(before).some(r => ['turn/start', 'turn/steer', 'thread/start', 'thread/resume', 'config/value/write'].includes(r.method)));
    await c.call('test/permissions', { acknowledgementOnly: true });
    await assert.rejects(c.updateSettings('a', { ...selection, effort: 'high' }), /could not be confirmed/u);
    await c.call('test/models', { pages: [{ cursor: null, response: { data: [], nextCursor: 'loop' } },
      { cursor: 'loop', response: { data: [], nextCursor: 'loop' } }] });
    await assert.rejects(c.models(), /invalid model catalog cursor/u);
  } finally { c.close(); }
});

test('unmaterialized history remains distinct from a readable empty history even with a reserved path', async () => {
  const client = new CodexClient();
  try {
    await client.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await client.call('test/discovery', { threads: [{ id: 'empty', source: 'vscode', cwd: process.cwd(), path: '/reserved/not-created.jsonl', status: { type: 'idle' } }] });
    assert.equal((await client.list())[0]?.id, 'empty');
    assert.deepEqual(await client.turns('a'), [], 'A readable empty history is a valid result');
    await assert.rejects(client.turns('empty'), /first message.*locally/u);
  } finally { client.close(); }
});

test('other history failures are not mislabeled as waiting for the first message', async () => {
  const client = new CodexClient();
  try {
    await client.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    for (const message of [
      'no rollout found for thread id a',
      'thread another-session is not materialized yet; thread/turns/list is unavailable before first user message',
      'failed to read stored history: permission denied',
    ]) {
      await client.call('test/historyError', { threadId: 'a', message });
      await assert.rejects(client.turns('a'), error => error instanceof RpcError && !(error instanceof FirstMessageRequiredError) &&
        error.message === `Codex rejected the request: ${message}` && !error.uncertain);
    }
  } finally { client.close(); }
});

test('native assistant streaming preserves started, delta and completed event identities over the actual proxy transport', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const events: { method: string; params: Json }[] = [];
    c.on('notification', (method: string, params: Json) => events.push({ method, params }));
    await c.call('test/stream', {});
    assert.deepEqual(events.map(e => e.method), ['item/started', 'item/agentMessage/delta', 'item/completed']);
    assert.deepEqual(events[1]!.params, { threadId: 'a', turnId: 'turn-1', itemId: 'answer', delta: 'Streamed answer' });
  } finally { c.close(); }
});

test('native request IDs expire on resolved notification and cannot be reused', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const event = once(c, 'request'); await c.call('test/request', {}); await event;
    assert.equal(c.hasRequest('approval-1'), true);
    assert.equal(c.hasThreadRequest('a'), true);
    assert.equal(c.hasThreadRequest('b'), false);
    await c.call('test/resolved', {});
    assert.equal(c.hasRequest('approval-1'), false);
    assert.equal(c.hasThreadRequest('a'), false);
    await assert.rejects(c.respond('approval-1', { decision: 'accept' }));
  } finally { c.close(); }
});

test('native RPC timeout is explicitly uncertain', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await assert.rejects(c.call('test/timeout', {}, 20), error => error instanceof RpcError && error.uncertain);
  } finally { c.close(); }
});

test('large tool history does not disconnect the shared-daemon connection', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const turns = await c.turns('large');
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.status, 'completed');
    assert.equal((await c.list()).length, 2, 'the native connection must remain usable after history discovery');
  } finally { c.close(); }
});

test('oversized protocol data reports the payload problem, not an absent daemon', async () => {
  const c = new CodexClient();
  try {
    await c.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    await assert.rejects(c.call('test/oversized', {}), /exceeded the 16 MiB transport limit/u);
  } finally { c.close(); }
});

test('project roots use path containment rather than a shared string prefix', () => {
  const t = temporary();
  try {
    const root = join(t.dir, 'app'); const sibling = join(t.dir, 'app-other');
    mkdirSync(root); mkdirSync(sibling); mkdirSync(join(root, 'child'));
    assert.equal(allowedDirectory(join(root, 'child'), [root]), true);
    assert.equal(allowedDirectory(sibling, [root]), false);
    assert.throws(() => validateBinary('codex.cmd'));
  } finally { t.close(); }
});

test('a session disappearing during discovery does not hide healthy sessions', async () => {
  const c = new CodexClient();
  c.call = async () => ({ data: ['gone', 'healthy'] });
  c.read = async id => {
    if (id === 'gone') throw new RpcError('Thread no longer loaded', false);
    return { id, source: 'cli', cwd: process.cwd(), path: '/synthetic', status: { type: 'idle' } };
  };
  assert.deepEqual((await c.list()).map(s => s.id), ['healthy']);
  c.read = async () => { throw new RpcError('Transport disconnected', true); };
  await assert.rejects(c.list(), /Transport disconnected/u);
});

test('many loaded subagents do not hide later interactive sessions', async () => {
  const client = new CodexClient();
  try {
    await client.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const base = { source: 'cli', cwd: process.cwd(), path: '/synthetic', status: { type: 'idle' } };
    const agents = Array.from({ length: 80 }, (_, index) => ({ ...base, id: `agent-${index}`, parentThreadId: 'root' }));
    await client.call('test/discovery', { threads: [...agents, { ...base, id: 'project-a' }, { ...base, id: 'project-b' }] });
    assert.deepEqual((await client.list()).map(session => session.id), ['project-a', 'project-b']);
  } finally { client.close(); }
});

test('discovery applies project selection before its session cap and warns on true overflow', async () => {
  const client = new CodexClient();
  try {
    await client.connect(process.execPath, [resolve('test/fake-proxy.mjs')]);
    const threads = Array.from({ length: 80 }, (_, index) => ({ id: `thread-${index}`, source: 'cli', cwd: process.cwd(), path: '/synthetic', status: { type: 'idle' } }));
    await client.call('test/discovery', { threads });
    const warnings: number[] = []; client.on('discoveryLimit', (limit: number) => warnings.push(limit));
    assert.deepEqual((await client.list(session => ['thread-78', 'thread-79'].includes(session.id))).map(session => session.id), ['thread-78', 'thread-79']);
    assert.deepEqual(warnings, []);
    assert.equal((await client.list()).length, 64);
    assert.deepEqual(warnings, [64]);
  } finally { client.close(); }
});
