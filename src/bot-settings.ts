import { TelegramError } from './telegram.js';
import { array, integer, object, string, type Telegram } from './types.js';

export const botProfile = { has_topics_enabled: true, allows_users_to_create_topics: false, can_join_groups: false, has_topic_sidebar: false } as const;
type Field = keyof typeof botProfile;
type BotChanges = Partial<Record<Field, boolean>>;
export type BotIdentity = { id: number; username: string } & BotChanges;
const fields = Object.keys(botProfile) as Field[];

export function parseBot(value: unknown): BotIdentity {
  const raw = object(value);
  const id = integer(raw.id);
  if (!id || id < 1 || raw.is_bot !== true) throw new Error('Telegram returned an invalid bot identity.');
  const username = [raw.username, ...array(raw.active_usernames)].map(string).find(name => /^[a-zA-Z0-9_]{1,32}$/u.test(name)) ?? '';
  const bot: BotIdentity = { id, username };
  for (const key of fields) if (typeof raw[key] === 'boolean') bot[key] = raw[key];
  return bot;
}

export function checkWebhook(value: unknown): 'absent' | 'configured' | 'invalid' {
  const url = object(value).url;
  return typeof url !== 'string' ? 'invalid' : url === '' ? 'absent' : 'configured';
}

async function identify(telegram: Telegram, expectedId?: number): Promise<BotIdentity> {
  const bot = parseBot(await telegram.call('getMe'));
  if (expectedId !== undefined && bot.id !== expectedId) {
    throw new Error('Bot identity mismatch. Restore the original bot token or use a separate relay profile for a different bot.');
  }
  return bot;
}

export async function inspectBot(telegram: Telegram, expectedId?: number): Promise<BotIdentity> {
  const bot = await identify(telegram, expectedId);
  const webhook = checkWebhook(await telegram.call('getWebhookInfo'));
  if (webhook === 'invalid') throw new Error('Telegram did not confirm the webhook status. Try again later.');
  if (webhook === 'configured') throw new Error('This bot has a webhook. Use a dedicated bot. The relay will not remove a webhook.');
  return bot;
}

export function botChanges(bot: BotIdentity): BotChanges {
  const changes: BotChanges = {};
  for (const key of fields) if (bot[key] !== undefined && bot[key] !== botProfile[key]) changes[key] = botProfile[key];
  if (changes.has_topics_enabled) changes.allows_users_to_create_topics = botProfile.allows_users_to_create_topics;
  return changes;
}

export function requireTopics(bot: BotIdentity, configured: boolean): void {
  if (bot.has_topics_enabled !== botProfile.has_topics_enabled || (configured && bot.allows_users_to_create_topics !== botProfile.allows_users_to_create_topics)) {
    throw new Error('Private topics not confirmed. Enable private-chat topics and disable user topic creation and deletion in @BotFather, then run npm start -- bot configure.');
  }
}

/** Called only after saving the pairing. Re-read before writing and verify even after a lost response. */
export async function applyBotProfile(telegram: Telegram, botId: number): Promise<BotIdentity> {
  const before = await inspectBot(telegram, botId);
  if (before.has_topics_enabled === undefined || before.allows_users_to_create_topics === undefined) requireTopics(before, true);
  const changes = botChanges(before);
  if (!Object.keys(changes).length) return before;
  try {
    await telegram.call('setMySettings', changes);
  } catch (error) {
    if (!(error instanceof TelegramError) || [401, 409, 429].includes(error.status)) throw error;
    if (error.status > 0 && error.status < 500 && (changes.has_topics_enabled || changes.allows_users_to_create_topics !== undefined)) {
      throw new Error('Telegram rejected setMySettings. Set private topics on and user topic creation off in @BotFather, then run npm start -- bot configure.');
    }
    // Reconcile an unknown outcome or optional-only rejection using a read, never another write.
  }
  const after = await identify(telegram, botId);
  requireTopics(after, true);
  return after;
}
