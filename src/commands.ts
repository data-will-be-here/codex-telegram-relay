import { array, object, string, type Telegram } from './types.js';
import { TelegramError } from './telegram.js';

const commands = [
  { command: 'help', args: '', en: 'Show available relay commands' },
  { command: 'status', args: '', en: 'Show connection, message mode and streaming status' },
  { command: 'limits', args: '', en: 'Show remaining Codex account limits and reset times' },
  { command: 'sessions', args: '', en: 'Show saved topics, session IDs and connection status' },
  { command: 'close', args: '', en: 'Close an idle Codex session and keep its history' },
  { command: 'new', args: '[PATH]', en: 'Start a conversation or open a project folder' },
  { command: 'clear', args: '', en: 'Start fresh in this topic and keep history, model and permissions' },
  { command: 'stop', args: '', en: 'Stop the current Codex turn in this topic' },
  { command: 'rename', args: '[NEW NAME]', en: 'Rename this topic or restore its default name' },
  { command: 'model', args: '', en: 'Choose model, reasoning and speed for this session and /new' },
  { command: 'permissions', args: '', en: 'Choose access and approval review for this session and /new' },
  { command: 'view', args: 'classic|widgets', en: 'Choose Classic or experimental Widgets for all topics' },
  { command: 'mode', args: 'all|compact', en: 'Choose all assistant messages or compact replies' },
  { command: 'stream', args: 'on|off', en: 'Enable or disable live answer previews' },
  { command: 'questions', args: '', en: 'Show pending questions with answer buttons' },
  { command: 'approvals', args: '', en: 'Restore pending approval cards in this topic' },
  { command: 'bind', args: 'SESSION_ID', en: 'Bind this topic to a session: /bind SESSION_ID', advanced: true },
  { command: 'repair', args: 'SESSION_ID', en: 'Retry topic creation: /repair SESSION_ID', advanced: true },
] as const;

export function commandHelp(): string {
  return 'Codex Telegram Relay\n\nOpen a project topic and send a message to its existing Codex session.\n' +
    commands.map(c => `/${c.command}${c.args ? ' ' + c.args : ''} — ${c.en}`).join('\n');
}

/** Sync only the owner's chat. Menu registration is optional and never changes authorization. */
export async function syncCommandMenu(telegram: Telegram, ownerId: number, options: { setup?: boolean } = {}): Promise<boolean> {
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return false;
  let synced = true;
  // Overwrite the legacy Russian scope too, so existing installations use English consistently.
  for (const language of ['', 'ru'] as const) {
    const scope = { type: 'chat', chat_id: ownerId };
    const desired = commands.filter(c => !('advanced' in c && c.advanced)).map(c => ({ command: c.command, description: c.en }));
    try {
      const current = array(await telegram.call('getMyCommands', { scope, language_code: language })).map(object);
      if (current.length === desired.length && current.every((c, i) => c.command === desired[i]!.command &&
          string(c.description) === desired[i]!.description && c.is_ephemeral !== true)) continue;
      if (await telegram.call('setMyCommands', { scope, language_code: language, commands: desired }) !== true) synced = false;
    } catch (error) {
      if (error instanceof TelegramError && (error.status === 429 || error.status === 401)) {
        if (options.setup) throw error;
        return false;
      }
      // Continue with the other language; failed or uncertain idempotent settings can be retried next start.
      synced = false;
    }
  }
  return synced;
}
