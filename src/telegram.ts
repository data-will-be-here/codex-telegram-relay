import { setTimeout as delay } from 'node:timers/promises';
import { array, integer, object, string, type Json, type Telegram } from './types.js';
import { type State, type Delivery, type DeliveryContext, type RichDeliveryPart } from './state.js';
import { sessionDirectoryAccess, type Config, type DirectoryAccess } from './config.js';
import { formatMessages, splitFormatted, withoutFormatting, projectHeader, withProjectHeader, type FormattedText } from './format.js';
import { approvalParts } from './approvals.js';
import { AttachmentError, MAX_ATTACHMENT_BYTES } from './attachments.js';
import { richMessages, type RichPart } from './rich.js';
import { WIDGET_HTML, widgetData, widgetSessionCaption } from './widget-template.js';
import { type WidgetDeliveryGuard } from './widget-types.js';
export { splitMessage } from './format.js';

export class TelegramError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number, readonly notSent = false) { super(message); }
}

function failedBeforeConnect(error: unknown): boolean {
  const connectFailure = (value: unknown): boolean => {
    const failure = object(value); const code = string(failure.code);
    return code === 'UND_ERR_CONNECT_TIMEOUT' || ['ENOTFOUND', 'EAI_AGAIN'].includes(code) && failure.syscall === 'getaddrinfo' ||
      ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code) && failure.syscall === 'connect';
  };
  const cause = object(object(error).cause);
  return Array.isArray(cause.errors) && cause.errors.length > 0 ? cause.errors.every(connectFailure) : connectFailure(cause);
}

export function isMissingTopic(error: unknown): error is TelegramError {
  return error instanceof TelegramError && error.status === 400 && /message thread not found|message_thread_id.*invalid|TOPIC_DELETED|TOPIC_ID_INVALID/iu.test(error.message);
}

export class TelegramClient implements Telegram {
  constructor(private readonly token: string, private readonly fetcher: typeof fetch = fetch) {}
  async upload(method: 'sendVideo' | 'sendDocument', params: Json, file: { name: string; bytes: Buffer }, signal: AbortSignal): Promise<unknown> {
    if (method !== 'sendVideo' && method !== 'sendDocument') throw new Error('Invalid upload method.');
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    form.set(method === 'sendVideo' ? 'video' : 'document', new Blob([new Uint8Array(file.bytes)], { type: method === 'sendVideo' ? 'video/mp4' : 'application/octet-stream' }), file.name);
    try {
      const response = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', body: form, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      const result = object(JSON.parse((await boundedBody(response, 2 * 1024 * 1024)).toString('utf8')));
      if (!response.ok || result.ok !== true) {
        throw new TelegramError(`Telegram ${method} failed (${integer(result.error_code) ?? response.status}): ${string(result.description).replaceAll(this.token, '[redacted]').slice(0, 200)}`, integer(result.error_code) ?? response.status, integer(object(result.parameters).retry_after));
      }
      return result.result;
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(`Telegram ${method} connection failed. Delivery may be uncertain.`, 0);
    }
  }
  async call(method: string, params: Json = {}): Promise<unknown> {
    if (!/^[A-Za-z]+$/u.test(method)) throw new Error('Invalid Telegram method.');
    const timeout = method === 'setMessageReaction' ? 2000 : method === 'getUpdates' ? 35_000 :
      method.endsWith('MessageDraft') ? 3000 : /^(?:get|set)MyCommands$/u.test(method) ? 5000 : 15_000;
    let responseReceived = false;
    try {
      const response = await this.fetcher(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeout), redirect: 'error',
      });
      responseReceived = true;
      const body = (await boundedBody(response, 2 * 1024 * 1024)).toString('utf8');
      const result = object(JSON.parse(body));
      if (!response.ok || result.ok !== true) {
        const retry = integer(object(result.parameters).retry_after);
        throw new TelegramError(`Telegram ${method} failed (${integer(result.error_code) ?? response.status}): ${string(result.description).replaceAll(this.token, '[redacted]').slice(0, 200)}`, integer(result.error_code) ?? response.status, retry);
      }
      return result.result;
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      // Never preserve an HTTP error cause: it can contain the credential-bearing URL.
      const notSent = !responseReceived && failedBeforeConnect(error);
      throw new TelegramError(notSent ? `Telegram ${method} could not connect. No request was sent.` :
        `Telegram ${method} connection failed. Delivery may be uncertain.`, 0, undefined, notSent);
    }
  }
  async download(fileId: string): Promise<Buffer> {
    try {
      const file = object(await this.call('getFile', { file_id: fileId }));
      const path = string(file.file_path);
      if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\.[a-zA-Z0-9]+)?$/u.test(path) || Number(file.file_size ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error('Invalid or oversized Telegram file.');
      const response = await this.fetcher(`https://api.telegram.org/file/bot${this.token}/${path}`, { redirect: 'error', signal: AbortSignal.timeout(45_000) });
      if (!response.ok) { await response.body?.cancel(); throw new Error('Download failed.'); }
      return await boundedBody(response, MAX_ATTACHMENT_BYTES);
    } catch {
      // A failed download has no native effect and must never leak its credential-bearing URL.
      throw new AttachmentError('Telegram attachment download failed or exceeded 20 MiB. No instruction was sent.');
    }
  }
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty HTTP response.');
  try {
    if (Number(response.headers.get('content-length') ?? 0) > limit) throw new Error('HTTP response too large.');
    let length = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) throw new Error('HTTP response too large.');
      chunks.push(value);
    }
    return Buffer.concat(chunks, length);
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

class DeliveryCancelled extends Error {}

export class Outbox {
  private widgetSending = false;
  private widgetNextAt = 0;
  private widgetWrites = new Map<string, () => void>();
  private answerWrites = new Map<number, () => void>();
  private nextAnswerWriteAt = 0;
  private persistAnswer(id: number, write: () => void): void {
    const previous = this.answerWrites.get(id);
    if (previous) { this.answerWrites.set(id, () => { previous(); write(); }); return; }
    try { write(); }
    catch { this.answerWrites.set(id, write); this.nextAnswerWriteAt = Date.now() + 1000; }
  }
  private persistWidget(id: string, write: () => void): void {
    try { write(); }
    catch { this.widgetWrites.set(id, write); }
  }
  private acceptWidgetReceipt(id: string, revision: number, messageId: number): void {
    this.persistWidget(id, () => this.state.widgetDelivered(id, revision, messageId, Date.now()));
  }
  constructor(private readonly state: State, private readonly telegram: Telegram,
    private readonly config: Pick<Config, 'ownerId' | 'roots' | 'sessionScope' | 'ignoredThreadIds' | 'newSessions'>, private readonly interval = 1100) {
    state.setDeliveryAccess(context => this.access(context));
  }
  private access(context: DeliveryContext): DirectoryAccess {
    if (context.ownerNotice) return 'allowed';
    const binding = context.topicId === null ? context.sourceThreadId ? this.state.binding(context.sourceThreadId) : undefined : this.state.topic(context.topicId);
    if (context.topicId !== null && (!binding || context.sourceThreadId && binding.threadId !== context.sourceThreadId)) return 'denied';
    if (binding && context.projectCwd && binding.cwd !== context.projectCwd) return 'denied';
    const threadId = context.sourceThreadId ?? binding?.threadId;
    if (threadId && this.config.ignoredThreadIds?.includes(threadId)) return 'denied';
    const cwd = context.projectCwd ?? binding?.cwd;
    return cwd ? sessionDirectoryAccess(cwd, this.config, this.state.ownsScratch(cwd, threadId)) : 'allowed';
  }
  private check(delivery: Delivery, pauseText?: () => void): void {
    const access = delivery.key.startsWith('prompt/approval/') && !this.state.approvalDeliveryActive(delivery.key)
      ? 'denied' : this.access(delivery);
    const retryAt = this.state.deliveryLimit.retryAt(this.config.ownerId);
    if (access === 'allowed' && retryAt <= Date.now()) return;
    if (access !== 'denied') this.persistAnswer(delivery.id, pauseText ?? (() => this.state.retryDelivery(delivery.id, retryAt)));
    else this.state.cancelDelivery(delivery.id);
    throw new DeliveryCancelled();
  }
  private finalPin(delivery: Delivery): { ownerId: number; context: DeliveryContext } | undefined {
    if (!/^(?:final\/|attention\/final-widget-fallback\/final\/)/u.test(delivery.key) || !delivery.sourceThreadId) return;
    const binding = this.state.binding(delivery.sourceThreadId);
    // Keep the first receipt while offline. The pin itself requires a fresh check when dequeued.
    if (this.access(delivery) !== 'denied' && binding?.topicId === delivery.topicId && binding.cwd === delivery.projectCwd)
      return { ownerId: this.config.ownerId, context: delivery };
  }
  private async pinMessage(messageId: number): Promise<{ status: 'pending' | 'pinned' | 'failed' | 'uncertain'; retryAt: number }> {
    try {
      const result = await this.telegram.call('pinChatMessage', { chat_id: this.config.ownerId, message_id: messageId, disable_notification: true });
      if (result !== true) throw new TelegramError('Pin receipt was not confirmed.', 0);
      return { status: 'pinned', retryAt: 0 };
    } catch (error) {
      if (error instanceof TelegramError && (error.notSent || error.status === 429))
        return { status: 'pending', retryAt: error.status === 429 ? this.state.deliveryLimit.defer(this.config.ownerId, error.retryAfter ?? 3) : Date.now() + 3000 };
      console.error(`Relay message pin unavailable (${error instanceof TelegramError ? error.status : 0}); delivery is unaffected.`);
      return { status: error instanceof TelegramError && error.status >= 400 && error.status < 500 ? 'failed' : 'uncertain', retryAt: 0 };
    }
  }
  /** Pinning has its own receipt: failures never invalidate an already delivered activity card. */
  private async pinWidget(guard: WidgetDeliveryGuard): Promise<boolean> {
    const card = this.state.nextWidgetPin(guard.generation, Date.now());
    if (!card || card.messageId === null) return false;
    const context = { topicId: card.binding.topicId, projectCwd: card.binding.cwd, sourceThreadId: card.binding.threadId, ownerNotice: false };
    const ready = (): boolean => {
      if (this.state.widgetCard(card.binding.threadId, card.turnId)?.generation !== guard.generation) return false;
      const access = this.access(context);
      if (access === 'unavailable') this.state.widgetPinResult(card.id, 'pending', Date.now() + 5000);
      if (access === 'denied') this.state.widgetPinResult(card.id, 'cancelled');
      return access === 'allowed';
    };
    if (!ready()) return false;
    try {
      if (!await guard.allowed(card)) { this.state.widgetPinResult(card.id, 'pending', Date.now() + 5000); return false; }
    } catch { this.state.widgetPinResult(card.id, 'pending', Date.now() + 5000); return false; }
    if (!ready()) return false;
    if (!this.state.claimWidgetPin(card.id, card.messageId)) return false;
    const { status, retryAt } = await this.pinMessage(card.messageId);
    this.persistWidget(`pin/${card.id}`, () => this.state.widgetPinResult(card.id, status, retryAt));
    return true;
  }
  /** Durable low-priority widget queue, serialized by the same sender as ordinary output. */
  async flushWidget(guard: WidgetDeliveryGuard): Promise<boolean> {
    const now = Date.now();
    if (this.widgetSending || now < this.widgetNextAt) return false;
    const pendingWrite = this.widgetWrites.entries().next().value;
    if (pendingWrite) {
      const [id, write] = pendingWrite;
      try { write(); this.widgetWrites.delete(id); return true; }
      catch { this.widgetNextAt = now + 3000; return false; }
    }
    let card = this.state.nextWidgetDelivery(guard.generation, now);
    if (!card) {
      this.widgetSending = true;
      try { return await this.pinWidget(guard); } finally { this.widgetSending = false; }
    }
    this.widgetSending = true;
    try {
      const context = { topicId: card.binding.topicId, projectCwd: card.binding.cwd, sourceThreadId: card.binding.threadId, ownerNotice: false };
      const ready = (): boolean => {
        const access = this.access(context);
        if (access === 'unavailable') this.state.widgetResult(card!.id, card!.delivery, Date.now() + 5000);
        if (access === 'denied') this.state.widgetResult(card!.id, 'retired');
        return access === 'allowed';
      };
      if (!ready()) return false;
      if (!await guard.allowed(card)) {
        this.state.widgetResult(card.id, card.delivery, now + 5000); return false;
      }
      // Events, detach or completion may have arrived during native authorization.
      const fresh = this.state.widgetCards(card.binding.threadId).find(current => current.id === card!.id);
      if (!fresh || fresh.generation !== guard.generation || !['new', 'active'].includes(fresh.delivery) ||
          fresh.delivery === 'new' && fresh.snapshot.finishedAt !== null) return false;
      card = fresh;
      if (!ready()) return false;
      const editing = card.messageId !== null;
      const data = widgetData(card);
      if (!this.state.claimWidget(card.id, editing)) return false;
      this.widgetNextAt = now + 1000;
      try {
        if (editing) {
          const result = await this.telegram.call('editMessageWidgetData', { chat_id: this.config.ownerId, message_id: card.messageId, chat_data: data });
          if (result !== true) throw new TelegramError('Widget edit receipt was not confirmed.', 0);
          this.acceptWidgetReceipt(card.id, card.revision, card.messageId!);
        } else {
          const result = object(await this.telegram.call('sendWidget', { chat_id: this.config.ownerId, message_thread_id: card.binding.topicId,
            html: WIDGET_HTML, caption: widgetSessionCaption('Working', card.binding), chat_data: data, allow_queries: false, is_shared: false, disable_notification: true,
            reply_markup: { inline_keyboard: [[{ text: 'Current status', callback_data: `v:${card.token}:d` }, { text: 'Classic for all topics', callback_data: `v:${card.token}:c` }]] } }));
          const id = integer(result.message_id);
          if (!id || id < 1) throw new TelegramError('Widget send receipt was not confirmed.', 0);
          this.acceptWidgetReceipt(card.id, card.revision, id);
        }
      } catch (error) {
        if (editing && error instanceof TelegramError && error.status === 400 && /message is not modified/iu.test(error.message)) {
          this.acceptWidgetReceipt(card.id, card.revision, card.messageId!);
        } else if (error instanceof TelegramError && error.notSent) {
          const next = Date.now() + 3000;
          this.widgetNextAt = next; this.persistWidget(card.id, () => this.state.widgetResult(card!.id, editing ? 'active' : 'new', next, 'before-connect'));
        } else if (error instanceof TelegramError && error.status === 429) {
          const next = Date.now() + Math.max(1, error.retryAfter ?? 3) * 1000;
          this.widgetNextAt = next; this.persistWidget(card.id, () => this.state.widgetResult(card!.id, editing ? 'active' : 'new', next));
        } else if (editing && (!(error instanceof TelegramError) || error.status === 0 || error.status >= 500)) {
          // An edit writes a complete revision to a known message; retries cannot create another card.
          this.persistWidget(card.id, () => this.state.widgetResult(card!.id, 'active', Date.now() + 5000));
        } else {
          const definite = error instanceof TelegramError && error.status >= 400 && error.status < 500;
          const failure = error instanceof TelegramError ? (error.message.includes('receipt was not confirmed') ? 'missing-receipt' :
            error.status === 0 ? 'transport-outcome-unknown' : `http-${error.status}`) : 'unexpected-failure';
          this.persistWidget(card.id, () => {
            this.state.widgetResult(card!.id, definite ? 'disabled' : 'uncertain', 0, failure);
            this.state.setViewMode('classic');
            this.state.enqueue(`attention/widgets/${card!.id}`, card!.binding.topicId, definite ?
            'Widgets are unavailable. Classic view selected for following turns in all topics; replies and approvals continue normally. Use /view widgets to try again when widget support is available.' :
            'Widget delivery could not be confirmed and will not be repeated. Classic view selected for following turns in all topics; replies and approvals continue normally. Use /view widgets to enable cards again.');
            const progress = this.state.widgetCard(card!.binding.threadId, card!.turnId)?.snapshot.summary;
            if (progress) this.state.enqueue(`attention/widget-progress/${card!.id}`, card!.binding.topicId, `Latest progress: ${progress}`, null, card!.binding.cwd, card!.binding.threadId);
          });
        }
      }
      await this.pinWidget(guard);
      return true;
    } finally { this.widgetSending = false; }
  }
  async flushOne(): Promise<boolean> {
    const pending = this.answerWrites.entries().next().value;
    if (pending && Date.now() >= this.nextAnswerWriteAt) {
      try { pending[1](); this.answerWrites.delete(pending[0]); return true; }
      catch { this.nextAnswerWriteAt = Date.now() + 3000; return false; }
    }
    let cancelled = false;
    const paused: DeliveryContext[] = [];
    for (const context of this.state.deliveryContexts()) {
      const access = this.access(context);
      if (access === 'unavailable') paused.push(context);
      if (access === 'denied') { this.state.cancelContext(context); cancelled = true; }
    }
    const retryAt = this.state.deliveryLimit.retryAt(this.config.ownerId);
    if (retryAt > Date.now()) return cancelled;
    const delivery = this.state.next(paused);
    if (retryAt && (!delivery || !/^(?:attention|prompt)\//u.test(delivery.key))) this.state.deliveryLimit.resumeUploads(this.config.ownerId);
    if (!delivery) return cancelled;
    const binding = delivery.topicId === null ? undefined : this.state.topic(delivery.topicId);
    this.state.sending(delivery.id);
    try {
      // Approval cards fence literal commands/diffs and escape justification text before rendering.
      const project = delivery.projectCwd ?? binding?.cwd;
      const approval = delivery.key.startsWith('prompt/approval/');
      const response = /^(?:final|reply|assistant|attention\/(?:async-answer|widget-answer|widget-step))\//u.test(delivery.key);
      const review = !delivery.richPlan && approval ? approvalParts(delivery.text, delivery.key.split('/').at(-1)!, project, delivery.sessionName, delivery.projectLabel) ??
        formatMessages(delivery.text, true, 3500 - projectHeader(project, delivery.sessionName, delivery.projectLabel).length - 2)
          .map(part => withProjectHeader(part, project, delivery.sessionName, delivery.projectLabel)) : undefined;
      if (review) {
        delivery.richPlan = review.map(part => ({ method: 'sendMessage', params: { ...part, link_preview_options: { is_disabled: true } } }));
        this.state.saveRichPlan(delivery.id, delivery.richPlan);
      }
      if (approval && delivery.richPlan) {
        let changed = false;
        for (const part of delivery.richPlan.slice(delivery.nextPart)) {
          if (!Array.isArray(part.params.entities)) continue;
          for (const value of part.params.entities) {
            const entity = object(value);
            if (entity.type === 'spoiler') { entity.type = 'expandable_blockquote'; changed = true; }
          }
        }
        if (changed) this.state.saveRichPlan(delivery.id, delivery.richPlan);
      }
      const rich = !delivery.richPlan && response && !delivery.key.startsWith('attention/final-widget-fallback/') ? richMessages(delivery.text, project, false, delivery.sessionName, delivery.projectLabel) : undefined;
      if (delivery.richPlan || rich) {
        const result = await this.richDelivery(delivery, rich, project, approval);
        if (result.complete) {
          if (approval) this.state.completeApprovalDelivery(delivery.id, delivery.richPlan!.length,
            delivery.nextPart === 0 && delivery.richPlan!.length === 1 && delivery.richPlan![0]!.method === 'sendMessage');
          else this.state.delivered(delivery.id, result.messageId);
        }
        return true;
      }
      const limit = 3500 - projectHeader(project, delivery.sessionName, delivery.projectLabel).length - 2;
      const chunks: (FormattedText & { plain?: boolean })[] = formatMessages(delivery.text, response || approval, limit);
      const textPlan = () => chunks.map((part): RichDeliveryPart => {
        const formatted = withProjectHeader(part, project, delivery.sessionName, delivery.projectLabel);
        return part.plain ? { method: 'sendMessage', params: { text: formatted.text } }
          : { method: 'sendMessage', params: { ...formatted }, fallbackText: part };
      });
      if (chunks.length > 1) this.state.saveRichPlan(delivery.id, textPlan());
      let messageId: number | null = null;
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index]!;
        const { text, entities } = withProjectHeader(chunk, project, delivery.sessionName, delivery.projectLabel);
        const params: Json = { chat_id: this.config.ownerId, text };
        if (!chunk.plain && entities.length) params.entities = entities;
        if (delivery.topicId !== null) params.message_thread_id = delivery.topicId;
        if (index === chunks.length - 1 && delivery.markup) params.reply_markup = delivery.markup;
        const pause = (until = 0) => this.state.pauseTextDelivery(delivery.id, textPlan(), index, messageId, until);
        try {
          this.check(delivery, index === 0 ? undefined : pause);
          messageId = integer(object(await this.telegram.call('sendMessage', params)).message_id) ?? null;
          if ((chunks.length > 1 || delivery.key.startsWith('attention/final-widget-fallback/') ||
              delivery.key.startsWith('final/') && delivery.markup) && (!messageId || messageId < 1)) throw new TelegramError('Result text receipt was not confirmed.', 0);
        } catch (error) {
          if (error instanceof TelegramError && error.status === 429) {
            const until = this.state.deliveryLimit.defer(this.config.ownerId, error.retryAfter ?? 2);
            this.persistAnswer(delivery.id, () => pause(until));
            return true;
          }
          // A definite 400 entity rejection sent no message. Retry only that chunk without markup.
          if (!(error instanceof TelegramError) || error.status !== 400 || chunk.plain ||
              !/can't parse entities|entity.*(?:URL|offset|length|invalid)|wrong HTTP URL/iu.test(error.message)) throw error;
          chunks.splice(index, 1, ...formatMessages(withoutFormatting(chunk), false, limit).map(part => ({ ...part, plain: true })));
          if (chunks.length > 1) this.state.saveRichPlan(delivery.id, textPlan());
          index--; continue;
        }
        if (chunks.length > 1) this.state.acceptRichPart(delivery.id, index, messageId);
        if (index === 0 && messageId !== null) {
          const first = messageId;
          this.persistAnswer(delivery.id, () => this.state.rememberFinalPin(delivery.id, first, this.finalPin(delivery)));
        }
        if (this.interval > 0) await delay(this.interval);
      }
      this.state.delivered(delivery.id, messageId);
    } catch (error) {
      if (error instanceof DeliveryCancelled) return true;
      if (binding && isMissingTopic(error)) {
        this.state.missingTopic(binding);
        return true;
      }
      // Neither timeouts nor partial multi-part sends authorize blindly replaying a message.
      this.state.uncertain(delivery.id);
      if (delivery.richPlan?.[0]?.screen && !delivery.key.startsWith('prompt/approval/'))
        this.state.enqueueOwnerNotice(`notice/screen-delivery/${delivery.id}`, delivery.topicId,
          'Screen delivery could not be confirmed. Check the existing messages or send the command again to reopen its controls.');
      throw error;
    }
    return true;
  }

  private async richDelivery(delivery: Delivery, rich: RichPart[] | undefined, project?: string | null, approval = false): Promise<{ messageId: number | null; complete: boolean }> {
    const result = this.state.isWidgetAnswer(delivery.key);
    const parts: RichDeliveryPart[] = delivery.richPlan ?? rich!.map(part => ({
      method: 'sendRichMessage', params: { rich_message: part.richMessage }, fallback: part.fallback,
    }));
    const screen = parts[0]?.screen;
    if (!delivery.richPlan) this.state.saveRichPlan(delivery.id, parts);
    let messageId: number | null = delivery.messageId;
    for (let index = delivery.nextPart; index < parts.length; index++) {
      const part = parts[index]!;
      if (part.method === 'pinChatMessage') {
        this.check(delivery);
        const target = integer(part.params.message_id);
        const context = part.pinContext;
        if (parts.length !== 1 || !target || target < 1 || part.params.chat_id !== this.config.ownerId || !delivery.key.startsWith('notice/final-pin/final/') ||
            !context || context.threadId !== delivery.sourceThreadId || context.topicId !== delivery.topicId || context.cwd !== delivery.projectCwd) {
          this.state.cancelDelivery(delivery.id); return { messageId: null, complete: false };
        }
        const outcome = await this.pinMessage(target);
        this.persistAnswer(delivery.id, () => {
          if (outcome.status === 'pending') this.state.retryDelivery(delivery.id, outcome.retryAt);
          else if (outcome.status === 'pinned') this.state.delivered(delivery.id, target);
          else if (outcome.status === 'uncertain') this.state.finalPinUncertain(delivery.id);
          else this.state.cancelDelivery(delivery.id);
        });
        return { messageId: target, complete: false };
      }
      if (part.method === 'deleteMessage') {
        this.check(delivery);
        const id = integer(part.params.message_id);
        if (parts.length !== 1 || !id || id < 1 || part.params.chat_id !== this.config.ownerId ||
            delivery.key !== `notice/widget-pin-cleanup/${this.config.ownerId}/${id}`) {
          this.state.cancelDelivery(delivery.id); return { messageId: null, complete: false };
        }
        try {
          const deleted = await this.telegram.call('deleteMessage', { chat_id: this.config.ownerId, message_id: id });
          if (deleted !== true) throw new TelegramError('Pin notice deletion receipt was not confirmed.', 0);
        } catch (error) {
          const missing = error instanceof TelegramError && error.status === 400 && /message to delete not found|MESSAGE_ID_INVALID/iu.test(error.message);
          if (!missing) {
            if (!(error instanceof TelegramError) || error.status === 0 || error.status === 429 || error.status >= 500) {
              const retryAt = error instanceof TelegramError && error.status === 429 ? this.state.deliveryLimit.defer(this.config.ownerId, error.retryAfter ?? 3) : Date.now() + 3000;
              this.persistAnswer(delivery.id, () => this.state.retryDelivery(delivery.id, retryAt));
            } else {
              this.state.cancelDelivery(delivery.id);
              console.error(`Pin service message cleanup unavailable (${error.status}); the activity card remains pinned.`);
            }
            return { messageId: null, complete: false };
          }
        }
        this.persistAnswer(delivery.id, () => this.state.delivered(delivery.id, null));
        return { messageId: null, complete: false };
      }
      const params = { ...part.params, chat_id: this.config.ownerId } as Json;
      if (delivery.topicId !== null) params.message_thread_id = delivery.topicId;
      if ((!approval || parts.length === 1 && part.method === 'sendMessage') && index === parts.length - 1 && delivery.markup) {
        // Keep a widget's existing Text version reader alongside a one-use continuation.
        params.reply_markup = delivery.key.startsWith('final/') && params.reply_markup ?
          { inline_keyboard: [...array(object(params.reply_markup).inline_keyboard), ...array(delivery.markup.inline_keyboard)] } : delivery.markup;
      }
      try {
        this.check(delivery);
        const sent = part.method === 'sendDocument' ? await this.uploadResultDocument(part, params) : await this.telegram.call(part.method, params);
        messageId = integer(object(sent).message_id) ?? null;
        if ((parts.length > 1 || result || approval || screen || delivery.key.startsWith('attention/final-widget-fallback/') ||
            delivery.key.startsWith('final/') && delivery.markup) && (!messageId || messageId < 1)) throw new TelegramError('Review/result part receipt was not confirmed.', 0);
      } catch (error) {
        if (error instanceof DeliveryCancelled) throw error;
        if (error instanceof TelegramError && (error.status === 429 || (result || screen || approval) && error.notSent)) {
          const retryAt = error.status === 429 ? this.state.deliveryLimit.defer(this.config.ownerId, error.retryAfter ?? 3) : Date.now() + 3000;
          if (approval) this.persistAnswer(delivery.id, () => this.state.pauseApprovalPart(delivery.id, index, retryAt));
          else this.persistAnswer(delivery.id, () => this.state.retryDelivery(delivery.id, retryAt));
          return { messageId, complete: false };
        }
        if (screen && part.method === 'sendWidget') {
          const rejected = error instanceof TelegramError && [400, 404].includes(error.status) && !isMissingTopic(error);
          if (!rejected) throw error;
          const converted = parts.slice(index).flatMap((item): RichDeliveryPart[] => {
            if (item.method !== 'sendWidget' || !item.fallbackText) return [item];
            return splitFormatted(item.fallbackText, 3300).map((text, chunk) => ({ method: 'sendMessage',
              ...(chunk === 0 && item.screen ? { screen: item.screen } : {}), params: {
                ...withProjectHeader(text, project, delivery.sessionName, delivery.projectLabel),
                ...(item.params.reply_parameters ? { reply_parameters: item.params.reply_parameters } : {}),
                link_preview_options: { is_disabled: true }, disable_notification: index > 0 || chunk > 0,
              } }));
          });
          parts.splice(index, parts.length - index, ...converted);
          this.persistAnswer(delivery.id, () => { this.state.saveRichPlan(delivery.id, parts); this.state.retryDelivery(delivery.id, Date.now()); });
          return { messageId, complete: false };
        }
        // A definite native-table rejection can safely change only this unsent part to a generated attachment.
        if (part.method === 'sendRichMessage' && part.tableDocument && error instanceof TelegramError && [400, 404].includes(error.status) && !isMissingTopic(error)) {
          part.method = 'sendDocument';
          part.document = { name: 'table.html', html: part.tableDocument };
          part.params = { caption: part.tableCaption ?? 'Table (HTML)', disable_notification: part.params.disable_notification,
            ...(part.params.reply_markup ? { reply_markup: part.params.reply_markup } : {}) };
          delete part.tableDocument;
          this.persistAnswer(delivery.id, () => { this.state.saveRichPlan(delivery.id, parts); this.state.retryDelivery(delivery.id, Date.now()); });
          return { messageId, complete: false };
        }
        const unknownResult = result && (!(error instanceof TelegramError) || error.status === 0 || error.status >= 500);
        if ((part.method === 'sendWidget' && part.fallback !== undefined || unknownResult) && !isMissingTopic(error)) {
          const rejected = error instanceof TelegramError && error.status >= 400 && error.status < 500;
          if (!rejected) {
            this.persistAnswer(delivery.id, () => this.state.fallbackWidgetAnswer(delivery.id));
            return { messageId, complete: false };
          }
          const limit = 3500 - projectHeader(project, delivery.sessionName, delivery.projectLabel).length - 2;
          const remaining = parts.slice(index).flatMap((item): RichDeliveryPart[] => {
            if (item.method !== 'sendWidget') return [item];
            const text = item.fallbackText ? splitFormatted(item.fallbackText, limit) : formatMessages(item.fallback ?? delivery.text, true, limit);
            return text.map((chunk, chunkIndex) => {
              const meta = item.resultMeta;
              const label = meta ? meta.total === 1 && text.length > 1 ? `Part ${chunkIndex + 1}/${text.length}` : `Part ${meta.part}/${meta.total}${chunkIndex ? ' (continued)' : ''}` : '';
              const heading = [chunkIndex === 0 ? meta?.completion : undefined, label].filter(Boolean).join('\n');
              const prefix = heading ? heading + '\n\n' : '';
              const formatted = { text: prefix + chunk.text, entities: chunk.entities.map(entity => ({ ...entity, offset: entity.offset + prefix.length })) };
              return { method: 'sendMessage', params: {
              ...withProjectHeader(formatted, project, delivery.sessionName, delivery.projectLabel), link_preview_options: { is_disabled: true },
              disable_notification: chunkIndex > 0 || item.params.disable_notification === true,
              ...(chunkIndex === text.length - 1 && item.params.reply_markup ? { reply_markup: item.params.reply_markup } : {}),
            } }; });
          });
          parts.splice(index, parts.length - index, ...remaining);
          this.persistAnswer(delivery.id, () => {
            if (delivery.sourceThreadId) this.state.setViewMode('classic');
            this.state.saveRichPlan(delivery.id, parts); this.state.retryDelivery(delivery.id, Date.now());
          });
          return { messageId, complete: false };
        }
        if (part.method === 'sendMessage' && Array.isArray(part.params.entities) && error instanceof TelegramError && error.status === 400 &&
            /can't parse entities|entity.*(?:URL|offset|length|invalid)|wrong HTTP URL/iu.test(error.message)) {
          if (part.fallbackText) {
            const limit = 3500 - projectHeader(project, delivery.sessionName, delivery.projectLabel).length - 2;
            const plain = formatMessages(withoutFormatting(part.fallbackText), false, limit);
            parts.splice(index, 1, ...plain.map((chunk): RichDeliveryPart => ({
              method: 'sendMessage', params: { text: withProjectHeader(chunk, project, delivery.sessionName, delivery.projectLabel).text },
            })));
          } else delete part.params.entities;
          this.state.saveRichPlan(delivery.id, parts);
          index--; continue;
        }
        const rejectedRich = error instanceof TelegramError && [400, 404].includes(error.status) &&
          /can't parse|\bunknown method\b|\bmethod (?:is )?not found\b|\brich[ _]message.*(?:invalid|unsupported|not supported|too|limit)|\b(?:table|block).*(?:invalid|too|limit)|\bmessage is too long\b/iu.test(error.message);
        if (part.method !== 'sendRichMessage' || part.fallback === undefined || !rejectedRich || isMissingTopic(error)) throw error;
        const limit = 3500 - projectHeader(project, delivery.sessionName, delivery.projectLabel).length - 2;
        parts.splice(index, 1, ...formatMessages(part.fallback, false, limit).map(chunk => {
          const formatted = withProjectHeader(chunk, project, delivery.sessionName, delivery.projectLabel);
          return { method: 'sendMessage' as const, params: { ...formatted, link_preview_options: { is_disabled: true } } };
        }));
        this.state.saveRichPlan(delivery.id, parts);
        index--; continue;
      }
      if (approval) {
        if (messageId === null) throw new TelegramError('Approval part receipt was not confirmed.', 0);
        if (!this.state.acceptApprovalPart(delivery.id, index, messageId)) throw new DeliveryCancelled();
      } else if ((result || screen) && messageId !== null) {
        const receipt = messageId;
        const write = (): void => {
          this.state.acceptRichPart(delivery.id, index, receipt, this.finalPin(delivery));
          if (index === parts.length - 1) this.state.delivered(delivery.id, receipt);
          else this.state.retryDelivery(delivery.id, Date.now() + this.interval);
        };
        this.persistAnswer(delivery.id, write);
        return { messageId, complete: false };
      } else this.state.acceptRichPart(delivery.id, index, messageId, this.finalPin(delivery));
      if (this.interval > 0) await delay(this.interval);
      if (approval && index < parts.length - 1) return { messageId, complete: false };
    }
    return { messageId, complete: true };
  }

  private uploadResultDocument(part: RichDeliveryPart, params: Json): Promise<unknown> {
    if (!part.document || !this.telegram.upload) throw new Error('Generated table upload is unavailable.');
    return this.telegram.upload('sendDocument', params, { name: part.document.name, bytes: Buffer.from(part.document.html, 'utf8') }, new AbortController().signal);
  }
}
