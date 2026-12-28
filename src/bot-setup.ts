import { randomBytes } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { applyBotProfile, botChanges, inspectBot, type BotIdentity } from './bot-settings.js';
import { assertFreshSetup, botSetupDeadline, readBotToken, readConfig, saveConfig, savePrePairingPause, updateConfig, type Config } from './config.js';
import { syncCommandMenu } from './commands.js';
import { withProjectHeader } from './format.js';
import { acquireRelayLock } from './relay-lock.js';
import { TelegramClient, TelegramError } from './telegram.js';
import { integer, object, type Telegram } from './types.js';

const resume = 'npm start -- bot configure';

function describe(bot: BotIdentity): void {
  console.log(`Dedicated bot: ${bot.username ? '@' + bot.username : 'no public username'} (ID ${bot.id}). Use only a bot you control.`);
  console.log('Bot-wide settings: private topics on, user creation and deletion of topics off, group invitations off, topic sidebar off.');
  const changes = Object.entries(botChanges(bot)).map(([key, value]) => `${key}=${value}`);
  console.log('Known changes: ' + (changes.join(', ') || 'none'));
  console.log('For owner-only access, enable Restrict Bot Usage in @BotFather if available. Pair from the bot owner account and keep the exceptions list empty. This token cannot verify that setting.');
}

async function pair(telegram: Telegram, bot: BotIdentity): Promise<{ ownerId: number; pairingUpdateId: number }> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const answer = await terminal.question('Press Enter to begin pairing only if this bot is dedicated to the relay. Otherwise type cancel: ');
    if (answer.trim()) throw new Error('Pairing cancelled. No updates requested.');
  } finally { terminal.close(); }
  const code = randomBytes(12).toString('hex');
  console.log('Starting with this one-time code pairs your account and applies these settings to the whole bot. Keep the link and code private.');
  if (bot.username) console.log(`Open https://t.me/${bot.username}?start=${code} and press Start, or use the manual command below.`);
  console.log(`Send /start ${code} to ${bot.username ? '@' + bot.username : 'this bot'} in a PRIVATE chat within 5 minutes.`);
  const deadline = Date.now() + 5 * 60_000;
  let offset: number | undefined;
  while (Date.now() < deadline) {
    const updates = await telegram.call('getUpdates', { offset, timeout: 20, allowed_updates: ['message'] });
    if (!Array.isArray(updates)) throw new Error('Invalid Telegram updates. Pairing stopped.');
    if (Date.now() >= deadline) break;
    let match: { ownerId: number; pairingUpdateId: number } | undefined;
    for (const raw of updates) {
      const update = object(raw);
      const id = integer(update.update_id);
      if (id === undefined || id < 0 || id >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid Telegram update ID. Pairing stopped.');
      offset = id + 1;
      const message = object(update.message), from = object(message.from), chat = object(message.chat);
      const ownerId = integer(from.id);
      if (message.text !== `/start ${code}` || chat.type !== 'private' || from.is_bot !== false || !ownerId || ownerId < 1 || ownerId !== chat.id) continue;
      if (match && match.ownerId !== ownerId) throw new Error('Different users sent the pairing code. Run setup again with a fresh code.');
      match ??= { ownerId, pairingUpdateId: id };
    }
    if (match) return match;
  }
  throw new Error('Pairing timed out. No configuration saved.');
}

function checkCooldown(home: string, config?: Config): void {
  const remaining = botSetupDeadline(home, config) - Date.now();
  if (remaining > 0) throw new Error(`Telegram asked to wait. Try ${config ? resume : 'setup'} again in ${Math.ceil(remaining / 1000)} seconds.`);
}

function connectionError(error: unknown): never {
  if (!(error instanceof TelegramError)) throw error;
  if (error.status === 401) throw new Error('Telegram rejected this bot token. Check it locally.');
  if (error.status === 409) throw new Error('Another application is using the bot. Stop the other consumer first.');
  if (error.status === 429) throw new Error(`Telegram asked to wait. Try again in ${Math.max(1, error.retryAfter ?? 3)} seconds.`);
  throw new Error(`Telegram check unavailable (${error.status || 'connection'}). Check the connection and bot settings.`);
}

async function finish(home: string, telegram: Telegram, botId: number, ownerId: number): Promise<void> {
  const profile = await applyBotProfile(telegram, botId);
  updateConfig(home, config => {
    if (config.botId !== botId || config.ownerId !== ownerId || !config.botSetup) throw new Error('The saved pairing changed.');
    config.botSetup.pending = false;
    delete config.botSetup.retryAt;
  });
  console.log('Private topics enabled. Only the bot can create and delete topics.');
  if (profile.can_join_groups !== false) console.error('Group invitations are not confirmed off. Check @BotFather.');
  if (profile.has_topic_sidebar !== false) console.error('Topic sidebar is not confirmed off. Check @BotFather.');
  if (await syncCommandMenu(telegram, ownerId, { setup: true })) console.log('Owner command menu synchronized.');
  else console.error('Owner command menu not confirmed. Start the relay to retry.');
}

async function welcome(telegram: Telegram, config: Config): Promise<void> {
  const greeting = object(await telegram.call('sendMessage', {
    chat_id: config.ownerId,
    ...withProjectHeader({ text: `Paired with your local Codex Telegram Relay. Start the relay on your computer to connect ${config.sessionScope === 'all' ? 'all interactive Codex sessions, including future projects' : 'the selected projects'}.`, entities: [] }),
  }).catch(error => {
    if (error instanceof TelegramError && (error.status === 429 || error.status === 401)) throw error;
    return undefined;
  }));
  if ((integer(greeting.message_id) ?? 0) < 1 || object(greeting.chat).id !== config.ownerId) {
    throw new Error('Delivery of the welcome message was not confirmed. Your pairing is saved. Check Telegram. You do not need to repeat setup.');
  }
  console.log('Telegram confirmed the welcome message.');
}

/** Acquires the same lock as start, but never opens the message queue or connects to Codex for repairs. */
export async function configureBot(home: string, setup?: { token: string; selected: Omit<Config, 'ownerId'> }): Promise<void> {
  const release = acquireRelayLock(home);
  let pairedId: number | undefined;
  try {
    if (setup) assertFreshSetup(home);
    let saved = setup ? undefined : readConfig(home);
    checkCooldown(home, saved);
    pairedId = saved?.botId;
    const token = setup?.token ?? readBotToken(home);
    const telegram = new TelegramClient(token);
    const bot = await inspectBot(telegram, pairedId);
    describe(bot);
    if (setup) {
      const match = await pair(telegram, bot);
      saved = { ...setup.selected, ownerId: match.ownerId, botId: bot.id,
        botSetup: { version: 1, pending: true, pairingUpdateId: match.pairingUpdateId } };
      saveConfig(home, saved, token);
      pairedId = bot.id;
      console.log('Pairing saved locally.');
    } else {
      if (!saved?.botId) {
        if (!stdin.isTTY || !stdout.isTTY) throw new Error('Legacy pairing. Run bot configure in an interactive terminal to confirm the bot identity.');
        const terminal = createInterface({ input: stdin, output: stdout });
        try {
          const answer = await terminal.question('Confirm this is your original bot. Enter its numeric bot ID to apply settings, or press Enter to cancel: ');
          if (answer.trim() !== String(bot.id)) throw new Error('Bot configuration cancelled.');
        } finally { terminal.close(); }
      }
      saved = updateConfig(home, current => {
        if (current.ownerId !== saved?.ownerId || current.botId !== saved.botId || readBotToken(home) !== token) throw new Error('Pairing changed. Check the original profile.');
        current.botId = bot.id;
        current.botSetup = { ...current.botSetup, version: 1, pending: true };
      });
      pairedId = bot.id;
    }
    await finish(home, telegram, pairedId, saved.ownerId);
    console.log('Check the connection with npm start -- doctor.\nStart the relay with npm start.');
    if (setup) await welcome(telegram, saved);
  } catch (error) {
    if (error instanceof TelegramError && error.status === 429) {
      const retryAt = Math.min(Number.MAX_SAFE_INTEGER, Date.now() + Math.max(1, error.retryAfter ?? 3) * 1000);
      if (pairedId !== undefined && readConfig(home).botSetup) {
        updateConfig(home, current => {
          if (current.botId === pairedId && current.botSetup) current.botSetup.retryAt = retryAt;
        });
        if (!readConfig(home).botSetup?.pending) console.error('Bot settings saved. After the pause run npm start to sync the menu. The welcome message will not be retried.');
      } else savePrePairingPause(home, retryAt);
    }
    if (pairedId !== undefined) {
      if (readConfig(home).botSetup?.pending) console.error(`Pairing saved. To finish settings, run ${resume}. Do not repeat setup.`);
    }
    connectionError(error);
  } finally { release(); }
}
