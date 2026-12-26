import { CodexClient } from './codex.js';
import { connectCodex } from './codex-connection.js';
import { latestCodexVersion } from './codex-release.js';
import { configExists, dataDirectory, readBotToken, readConfig, sessionDirectoryAccess, type Config } from './config.js';
import { readDoctorState, type DoctorState } from './doctor-state.js';
import { relayVersion } from './runtime-info.js';
import { TelegramClient, TelegramError } from './telegram.js';
import { object, string } from './types.js';

function failure(error: unknown): string {
  if (!(error instanceof TelegramError) || !error.status) return 'connection or response unavailable';
  if (error.status === 401) return 'authorization rejected. Check the local bot token';
  if (error.status === 429) return 'rate limited. Try again later';
  return `Telegram returned ${error.status}`;
}

async function checkTelegram(home: string, redact: boolean): Promise<boolean> {
  let token: string;
  try { token = readBotToken(home); }
  catch {
    console.error('Bot API: not checked — the local bot token is missing, unreadable or invalid.\nWebhook: not checked.');
    return false;
  }
  const telegram = new TelegramClient(token);
  const [identity, webhook] = await Promise.allSettled([telegram.call('getMe'), telegram.call('getWebhookInfo')]);
  let ok = true;
  if (identity.status === 'rejected') {
    console.error(`Bot API: FAILED — ${failure(identity.reason)}.\nPrivate topics: not verified.`);
    ok = false;
  } else {
    const me = object(identity.value);
    if (me.is_bot !== true) { console.error('Bot API: FAILED — unexpected getMe response.'); ok = false; }
    else {
      console.log(`Bot API: OK${!redact && me.username ? ' @' + string(me.username) : ''}`);
      if (me.has_topics_enabled === true) console.log('Private topics: OK');
      else { console.error('Private topics: FAILED — enable private-chat topics in @BotFather.'); ok = false; }
    }
  }
  if (webhook.status === 'rejected') { console.error(`Webhook: FAILED — ${failure(webhook.reason)}.`); return false; }
  const url = object(webhook.value).url;
  if (typeof url !== 'string') { console.error('Webhook: FAILED — unexpected getWebhookInfo response.'); return false; }
  if (url) { console.error('Webhook: FAILED — already configured. Use a dedicated bot for polling.'); return false; }
  console.log('Webhook: OK (none configured)');
  return ok;
}

function pendingAge(at: number | null): string {
  if (at === null) return 'unavailable';
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h`;
  return minutes ? `${minutes}m` : '<1m';
}

function reportStorage({ storage, pending }: DoctorState): void {
  const { databaseBytes, walBytes, outbox, files, cachedReplies, sessionRecords, closedMenus } = storage;
  console.log(`SQLite: ${databaseBytes} bytes, WAL: ${walBytes} bytes`);
  for (const [label, queue] of [['Outbox', outbox], ['File jobs', files]] as const) {
    if (queue) console.log(`${label}: ${queue.rows} rows` + (queue.pending ? `, oldest pending ${pendingAge(queue.oldestPendingAt)}` : ''));
  }
  if (pending > outbox.pending) console.log(`Pending finals without timestamps: ${pending - outbox.pending}`);
  if (cachedReplies) console.log(`Cached replies: ${cachedReplies.count}` + (cachedReplies.textBytes === null ? '' : ` (${cachedReplies.textBytes} text bytes)`));
  const records = [];
  if (sessionRecords !== null) records.push(`Session creation records: ${sessionRecords}`);
  if (closedMenus !== null) records.push(`closed rename menus: ${closedMenus}`);
  if (records.length) console.log(records.join(', '));
}

function checkQueues(home: string, redact: boolean, ownerId?: number): DoctorState | undefined | null {
  try {
    const state = readDoctorState(home, { redact, ownerId });
    if (!state) console.log('Queues: no local database yet.');
    else {
      reportStorage(state);
      console.log(`Incoming: ${state.incoming.notSent} not_sent, ${state.incoming.rejected} rejected, ${state.incoming.uncertain} uncertain`);
      console.log(`Messages: ${state.pending} pending, ${state.uncertain} uncertain`);
      console.log(`Files: ${state.pendingFiles} pending, ${state.uncertainFiles} uncertain`);
      console.log(`In progress or interrupted: ${state.inProgress}`);
      if (state.pauseSeconds) console.log(`Delivery paused: ${state.pauseSeconds} seconds remaining`);
      if (state.inProgress || state.uncertain || state.uncertainFiles) console.log('Check Telegram and Codex before retrying an operation without a confirmed outcome.');
    }
    return state;
  } catch {
    console.error('Queues: unavailable. Check access to local state and retry after startup or shutdown finishes.');
    return null;
  }
}

async function checkCodex(configured: Config | undefined, args: string[], state: DoctorState | undefined | null): Promise<boolean> {
  const config: Config = configured ?? { version: 1, ownerId: 1, roots: [], sessionScope: 'all', codexBinary: '', codexSelection: { mode: 'auto' } };
  const index = args.indexOf('--codex-bin');
  const override = index < 0 ? undefined : args[index + 1];
  if (index >= 0 && !override) { console.error('Codex: FAILED — --codex-bin requires an absolute native executable path.'); return false; }
  if (args.includes('--codex-auto') && !override) config.codexSelection = { mode: 'auto' };
  const selection = await connectCodex(config, { createClient: () => new CodexClient(), ...(override ? { override } : {}) });
  const codex = selection.client;
  try {
    const info = codex.runtimeInfo();
    console.log(`Proxy: ${info.proxyVersion ?? 'unknown'}\nDaemon: ${info.daemonVersion ?? 'unknown'}\nAPI: ${info.compatibility}`);
    const redact = args.includes('--redact');
    console.log(`Selection: ${selection.config.codexSelection?.mode ?? 'fixed (legacy)'}; source: ${selection.candidate.source}${selection.fallback ? ' (fallback)' : ''}`);
    if (!redact) console.log(`Executable: ${selection.candidate.binary}`);
    console.log('Native shared-daemon connection: OK');
    let limited = false;
    let unavailable = 0;
    codex.once('discoveryLimit', () => { limited = true; });
    codex.on('sessionUnavailable', () => { unavailable++; });
    const sessions = await codex.list();
    console.log(`Loaded interactive sessions: ${sessions.length}`);
    if (unavailable) console.log(`Session metadata unavailable: ${unavailable}. The list is incomplete.`);
    if (limited) console.log(`Discovery limit: showing the first ${sessions.length} sessions before project filtering. The relay filters before applying the limit.`);
    for (const session of redact ? [] : sessions) {
      const access = configured && sessionDirectoryAccess(session.cwd, configured, state?.ownsScratch(session.cwd, session.id));
      const reason = !configured ? '' : configured.ignoredThreadIds?.includes(session.id) ? ' [ignored]' :
        access === 'allowed' ? ' [eligible]' : access === 'unavailable' ? ' [folder unavailable]' :
        state === null ? ' [eligibility unknown]' : ' [project not selected]';
      console.log(`  ${session.id.slice(0, 8)}  ${session.status}  ${session.cwd}${reason}`);
    }
    if (configured && selection.changed) console.log('A verified Codex selection is available. Start will save it after the shared-daemon check.');
    return true;
  } catch {
    console.error('Session discovery: FAILED — could not list loaded sessions.');
    return false;
  } finally { codex.close(); }
}

export async function doctor(args: string[]): Promise<void> {
  const home = dataDirectory();
  console.log(`Relay: ${relayVersion}`);
  let configured: Config | undefined;
  try { if (configExists(home)) configured = readConfig(home); }
  catch {
    checkQueues(home, true);
    console.error('Configuration: FAILED — cannot read valid local settings. Codex and Telegram checks skipped.');
    process.exitCode = 1;
    return;
  }
  const state = checkQueues(home, args.includes('--redact'), configured?.ownerId);
  if (configured) {
    console.log(`Configuration: OK (owner configured, project roots: ${configured.roots.length})`);
    console.log(`Session discovery: ${configured.sessionScope === 'all' ? 'automatic (all projects)' : 'selected projects'}`);
  } else console.log('Bot configuration: not yet created. Run setup.');
  const [native, bot] = await Promise.all([
    checkCodex(configured, args, state).catch(() => {
      console.error('Codex: FAILED — check the native executable and start a Codex session with a shared daemon.');
      return false;
    }),
    configured ? checkTelegram(home, args.includes('--redact')) : true,
  ]);
  if (args.includes('--check-codex-update')) {
    const latest = await latestCodexVersion();
    console.log(`Latest stable Codex: ${latest ?? 'unavailable'} (public metadata only; nothing installed).`);
  }
  console.log('No threads resumed, no model turns started, no settings changed.');
  if (!native || !bot || state === null) process.exitCode = 1;
}
