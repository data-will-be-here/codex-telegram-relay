import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { approvalCardIdentity, approvalIdentity, approvalMessage, approvalDisplayMessage, approvalOverview, approvalDetailsMessage } from './approvals.js';
import { allowedSessionDirectory, sessionDirectoryAccess, type Config } from './config.js';
import { FirstMessageRequiredError, isMissingThread, RECENT_TURNS, RpcError } from './codex.js';
import { Drafts } from './drafts.js';
import { commandHelp } from './commands.js';
import { State, DeliveryQueueFullError, FILE_TOO_LARGE, fileReviewError, type ApprovalCard } from './state.js';
import { Topics } from './topics.js';
import { TopicRenames } from './topic-renames.js';
import { Attachments, AttachmentError } from './attachments.js';
import { agentRoute } from './subagents.js';
import { isMissingTopic, TelegramError } from './telegram.js';
import { ModelPicker } from './model-picker.js';
import { PermissionPicker } from './permission-picker.js';
import { Widgets, ViewPicker } from './widgets.js';
import { resultParts } from './widget-result.js';
import { type WidgetDeliveryGuard } from './widget-types.js';
import { NewSessions } from './new-sessions.js';
import { SessionClose, type CloseResult } from './session-close.js';
import { AgentRestart } from './agent-restart.js';
import { permissionSignature } from './permission-settings.js';
import { type PermissionAgent } from './types.js';
import { formatLimits } from './limits.js';
import { limitMeters } from './limits.js';
import { Screens } from './screens.js';
import { taskTitle } from './tasks.js';
import { CONTINUE_HINT, CONTINUE_INSTRUCTION, streamFailure, type StreamClick } from './stream-recovery.js';
import { MCP_APPROVAL_TITLE, MCP_ELICITATION, mcpReview, needsRailwayReview, type McpReview } from './mcp-approval.js';
import { array, integer, object, string, displayName, type AgentOrigin, type Binding, type Codex, type Json, type RpcRequest, type Telegram, type UserInput } from './types.js';

interface Prompt {
  widgets?: boolean;
  mcp?: McpReview;
  submittingMcp?: boolean;
  approval?: ApprovalCard;
  missingDiff?: boolean;
  approvalMarkup?: Json;
  waitingForSpace?: { enqueue: (key: string) => void; attachment: symbol; owner: number; attemptedAt: number };
  refreshAfter?: number;
  refreshAttempts?: number;
  refreshing?: boolean;
  asyncCallId?: string;
  token: string;
  request: RpcRequest;
  binding: Binding;
  options: Map<string, Json>;
  questions: Json[];
  answers: Record<string, { answers: string[] }>;
  index: number;
  freeText: boolean;
}

export function finalAnswer(turn: Json): string {
  const messages = array(turn.items).map(object).filter(i => i.type === 'agentMessage' && i.delivery !== 'async');
  return messages.filter(i => i.phase === 'final_answer').map(i => string(i.text)).join('\n\n') ||
    string(messages.filter(i => !i.phase).at(-1)?.text);
}

function isAsyncAnswer(item: Json): boolean {
  const moderation = object(item.moderation);
  return item.type === 'agentMessage' && item.delivery === 'async' && array(item.questions).length === 0 &&
    !!string(item.id) && !!string(item.text).trim() && moderation.moderated !== true && object(moderation.display).mode !== 'hide';
}

function hasAttachment(message: Json): boolean {
  return ['photo', 'document', 'voice', 'audio', 'video', 'video_note', 'animation'].some(key => message[key]);
}

// Only local checks can supply details for a persisted notice. Native errors may quote private input.
class InputCheckError extends RpcError {
  constructor(reason: string) { super(reason + ' No instruction was sent.', false); }
}

export class Bridge {
  // A fresh identity on every attach invalidates pending checks even when the thread ID is reused.
  private attached = new Map<string, symbol>();
  private agentSubscriptions = new Map<string, string>();
  private observedUnmaterialized = new Set<string>();
  private prompts = new Map<string, Prompt>();
  // Only live input stages, never command content. A native acknowledgement survives later local errors.
  private inputStages = new Map<number, 'checking' | 'dispatching' | 'accepted'>();
  private finals = new Map<string, string>();
  private completing = new Set<string>();
  private fileChanges = new Map<string, unknown[]>();
  private generation = randomUUID();
  private discovering = false;
  private approvalRefreshAt = 0;
  private nextApprovalAdmissionAt = 0;
  private startedAt = Date.now();
  private topics: Topics;
  private topicRenames: TopicRenames;
  private models: ModelPicker;
  private permissions: PermissionPicker;
  private widgets: Widgets;
  private widgetChecks = new Map<string, number>();
  private views: ViewPicker;
  private closed = false;
  private newSessions: NewSessions;
  private sessionClose: SessionClose;
  private closingSessions = new Set<string>();
  private connectingSessions = new Set<string>();
  private agentRestart: AgentRestart;
  private pendingBind: { threadId: string; attempt: string; expires: number } | undefined;
  private nameVersions = new Map<string, number>();
  private screens: Screens;

  constructor(readonly config: Config, readonly state: State, private readonly codex: Codex, private readonly telegram: Telegram,
    private readonly drafts = new Drafts(telegram, config.ownerId)) {
    this.topics = new Topics(config, state, telegram);
    this.topicRenames = new TopicRenames(config, state, this.topics, telegram, () => !this.closed);
    this.screens = new Screens(state, telegram, config);
    this.newSessions = new NewSessions(config, state, codex, telegram, this.topics, binding => this.connectCreated(binding), binding => this.sessionIdleBlocker(binding, '/clear'), this.screens);
    this.sessionClose = new SessionClose(state, telegram, config.ownerId, () => this.closeCandidates(), binding => this.archiveSession(binding));
    this.models = new ModelPicker(state, codex, telegram, config.ownerId, binding => this.settingsThread(binding), this.screens);
    this.agentRestart = new AgentRestart(state, codex, binding => this.settingsThread(binding), binding => this.permissionAgents(binding),
      async (binding, inputId, text, expected) => { await this.catchUp(binding); await this.sendInput(binding, inputId, text, true, expected); },
      async (job, text) => {
        if (!await this.settingsThread(job.binding)) return;
        try { await this.screens.edit(job.key, job.binding.topicId, text, { inline_keyboard: [] }, { kind: 'menu', title: 'Session permissions', editable: true }); }
        catch { state.enqueue(`notice/agent-replacement/${job.id}/${job.status}`, job.binding.topicId, text); }
      });
    this.permissions = new PermissionPicker(state, codex, telegram, config.ownerId, binding => this.settingsThread(binding), this.screens,
      binding => this.permissionAgents(binding), codex.permissionState ? (...args) => this.agentRestart.request(...args) : undefined);
    this.widgets = new Widgets(state, this.generation);
    this.views = new ViewPicker(state, telegram, async binding => !!await this.settingsThread(binding), async () => {
      for (const binding of this.state.bindings()) {
        if (!this.attached.has(binding.threadId) || !this.allowed(binding.cwd, binding.threadId)) continue;
        let turns: Json[];
        try { turns = await this.codex.turns(binding.threadId); }
        catch { continue; } // A temporarily unavailable session must not block this relay-wide preference.
        const current = this.state.binding(binding.threadId);
        if (current?.topicId !== binding.topicId || current.cwd !== binding.cwd || !this.attached.has(binding.threadId) || !this.allowed(binding.cwd, binding.threadId)) continue;
        this.widgets.recover(current, turns);
      }
    }, this.screens);
  }

  private allowed(cwd: string, threadId: string): boolean { return allowedSessionDirectory(cwd, this.config, this.state.ownsScratch(cwd, threadId)); }
  workNewSession(): Promise<void> { return this.newSessions.tick(); }
  workPermissionRestart(): Promise<void> { return this.agentRestart.tick(); }
  close(): void { this.closed = true; this.widgets.close(); this.newSessions.close(); this.agentRestart.close(); }
  async expireMcpApprovalCards(): Promise<void> {
    // A numeric app-server request ID can be reused after reconnect. A replay gets a new card.
    const retired = this.state.retireMcpApprovalCards();
    await Promise.all(retired.map(card => this.editMcpCard(card.key, card.topicId, card.text,
      'Connection ended. Only a new request from Codex can be answered.')));
  }

  private async permissionAgents(binding: Binding): Promise<PermissionAgent[]> {
    if (!this.codex.loaded) return [];
    if (!await this.settingsThread(binding)) throw new RpcError('The session changed.', false);
    const agents: PermissionAgent[] = [];
    const loaded = [...new Set(await this.codex.loaded())].sort();
    if (loaded.length > 256) throw new RpcError('Too many loaded sessions to inspect safely.', false);
    const deadline = Date.now() + 5000;
    for (const id of loaded) {
      if (Date.now() > deadline) throw new RpcError('Agent inspection timed out.', false);
      if (id === binding.threadId) continue;
      const route = await agentRoute(id, this.codex, this.config, root => this.attached.has(root) ? this.state.binding(root) : undefined,
        cwd => this.state.ownsScratch(cwd));
      if (!route || route.binding.threadId !== binding.threadId || route.binding.topicId !== binding.topicId) continue;
      if (agents.length >= 128) throw new RpcError('Too many agents to verify safely.', false);
      const thread = route.origin;
      const settings = this.codex.permissionState?.(id);
      agents.push({ threadId: id, cwd: string(thread.cwd), name: route.agent.name,
        ...(settings && settings.cwd === thread.cwd ? { settings } : {}), waiting: array(object(thread.status).activeFlags).includes('waitingOnApproval') });
    }
    if (!await this.settingsThread(binding)) throw new RpcError('The session changed.', false);
    return agents;
  }
  widgetDelivery(): WidgetDeliveryGuard {
    for (const card of this.state.activeWidgets(this.generation)) {
      const id = card.binding.threadId; const turnId = card.turnId;
      const prompts = [...this.prompts.values()].filter(prompt => prompt.binding.threadId === id && prompt.request.params.threadId === id &&
        (!prompt.request.params.turnId || prompt.request.params.turnId === turnId) && this.pending(prompt));
      this.widgets.waiting(id, prompts.filter(prompt => prompt.request.method.endsWith('/requestApproval')).length,
        prompts.filter(prompt => prompt.questions.length > 0).length);
    }
    return { generation: this.generation, allowed: async card => {
      if (this.closed || card.generation !== this.generation) return false;
      try { return !!await this.settingsThread(card.binding) && !this.closed; } catch { return false; }
    } };
  }
  private async connectCreated(binding: Binding): Promise<void> {
    for (const id of this.attached.keys()) if (this.state.retiredSession(id)) {
      for (const [childId, rootId] of this.agentSubscriptions) if (rootId === id) this.state.enqueueUnsubscribe(childId, binding.threadId);
      this.attached.delete(id); this.drafts.finish(id); await this.retireTopicPrompts(id);
    }
    if (this.state.archivedSession(binding.threadId) && !await this.codex.nonArchivedThread?.(binding.threadId)) throw new RpcError('The saved session is archived.', false);
    if (this.closingSessions.has(binding.threadId) || !this.allowed(binding.cwd, binding.threadId) || this.config.ignoredThreadIds?.includes(binding.threadId)) throw new RpcError('New session is no longer eligible.', false);
    if (binding.lastTurn === null) this.state.baseline(binding.threadId, '-');
    this.attached.set(binding.threadId, Symbol());
    this.connectingSessions.add(binding.threadId);
    try {
      const thread = await this.codex.attach(binding.threadId);
      if (thread.id !== binding.threadId || thread.cwd !== binding.cwd || thread.parentThreadId || thread.ephemeral === true ||
          thread.canAcceptDirectInput === false || !['cli', 'vscode', 'appServer'].includes(string(thread.source))) throw new Error('Created session attachment returned incompatible metadata.');
      this.state.sessionName(binding.threadId, string(thread.name));
      if (this.state.archivedSession(binding.threadId)) this.state.setSessionArchived(binding.threadId, false);
    }
    catch (error) { this.attached.delete(binding.threadId); throw error; }
    finally { this.connectingSessions.delete(binding.threadId); }
  }

  private async settingsThread(binding: Binding): Promise<Json | undefined> {
    const eligible = (): boolean => !this.closed && !this.closingSessions.has(binding.threadId) && this.attached.has(binding.threadId) && !this.config.ignoredThreadIds?.includes(binding.threadId) &&
      this.state.binding(binding.threadId)?.topicId === binding.topicId && this.state.binding(binding.threadId)?.cwd === binding.cwd && !this.state.topicOperation(binding.threadId) && !this.state.resettingTopic(binding.topicId);
    if (!eligible()) return;
    const thread = await this.codex.read(binding.threadId, 1000);
    if (eligible() && string(thread.cwd) === binding.cwd && this.allowed(binding.cwd, binding.threadId) &&
        ['idle', 'active'].includes(string(object(thread.status).type)) && !thread.parentThreadId && thread.canAcceptDirectInput !== false) return thread;
  }

  private async stopCurrentTurn(binding: Binding): Promise<void> {
    if (!this.codex.interrupt) { this.notice(binding.topicId, 'This Codex version does not support stopping a turn.'); return; }
    const thread = await this.settingsThread(binding);
    if (!thread || thread.id !== binding.threadId) { this.notice(binding.topicId, 'The session is unavailable for this topic. No stop request was sent.'); return; }
    if (object(thread.status).type === 'idle') { this.notice(binding.topicId, 'There is no active turn to stop.'); return; }
    const turns = await this.codex.turns(binding.threadId);
    const running = turns.filter(turn => turn.status === 'inProgress');
    const turnId = running.length === 1 ? string(running[0]!.id) : '';
    if (!turnId) { this.notice(binding.topicId, 'The active turn could not be identified safely. No stop request was sent.'); return; }
    const current = await this.settingsThread(binding);
    if (!current || current.id !== binding.threadId || object(current.status).type !== 'active') {
      this.notice(binding.topicId, 'The session changed or its turn finished. No stop request was sent.'); return;
    }
    const latest = (await this.codex.turns(binding.threadId)).filter(turn => turn.status === 'inProgress');
    const saved = this.state.binding(binding.threadId);
    if (this.closed || !this.attached.has(binding.threadId) || saved?.topicId !== binding.topicId || saved.cwd !== binding.cwd ||
        this.state.resettingTopic(binding.topicId) || this.state.topicOperation(binding.threadId) ||
        this.config.ignoredThreadIds?.includes(binding.threadId) || !this.allowed(binding.cwd, binding.threadId) ||
        latest.length !== 1 || latest[0]!.id !== turnId) {
      this.notice(binding.topicId, 'The session changed or its turn finished. No stop request was sent.'); return;
    }
    if (!this.state.reserveTurnStop(binding.threadId, turnId)) {
      this.notice(binding.topicId, 'A stop request for this turn is already saved. Its outcome will be checked without sending it again.'); return;
    }
    try {
      await this.codex.interrupt(binding.threadId, turnId);
      if (this.state.turnStop(binding.threadId, turnId)?.status !== 'completed') this.state.markTurnStop(binding.threadId, turnId, 'acknowledged');
      // The terminal event or read-only recovery delivers the existing final result once.
    } catch (error) {
      if (this.state.turnStop(binding.threadId, turnId)?.status === 'completed') return;
      if (error instanceof RpcError && !error.uncertain) this.state.rejectTurnStop(binding.threadId, turnId);
      else this.state.markTurnStop(binding.threadId, turnId, 'uncertain');
      throw error;
    }
  }

  private async reconcileTurnStops(binding: Binding): Promise<void> {
    const pending = this.state.pendingTurnStops(binding.threadId);
    if (!pending.length || !await this.settingsThread(binding)) return;
    const turns = await this.codex.turns(binding.threadId);
    if (!await this.settingsThread(binding)) return;
    for (const stop of pending) {
      const turn = turns.find(turn => turn.id === stop.turnId);
      if (turn && ['completed', 'failed', 'interrupted'].includes(string(turn.status))) await this.complete(binding, turn);
    }
  }

  private async sessionIdleBlocker(binding: Binding, command: '/clear' | '/close'): Promise<string | undefined> {
    const retry = command === '/close' ? 'select the session again' : 'retry /clear';
    const retrySentence = retry[0]!.toUpperCase() + retry.slice(1);
    const routed = (): boolean => !this.closed && !this.state.retiredSession(binding.threadId) &&
      this.state.binding(binding.threadId)?.topicId === binding.topicId && this.state.binding(binding.threadId)?.cwd === binding.cwd &&
      !this.config.ignoredThreadIds?.includes(binding.threadId) && !this.state.topicOperation(binding.threadId) && this.allowed(binding.cwd, binding.threadId) &&
      (command === '/close' ? this.closeEligible(binding) : !this.closingSessions.has(binding.threadId));
    const blocker = (): string | undefined => !routed() ? 'The saved topic or directory is no longer eligible.' :
      this.state.sessionDeliveryBusy(binding.threadId) ? `Messages or files are still being delivered. Wait for delivery and ${retry}.` :
      [...this.prompts.values()].some(prompt => prompt.binding.threadId === binding.threadId && this.pending(prompt)) ? `Answer the pending question or approval, then ${retry}.` : undefined;
    const initial = blocker(); if (initial) return initial;
    const thread = await this.codex.read(binding.threadId);
    if (thread.id !== binding.threadId || thread.cwd !== binding.cwd || thread.parentThreadId || thread.ephemeral === true || thread.canAcceptDirectInput === false ||
        !['cli', 'vscode', 'appServer'].includes(string(thread.source))) return 'The saved conversation is no longer eligible.';
    const status = string(object(thread.status).type);
    if (status === 'notLoaded') {
      const saved = await this.codex.nonArchivedThread?.(binding.threadId);
      if (!saved || saved.id !== binding.threadId || saved.cwd !== binding.cwd || saved.parentThreadId || saved.ephemeral === true || saved.canAcceptDirectInput === false ||
          !['cli', 'vscode', 'appServer'].includes(string(saved.source))) return 'The saved conversation is archived or unavailable.';
      if (!['idle', 'notLoaded'].includes(string(object(saved.status).type))) return `The Codex task is still active. Finish it and ${retry}.`;
    } else if (status !== 'idle' && !(command === '/close' && status === 'systemError')) return `The Codex task is still active. Finish it and ${retry}.`;
    const children = [...this.agentSubscriptions].filter(([, rootId]) => rootId === binding.threadId).map(([id]) => id);
    for (const id of children) {
      const child = await this.codex.read(id, 1000);
      const changed = blocker(); if (changed) return changed;
      if (this.agentSubscriptions.get(id) !== binding.threadId) return `Connected subagents changed during the check. ${retrySentence}.`;
      if (child.id !== id) return `A connected subagent could not be verified. Reconnect Codex, then ${retry}.`;
      if (!['idle', 'notLoaded'].includes(string(object(child.status).type))) return `A connected subagent is still active. Finish its work in Codex, then ${retry}.`;
    }
    if ([...this.agentSubscriptions].some(([id, rootId]) => rootId === binding.threadId && !children.includes(id)))
      return `Connected subagents changed during the check. ${retrySentence}.`;
    const baseline = this.state.binding(binding.threadId)?.lastTurn ?? null;
    const turns = await this.codex.turns(binding.threadId);
    const changed = blocker(); if (changed) return changed;
    if (this.state.binding(binding.threadId)?.lastTurn !== baseline) return `The conversation changed during the check. ${retrySentence}.`;
    if (turns.some(turn => turn.status === 'inProgress')) return `The Codex task is still active. Finish it and ${retry}.`;
    if (status === 'systemError' && turns[0]?.status !== 'failed') return 'The previous failed turn could not be verified.';
    const latest = turns.find(turn => ['completed', 'failed', 'interrupted'].includes(string(turn.status)));
    if (!latest && baseline && baseline !== '-') return 'Recent conversation history could not be verified. Retry after reconnecting Codex.';
    if (latest && latest.id !== this.state.binding(binding.threadId)?.lastTurn) {
      const index = baseline && baseline !== '-' ? turns.findIndex(turn => turn.id === baseline) : turns.length;
      if (index <= turns.indexOf(latest)) return 'Recent conversation history could not be verified. Retry after reconnecting Codex.';
      const missed = turns.slice(0, index).filter(turn => ['completed', 'failed', 'interrupted'].includes(string(turn.status)));
      for (const turn of missed.reverse()) await this.complete(binding, turn, { baseline, advance: false });
      if (routed()) this.state.baselineIfCurrent(binding.threadId, string(latest.id), baseline);
      return `A completed reply is being recovered. Wait for delivery and ${retry}.`;
    }
    if (this.codex.asyncQuestions && (await this.codex.asyncQuestions(binding.threadId, this.state.hostSince(binding.threadId), this.state.asyncAnswerIds(binding.threadId)))
      .some(question => this.state.turnStop(binding.threadId, question.turnId)?.status !== 'completed')) return `Answer the pending question in Codex, then ${retry}.`;
    return blocker() ?? (this.state.binding(binding.threadId)?.lastTurn !== baseline ? `The conversation changed during the check. ${retrySentence}.` :
      this.state.reply(binding.threadId) ? `A submitted instruction is still awaiting its result. Wait and ${retry}.` : undefined);
  }

  private closeEligible(binding: Binding): boolean {
    const current = this.state.binding(binding.threadId);
    return !this.closed && current?.topicId === binding.topicId && current.cwd === binding.cwd &&
      !this.config.ignoredThreadIds?.includes(binding.threadId) && this.allowed(binding.cwd, binding.threadId) &&
      !this.state.topicOperation(binding.threadId) && !this.state.resettingTopic(binding.topicId) && !this.connectingSessions.has(binding.threadId);
  }

  private async closeCandidates(): Promise<Binding[]> {
    const eligible = (binding: Binding) => this.closeEligible(binding) && !this.state.archivedSession(binding.threadId);
    const candidates = this.state.bindings().filter(eligible);
    const read = this.codex.nonArchivedThread?.bind(this.codex);
    if (!read) return candidates;
    const available: Binding[] = [];
    const deadline = Date.now() + 3000;
    for (let offset = 0; offset < candidates.length; offset += 8) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) { available.push(...candidates.slice(offset)); break; }
      const batch = candidates.slice(offset, offset + 8);
      const found = await Promise.all(batch.map(async binding => {
        try { return !!await read(binding.threadId, remaining); }
        catch (error) { return !isMissingThread(error, binding.threadId); }
      }));
      available.push(...batch.filter((_, index) => found[index]));
    }
    return available.filter(eligible);
  }

  private async archiveSession(binding: Binding): Promise<CloseResult> {
    const id = binding.threadId;
    const label = `Session ${id.slice(0, 8)}`;
    const blocked = (text: string): CloseResult => ({ status: 'blocked', text });
    if (!this.codex.archive || !this.codex.nonArchivedThread || !this.codex.loaded) return blocked('This Codex connection does not support closing sessions.');
    if (this.closingSessions.has(id) || !this.closeEligible(binding)) return blocked(`${label} is busy or its saved binding has changed. Send /close again.`);
    this.closingSessions.add(id);
    let dispatched = false;
    const closed = (): CloseResult => {
      this.state.setSessionArchived(id, true);
      this.attached.delete(id); this.drafts.finish(id);
      for (const [childId, rootId] of this.agentSubscriptions) if (rootId === id) this.agentSubscriptions.delete(childId);
      return { status: 'closed', text: `${label} is closed and its Codex history is archived. The Telegram topic and its messages are preserved.` };
    };
    try {
      const saved = await this.codex.nonArchivedThread(id).catch(error => {
        if (isMissingThread(error, id)) return null;
        throw error;
      });
      if (saved === null) return { status: 'missing', text: `${label} no longer exists in Codex. Its Telegram topic stays available.` };
      if (!saved && !(await this.codex.loaded()).includes(id)) return closed();
      if (!saved || saved.id !== id || saved.cwd !== binding.cwd) return blocked(`Could not verify the saved conversation for ${label}.`);
      if (this.state.agentRestarts().some(job => job.binding.threadId === id)) return blocked(`${label} has a pending agent operation. Select it again when the operation ends.`);
      const blocker = await this.sessionIdleBlocker(binding, '/close');
      if (blocker) return blocked(`Cannot close ${label.toLowerCase()} now. ${blocker}`);
      if (await this.hasWorkingDescendant(id, await this.codex.loaded())) return blocked(`${label} has a working subagent. Select it again when the subagent finishes.`);
      const latest = await this.codex.read(id, 3000);
      if (!this.closeEligible(binding) || this.state.sessionDeliveryBusy(id) || this.state.reply(id) ||
          latest.id !== id || latest.cwd !== binding.cwd || latest.parentThreadId || latest.ephemeral === true ||
          latest.canAcceptDirectInput === false || !['idle', 'notLoaded', 'systemError'].includes(string(object(latest.status).type)) ||
          [...this.prompts.values()].some(prompt => prompt.binding.threadId === id && this.pending(prompt))) {
        return blocked(`${label} changed or has active work. Check Codex and try again.`);
      }
      dispatched = true;
      try { await this.codex.archive(id); }
      catch (error) {
        if (error instanceof RpcError && !error.uncertain) return blocked(`Codex rejected closing ${label.toLowerCase()}. Check it locally and try again.`);
        // A lost response may follow successful archival. Verify native state without repeating the operation.
      }
      if (!(await this.codex.loaded()).includes(id) && !await this.codex.nonArchivedThread(id)) return closed();
    } catch {
      if (!dispatched) return blocked(`Could not verify ${label.toLowerCase()} in Codex. Check it locally and try again.`);
    } finally { this.closingSessions.delete(id); }
    return blocked(`Closing ${label.toLowerCase()} could not be confirmed. Check its status in Codex before trying again.`);
  }

  private async hasWorkingDescendant(rootId: string, loaded: string[]): Promise<boolean> {
    if (loaded.length > 256) throw new Error('Too many loaded sessions to check subagents.');
    const threads = new Map<string, Json>();
    const children = loaded.filter(id => id !== rootId);
    const read = async (id: string): Promise<Json> => {
      const thread = threads.get(id) ?? await this.codex.read(id, 3000);
      if (thread.id !== id) throw new Error('A native thread could not be verified.');
      threads.set(id, thread);
      return thread;
    };
    for (let index = 0; index < children.length; index += 8) {
      await Promise.all(children.slice(index, index + 8).map(read));
    }
    for (const id of children) {
      const thread = threads.get(id)!;
      if (object(thread.status).type !== 'active') continue;
      const seen = new Set([id]);
      let parent = string(thread.parentThreadId);
      while (parent) {
        if (parent === rootId) return true;
        if (seen.has(parent) || seen.size >= 16) throw new Error('A subagent hierarchy could not be verified.');
        seen.add(parent);
        parent = string((await read(parent)).parentThreadId);
      }
    }
    return false;
  }

  /** Synchronous, bounded accumulation: token volume must not fill the control-event queue. */
  streamEvent(method: string, params: Json): void {
    if (method === 'thread/started') this.newSessions.observeStarted(object(params.thread));
    if (method === 'turn/started' || method === 'item/started' && object(params.item).type === 'userMessage') {
      this.newSessions.observeTurn(string(params.threadId));
    }
    if (['turn/started', 'turn/plan/updated', 'turn/completed', 'item/started', 'item/completed'].includes(method)) {
      const activityThread = string(params.threadId) || string(object(params.thread).id);
      const activityBinding = this.state.binding(activityThread);
      if (!this.closed && activityBinding && this.attached.has(activityThread) && !this.state.topicOperation(activityThread) &&
          !this.config.ignoredThreadIds?.includes(activityThread) && this.allowed(activityBinding.cwd, activityThread)) {
        const turn = object(params.turn); const turnId = string(params.turnId) || string(turn.id);
        const item = object(params.item);
        const user = method.startsWith('item/') && item.type === 'userMessage';
        if (method === 'turn/started' || method === 'turn/completed' || user) {
          const finished = this.state.widgetCard(activityThread, turnId)?.snapshot.finishedAt;
          this.state.rememberTask(activityThread, turnId, taskTitle(user ? [item] : array(turn.items)),
            (method === 'turn/started' || user) && finished == null);
        }
        if (!(method.startsWith('item/') && item.type === 'agentMessage' && item.delivery === 'async')) {
          this.widgets.observe(this.state.turnBinding(this.state.binding(activityThread)!, turnId), method, params);
        }
      }
    }
    if (!['item/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'].includes(method)) return;
    const threadId = string(params.threadId);
    const currentBinding = this.state.binding(threadId);
    const binding = currentBinding && this.state.turnBinding(currentBinding, string(params.turnId));
    if (!this.state.streamingEnabled() || !binding || !this.attached.has(threadId) ||
        this.config.ignoredThreadIds?.includes(threadId)) return;
    const turnId = string(params.turnId);
    if (method === 'item/started') {
      const item = object(params.item);
      if (item.type === 'agentMessage' && item.delivery !== 'async') this.drafts.begin(binding, turnId, string(item.id), string(item.phase), string(item.text));
    } else if (method === 'item/agentMessage/delta') {
      this.drafts.append(threadId, turnId, string(params.itemId), string(params.delta));
    } else if (method === 'item/completed') {
      this.drafts.finish(threadId, turnId, string(object(params.item).id));
    } else if (method === 'turn/completed') {
      this.drafts.finish(threadId, string(object(params.turn).id));
    }
  }

  async flushDraft(): Promise<boolean> {
    if (!this.state.streamingEnabled()) { this.drafts.clear(); return false; }
    return this.drafts.flushOne(async (binding, turnId, phase) => {
      const eligible = (): boolean => {
        const current = this.state.binding(binding.threadId);
        const reply = this.state.reply(binding.threadId);
        return this.state.streamingEnabled() && this.attached.has(binding.threadId) && current?.topicId === binding.topicId &&
          !this.state.topicOperation(binding.threadId) && !this.config.ignoredThreadIds?.includes(binding.threadId) &&
          !(this.widgets.usesCard(binding.threadId, turnId)) &&
          (!phase || phase === 'final_answer' || this.state.messageMode() === 'all' || !!reply && (!reply.turnId || reply.turnId === turnId));
      };
      if (!eligible()) return false;
      // Recheck the live native directory before forwarding text, with a short read-only timeout.
      const current = await this.codex.read(binding.threadId, 1000);
      return this.allowed(string(current.cwd), binding.threadId) && eligible();
    });
  }

  /** File exports require a still-loaded, attached session and its original destination. */
  async allowsFile(binding: Binding): Promise<boolean | 'unavailable'> {
    const id = binding.threadId;
    const attached = this.attached.get(id);
    const eligible = (): boolean => {
      const saved = this.state.binding(id);
      return saved?.topicId === binding.topicId && saved.cwd === binding.cwd && !this.state.topicOperation(id) &&
        !this.state.archivedSession(id) && !this.state.resettingTopic(binding.topicId) && !this.closingSessions.has(id) &&
        !this.config.ignoredThreadIds?.includes(id);
    };
    if (!eligible()) return false;
    if (this.closed) return 'unavailable';
    try {
      const listed = (await this.codex.list(session => session.id === id)).find(session => session.id === id);
      if (listed && listed.cwd !== binding.cwd) return false;
      // Discovery skips temporarily unreadable metadata. A loaded ID alone cannot authorize an upload.
      if (!listed && (!this.codex.loaded || !(await this.codex.loaded()).includes(id))) return false;
      const current = await this.codex.read(id, 1000);
      if (current.id !== id || current.cwd !== binding.cwd || object(current.status).type === 'notLoaded' || !eligible()) return false;
      if (!listed) return 'unavailable';
    } catch (error) {
      // Only a read failed. The file worker will recheck the full route, grant and original expiry.
      return isMissingThread(error, id) || !eligible() ? false : 'unavailable';
    }
    if (!this.allowed(binding.cwd, id)) return false;
    // A remounted project can be readable before discovery has reattached its loaded native session.
    return !this.closed && !!attached && this.attached.get(id) === attached && !this.connectingSessions.has(id) ? true : 'unavailable';
  }

  async discover(): Promise<void> {
    if (this.discovering) return;
    this.discovering = true;
    try {
      this.state.retireDeniedFinals((id, cwd) => !!this.config.ignoredThreadIds?.includes(id) ||
        sessionDirectoryAccess(cwd, this.config, this.state.ownsScratch(cwd, id)) === 'denied');
      await this.topics.retryPendingTitles();
      const nameVersions = new Map(this.nameVersions);
      const readSessions = () => this.codex.list(session => !this.state.retiredSession(session.id) && !this.closingSessions.has(session.id) &&
        !this.config.ignoredThreadIds?.includes(session.id) && this.allowed(session.cwd, session.id));
      let sessions = await readSessions();
      if (await this.newSessions.restore(sessions.map(session => session.id), this.closingSessions)) sessions = await readSessions();
      const loaded = new Set(sessions.map(s => s.id));
      for (const id of this.nameVersions.keys()) if (!loaded.has(id)) this.nameVersions.delete(id);
      for (const id of this.attached.keys()) if (!loaded.has(id) && !this.closingSessions.has(id)) { this.attached.delete(id); this.drafts.finish(id); }
      for (const id of this.observedUnmaterialized) if (!loaded.has(id)) this.observedUnmaterialized.delete(id);
      for (const session of sessions) {
        if (this.newSessions.busy(session.id, session.threadSource) || this.closingSessions.has(session.id)) continue;
        if (this.config.ignoredThreadIds?.includes(session.id) || !this.allowed(session.cwd, session.id)) { this.attached.delete(session.id); continue; }
        try {
          if (this.state.archivedSession(session.id)) {
            if (!await this.codex.nonArchivedThread?.(session.id) || this.closingSessions.has(session.id)) continue;
            this.state.setSessionArchived(session.id, false);
          }
          const previous = this.state.binding(session.id);
          // Check native readiness before creating/replacing a topic. Keep the binding before attach so replayed requests can route.
          const history = !this.attached.has(session.id) || this.state.topicOperation(session.id) ? await this.codex.turns(session.id) : undefined;
          if (this.closingSessions.has(session.id) || this.state.archivedSession(session.id)) continue;
          let binding = await this.topics.ensure(session);
          if (this.closingSessions.has(session.id) || this.state.archivedSession(session.id)) continue;
          if (!binding) { this.attached.delete(session.id); continue; }
          if ((this.nameVersions.get(session.id) ?? 0) === (nameVersions.get(session.id) ?? 0)) this.state.sessionName(session.id, session.name);
          binding = this.state.binding(session.id)!;
          if (this.attached.has(session.id) && previous?.topicId === binding.topicId) {
            const pending = this.pendingFinals(binding);
            if (pending.length) await this.reconcileFinals(binding, pending, await this.codex.turns(session.id, 3000));
            await this.reconcileTurnStops(binding); await this.syncAsyncQuestions(binding); continue;
          }
          if (previous && previous.topicId !== binding.topicId) {
            await this.retireTopicPrompts(session.id);
          }
          if (binding.lastTurn === null) {
            const completed = (history ?? await this.codex.turns(session.id)).find(t => t.status !== 'inProgress');
            const createdWhileRunning = session.createdAt !== undefined && session.createdAt * 1000 >= this.startedAt;
            this.state.baseline(session.id, createdWhileRunning || this.observedUnmaterialized.has(session.id) ? '-' : string(completed?.id) || '-');
            binding = this.state.binding(session.id)!;
          }
          this.observedUnmaterialized.delete(session.id); // Baseline now preserves the first answer across attachment retries.
          if (this.closingSessions.has(session.id) || this.state.archivedSession(session.id)) continue;
          this.attached.set(session.id, Symbol());
          this.connectingSessions.add(session.id);
          try { await this.codex.attach(session.id); }
          finally { this.connectingSessions.delete(session.id); }
          // Replayed requests identify what needs attention. Attachment itself is not a new prompt.
          await this.catchUp(binding);
          await this.syncAsyncQuestions(binding);
        } catch (error) {
          this.attached.delete(session.id);
          if (error instanceof FirstMessageRequiredError) { this.observedUnmaterialized.add(session.id); continue; }
          if (error instanceof RpcError && error.uncertain) throw error;
          this.state.enqueue(`session-unavailable/${this.generation}/${session.id}`, null,
            `Codex session ${session.id.slice(0, 8)} is temporarily unavailable. Other sessions remain connected; this session will be retried automatically.`, null, session.cwd, session.id);
        }
      }
      await this.discoverAgents();
      await this.flushApproval();
      await this.reconcileWidgets();
    } finally { this.discovering = false; }
  }

  private async reconcileWidgets(): Promise<void> {
    const now = Date.now();
    const active = this.state.activeWidgets(this.generation).filter(card => ['new', 'active', 'sending', 'editing'].includes(card.delivery));
    const ids = new Set(active.map(card => card.id));
    for (const id of this.widgetChecks.keys()) if (!ids.has(id)) this.widgetChecks.delete(id);
    const allowed = (binding: Binding): boolean => !this.closed && this.attached.has(binding.threadId) &&
      this.state.binding(binding.threadId)?.topicId === binding.topicId && this.state.binding(binding.threadId)?.cwd === binding.cwd &&
      !this.state.topicOperation(binding.threadId) && !this.config.ignoredThreadIds?.includes(binding.threadId) && this.allowed(binding.cwd, binding.threadId);
    const due = active.filter(card => now - card.snapshot.updatedAt >= 15_000 && now - (this.widgetChecks.get(card.id) ?? 0) >= 15_000 && allowed(card.binding))
      .sort((a, b) => (this.widgetChecks.get(a.id) ?? 0) - (this.widgetChecks.get(b.id) ?? 0)).slice(0, 4);
    for (const card of due) {
      this.widgetChecks.set(card.id, now);
      try {
        const turns = await this.codex.turns(card.binding.threadId, 3000);
        const current = this.state.widgetCard(card.binding.threadId, card.turnId);
        if (!allowed(card.binding) || current?.revision !== card.revision) continue;
        const turnIndex = turns.findIndex(turn => turn.id === card.turnId);
        const turn = turns[turnIndex];
        if (turn && ['completed', 'failed', 'interrupted'].includes(string(turn.status))) {
          const baseline = this.state.binding(card.binding.threadId)!.lastTurn;
          const previousIndex = turns.findIndex(turn => turn.id === baseline);
          await this.complete(card.binding, turn, { baseline, advance: baseline === null || baseline === '-' || baseline === card.turnId || previousIndex > turnIndex });
        }
        if (allowed(card.binding)) this.widgets.reconcile(card, turns);
      } catch {
        if (allowed(card.binding)) this.widgets.reconcile(card, []);
      }
    }
  }

  private async discoverAgents(): Promise<void> {
    if (!this.codex.loaded) return;
    const loaded = await this.codex.loaded();
    const eligible = new Set<string>();
    for (const id of loaded) {
      if (this.attached.has(id)) continue;
      let route;
      try {
        route = await agentRoute(id, this.codex, this.config, root => this.attached.has(root) ? this.state.binding(root) : undefined, cwd => this.state.ownsScratch(cwd));
        if (!route) continue;
        if (this.state.archivedSession(route.binding.threadId)) continue;
        if (this.closingSessions.has(route.binding.threadId)) { eligible.add(id); continue; }
        if (eligible.size >= 128) {
          this.state.enqueue(`notice/subagent-limit/${this.generation}`, null, 'The relay reached its limit of 128 loaded subagents. Check Codex locally for additional approvals.');
          continue;
        }
        eligible.add(id);
        if (this.agentSubscriptions.get(id) === route.binding.threadId) continue;
        await this.codex.turns(id);
        if (this.closingSessions.has(route.binding.threadId) || this.state.archivedSession(route.binding.threadId)) continue;
        this.agentSubscriptions.set(id, route.binding.threadId);
        this.connectingSessions.add(route.binding.threadId);
        try { await this.codex.attach(id); } // Pending requests replay for this exact origin, not its root.
        finally { this.connectingSessions.delete(route.binding.threadId); }
      } catch (error) {
        eligible.delete(id);
        if (error instanceof RpcError && error.uncertain) throw error;
        if (route && !(error instanceof FirstMessageRequiredError)) {
          this.state.enqueue(`attention/subagent-unavailable/${this.generation}/${id}`, route.binding.topicId,
            `Subagent ${id} could not be connected. Check its approvals in Codex; the relay will retry automatically.`);
        }
      }
    }
    for (const id of this.agentSubscriptions.keys()) if (!eligible.has(id)) {
      this.agentSubscriptions.delete(id);
      for (const prompt of [...this.prompts.values()]) if (prompt.request.params.threadId === id) await this.clearPrompt(prompt);
    }
  }

  private pendingFinals(binding: Binding): string[] {
    return this.state.pendingFinals(binding).filter(id => !this.completing.has(`${binding.threadId}/${id}`));
  }
  async catchUp(binding: Binding): Promise<void> {
    const pending = this.pendingFinals(binding);
    const turns = await this.codex.turns(binding.threadId);
    const active = turns.find(turn => turn.status === 'inProgress');
    const observedSince = active && this.state.widgetCard(binding.threadId, string(active.id))?.createdAt;
    this.widgets.recover(binding, turns);
    const saved = this.state.binding(binding.threadId)?.lastTurn;
    const reply = this.state.reply(binding.threadId);
    const received = reply?.turnId === active?.id && reply ? this.state.inputReceivedAt(reply.inputId) : undefined;
    const since = received ?? observedSince;
    const missed: Json[] = [];
    for (const turn of turns) {
      if (turn.id === saved) break;
      if (['completed', 'failed', 'interrupted'].includes(string(turn.status))) missed.push(turn);
      if (turn === active && since !== undefined) {
        const replies = array(turn.items).map(object).filter(item => typeof item.completedAtMs === 'number' && item.completedAtMs >= since);
        if (replies.some(isAsyncAnswer) && await this.stillAllowed(binding, 1000)) {
          this.enqueueAsyncAnswers(binding, string(turn.id), replies);
        }
      }
    }
    for (const turn of missed.reverse()) await this.complete(binding, turn);
    if (pending.length) await this.reconcileFinals(binding, pending, turns);
  }

  private async reconcileFinals(binding: Binding, pending: string[], turns: Json[]): Promise<void> {
    // Only recover explicitly observed gaps. Never widen history or rewind past a newer delivery.
    for (const turnId of pending) {
      const current = this.state.binding(binding.threadId);
      if (this.closed || !this.attached.has(binding.threadId) || current?.topicId !== binding.topicId || current.cwd !== binding.cwd ||
          this.state.topicOperation(binding.threadId) || this.config.ignoredThreadIds?.includes(binding.threadId) || !this.allowed(binding.cwd, binding.threadId)) return;
      if (this.completing.has(`${binding.threadId}/${turnId}`) || this.state.deliveryExists(`final/${binding.threadId}/${turnId}`)) continue;
      const index = turns.findIndex(turn => turn.id === turnId);
      const turn = turns[index];
      if (turn) {
        const baseline = current.lastTurn;
        const advance = baseline === '-' || turns.findIndex(t => t.id === baseline) > index;
        await this.complete(current, turn, { baseline, advance });
      } else {
        const full = turns.length >= RECENT_TURNS;
        const window = full ? `the last ${RECENT_TURNS} turns` : 'the available history after repeated checks';
        const warning = `A completed reply (turn ${turnId.slice(0, 12)}) was not found in ${window}. Check this conversation in Codex before repeating an instruction.`;
        if (this.state.reportFinalGap(current, turnId, warning, full)) this.finals.delete(`${binding.threadId}/${turnId}`);
      }
    }
  }

  async notification(method: string, params: Json): Promise<void> {
    if (method === 'thread/started') { this.newSessions.observeStarted(object(params.thread)); return; }
    if (method === 'thread/unarchived') {
      const id = string(params.threadId);
      if (id && this.state.archivedSession(id)) this.state.setSessionArchived(id, false);
      return;
    }
    if (method === 'thread/name/updated') {
      const threadId = string(params.threadId);
      if (this.attached.has(threadId)) {
        this.nameVersions.set(threadId, (this.nameVersions.get(threadId) ?? 0) + 1);
        this.state.sessionName(threadId, string(params.threadName));
      }
      return;
    }
    this.streamEvent(method, params);
    const threadId = string(params.threadId) || string(object(params.thread).id);
    if (method === 'serverRequest/resolved') {
      if (typeof params.requestId === 'string' || typeof params.requestId === 'number') this.state.resolveApproval(threadId, params.requestId);
      for (const prompt of [...this.prompts.values()]) {
        if (!prompt.submittingMcp && (string(prompt.request.params.threadId) || prompt.binding.threadId) === threadId &&
            prompt.request.id === params.requestId) await this.clearPrompt(prompt);
      }
      return;
    }
    const patch = method === 'item/fileChange/patchUpdated';
    if (patch || method === 'item/started' && object(params.item).type === 'fileChange') {
      const item = patch ? { id: params.itemId, changes: params.changes } : object(params.item);
      const itemId = string(item.id), turnId = string(params.turnId);
      if (!itemId || !await this.requestRoute(threadId)) return;
      const changes = array(item.changes);
      if (turnId) {
        if (!this.state.saveFileProposal(threadId, turnId, itemId, changes, undefined, patch)) return;
        for (const prompt of [...this.prompts.values()]) {
          const { request } = prompt;
          if (request.method !== 'item/fileChange/requestApproval' || request.params.threadId !== threadId ||
              request.params.turnId !== turnId || request.params.itemId !== itemId || !this.pending(prompt)) continue;
          await this.clearPrompt(prompt);
          if (!this.closed && this.codex.hasRequest(request.id)) await this.request(request);
        }
      } else if (!patch && !fileReviewError(changes)) {
        // Legacy events have no turn ID. Keep them on this connection only.
        if (this.fileChanges.size >= 128) this.fileChanges.delete(this.fileChanges.keys().next().value!);
        this.fileChanges.set(`${threadId}/${itemId}`, changes);
      }
      return;
    }
    const binding = this.state.binding(threadId);
    if (!binding || !this.attached.has(threadId)) {
      if (method === 'turn/completed') await this.clearTurnPrompts(threadId, string(object(params.turn).id));
      return;
    }
    if (method === 'item/completed') {
      const item = object(params.item);
      if (item.type === 'agentMessage' && item.delivery === 'async') {
        if (isAsyncAnswer(item) && await this.stillAllowed(binding, 1000)) this.enqueueAsyncAnswers(binding, string(params.turnId), [item]);
        return;
      }
      if (item.type === 'agentMessage' && ['commentary', 'partial_answer'].includes(string(item.phase)) && string(item.text).trim()) {
        const reply = this.state.reply(threadId);
        const matchingReply = reply && (reply.turnId ? reply.turnId === params.turnId :
          !this.state.deliveryExists(`final/${threadId}/${string(params.turnId)}`));
        const all = this.state.messageMode() === 'all';
        if ((all || matchingReply) && !this.widgets.usesCard(threadId, string(params.turnId)) && await this.stillAllowed(binding)) {
          const itemId = string(item.id) || createHash('sha256').update(string(item.text)).digest('hex');
          const key = all ? `assistant/${threadId}/${string(params.turnId)}/${itemId}` : `reply/${threadId}/${reply!.inputId}`;
          const task = this.state.turnBinding(binding, string(params.turnId));
          this.state.enqueue(key, binding.topicId, string(item.text), null, binding.cwd, binding.threadId, displayName(task));
          if (matchingReply) this.state.clearReply(threadId, reply.inputId);
        }
      }
      if (item.type === 'agentMessage' && (!item.phase || item.phase === 'final_answer')) {
        this.finals.set(`${threadId}/${string(params.turnId)}`, string(item.text));
      }
    } else if (method === 'turn/completed') {
      const turn = object(params.turn);
      const turnId = string(turn.id);
      if (!turnId || !['completed', 'failed', 'interrupted'].includes(string(turn.status))) return;
      const key = `${threadId}/${turnId}`;
      if (this.completing.has(key)) return;
      const original = this.state.expectFinal(binding, turnId);
      this.completing.add(key);
      try { await this.complete(binding, turn, original === undefined ? undefined : { baseline: original, advance: true }); }
      finally { this.completing.delete(key); }
    }
  }

  private enqueueAsyncAnswers(binding: Binding, turnId: string, items: Json[]): boolean {
    const current = this.state.binding(binding.threadId);
    if (!turnId || this.closed || !this.attached.has(binding.threadId) || current?.topicId !== binding.topicId || current.cwd !== binding.cwd ||
        this.state.topicOperation(binding.threadId) || this.config.ignoredThreadIds?.includes(binding.threadId)) return false;
    const task = this.state.turnBinding(current, turnId);
    const reply = this.state.reply(binding.threadId);
    const received = reply?.turnId === turnId ? this.state.inputReceivedAt(reply.inputId) : undefined;
    let hasAnswer = false;
    for (const item of items.filter(isAsyncAnswer)) {
      const key = `attention/async-answer/${binding.threadId}/${turnId}/${string(item.id)}`;
      this.state.enqueue(key, binding.topicId, string(item.text), null, binding.cwd, binding.threadId, displayName(task));
      hasAnswer = true;
      if (reply && received !== undefined && typeof item.completedAtMs === 'number' && item.completedAtMs >= received) {
        this.state.clearReply(binding.threadId, reply.inputId);
      }
    }
    return hasAnswer;
  }

  private async complete(binding: Binding, turn: Json, recovery?: { baseline: string | null; advance: boolean }): Promise<void> {
    const turnId = string(turn.id);
    if (!turnId) return;
    const status = string(turn.status);
    if (!['completed', 'failed', 'interrupted'].includes(status)) return;
    const previous = recovery ? recovery.baseline : this.state.binding(binding.threadId)?.lastTurn ?? null;
    if (!await this.stillAllowed(binding, recovery ? 1000 : undefined)) return;
    this.state.rememberTask(binding.threadId, turnId, taskTitle(array(turn.items)));
    binding = this.state.turnBinding(binding, turnId);
    let text = finalAnswer(turn) || this.finals.get(`${binding.threadId}/${turnId}`) || '';
    let items = array(turn.items).map(object);
    if (!text) {
      const snapshot = (await this.codex.turns(binding.threadId, recovery ? 3000 : undefined)).find(t => t.id === turnId);
      if (snapshot) {
        text = finalAnswer(snapshot);
        items = [...items, ...array(snapshot.items).map(object)];
        this.state.rememberTask(binding.threadId, turnId, taskTitle(array(snapshot.items)));
        binding = this.state.turnBinding(binding, turnId);
      }
      if (!await this.stillAllowed(binding, recovery ? 1000 : undefined)) return;
    }
    const currentBinding = this.state.binding(binding.threadId);
    if (this.closed || !this.attached.has(binding.threadId) || currentBinding?.topicId !== binding.topicId || currentBinding.cwd !== binding.cwd ||
        this.state.topicOperation(binding.threadId) || this.config.ignoredThreadIds?.includes(binding.threadId) || !this.allowed(binding.cwd, binding.threadId)) return;
    const header = status === 'completed' ? '✅ Turn finished' : status === 'interrupted' ? '⏹ Turn interrupted' : '❌ Turn failed';
    const error = string(object(turn.error).message);
    const key = `final/${binding.threadId}/${turnId}`; const exists = this.state.deliveryExists(key);
    const hasAsyncAnswer = !exists && this.enqueueAsyncAnswers(binding, turnId, items);
    const failure = streamFailure(turn);
    const offer = failure && !this.state.turnStop(binding.threadId, turnId) && recovery?.advance !== false;
    const detail = failure ? [failure, offer && CONTINUE_HINT, text].filter(Boolean).join('\n\n') :
      text || error || (hasAsyncAnswer && status === 'completed' ? '' : 'See the terminal for details.');
    const body = detail ? `${header}\n\n${detail}` : header;
    let widget: { token: string; parts: ReturnType<typeof resultParts> } | undefined;
    const progress = this.widgets.widgetTurn(binding.threadId, turnId);
    if (!exists && progress && detail) {
      const token = randomBytes(16).toString('hex');
      const result = { ...progress, kind: 'result' as const, snapshot: { ...progress.snapshot, status: status === 'completed' ? 'done' as const : status as 'failed' | 'interrupted',
        finishedAt: progress.snapshot.finishedAt ?? (typeof turn.completedAt === 'number' ? turn.completedAt * 1000 : Date.now()),
        updatedAt: Date.now(), progressText: detail.slice(0, 40_000), plan: null, activities: [] } };
      widget = { token, parts: resultParts({ ...result, binding }, detail, token) };
    }
    this.state.commitFinal(binding, turnId, body, recovery?.advance === false ? undefined : previous, widget,
      offer ? this.config.ownerId : undefined);
    const reply = this.state.reply(binding.threadId);
    // A replay of an old terminal event can race the acknowledgement of a new turn/start.
    if (reply && (reply.turnId === turnId || !reply.turnId && !exists)) this.state.clearReply(binding.threadId, reply.inputId);
    if (this.state.turnStop(binding.threadId, turnId)) this.state.markTurnStop(binding.threadId, turnId, 'completed');
    this.finals.delete(`${binding.threadId}/${turnId}`);
    await this.clearTurnPrompts(binding.threadId, turnId);
  }

  private async fileReview(request: RpcRequest): Promise<{ changes?: unknown[]; reason?: string }> {
    const thread = string(request.params.threadId), turn = string(request.params.turnId), item = string(request.params.itemId);
    const identity = approvalIdentity(request);
    const direct = array(request.params.changes);
    const legacy = this.fileChanges.get(`${thread}/${item}`);
    this.fileChanges.delete(`${thread}/${item}`);
    const supplied = direct.length ? direct : legacy;
    if (!turn || !item) {
      if (!supplied) return {};
      const reason = fileReviewError(supplied);
      return reason ? { reason } : { changes: supplied };
    }
    if (supplied) this.state.saveFileProposal(thread, turn, item, supplied, identity);
    const saved = this.state.fileProposal(thread, turn, item, identity);
    if (saved.changes || saved.reason === FILE_TOO_LARGE) return saved;
    try {
      const items = await (this.codex.recentTurnItems?.(thread, turn) ??
        this.codex.turns(thread, 2500).then(turns => array(turns.find(t => t.id === turn && t.status === 'inProgress')?.items).map(object)));
      const matches = items.filter(i => i.type === 'fileChange' && i.id === item);
      if (matches.length === 1 && this.codex.hasRequest(request.id)) {
        this.state.saveFileProposal(thread, turn, item, array(matches[0]!.changes), identity);
        return this.state.fileProposal(thread, turn, item, identity);
      }
    } catch { return { reason: 'Could not read the proposal from Codex.' }; }
    return saved;
  }

  async request(request: RpcRequest, retryFile = false): Promise<void> {
    const route = await this.requestRoute(string(request.params.threadId));
    if (!route) return;
    const { binding, agent } = route;
    let existing = [...this.prompts.values()].find(p => p.request.id === request.id);
    if (existing) {
      if (approvalIdentity(existing.request) === approvalIdentity(request)) {
        if (!retryFile || !existing.missingDiff) return;
      } else { await this.clearPrompt(existing); existing = undefined; }
    }
    if (agent && request.method !== MCP_ELICITATION && !request.method.endsWith('/requestApproval')) {
      this.attention(binding, request, `A subagent needs input in Codex. Check agent ${agent.threadId} in the terminal.`); return;
    }
    const activeCard = this.state.widgetCard(binding.threadId, string(request.params.turnId)) ??
      this.state.widgetCards().find(card => card.binding.threadId === binding.threadId && card.snapshot.finishedAt === null);
    const prompt: Prompt = {
      widgets: (activeCard?.view ?? this.state.viewMode()) === 'widgets',
      token: randomBytes(16).toString('hex'), request, binding, options: new Map(), questions: [], answers: Object.create(null) as Record<string, { answers: string[] }>, index: 0, freeText: false,
    };
    if (request.method === MCP_ELICITATION) {
      const threadId = string(request.params.threadId);
      const turnId = string(request.params.turnId);
      let items: Json[] = [];
      if (turnId && needsRailwayReview(request.params)) {
        try {
          items = await (this.codex.recentTurnItems?.(threadId, turnId) ??
            this.codex.turns(threadId, 2500).then(turns => array(turns.find(turn => turn.id === turnId)?.items).map(object)));
        } catch { /* The deployment card stays read-only when the preview cannot be verified. */ }
      }
      const current = this.state.binding(binding.threadId);
      if (this.closed || !this.codex.hasRequest(request.id) || current?.topicId !== binding.topicId || current.cwd !== binding.cwd) return;
      prompt.mcp = mcpReview(request.params, items);
      if (request.params.mode === 'form') {
        // Declining or cancelling a form requires no field values. Never synthesize an acceptance.
        if (prompt.mcp.supported && prompt.mcp.allow) prompt.options.set('a', { action: 'accept', content: {} });
        prompt.options.set('d', { action: 'decline', content: null });
        prompt.options.set('c', { action: 'cancel', content: null });
      }
      const card = prompt.mcp.text + (agent ? `\n\nAgent: ${agent.threadId}` : '');
      prompt.mcp.text = card;
      await this.registerApproval(prompt, card, key => this.screens.enqueue(key, binding.topicId, card, this.approvalKeyboard(prompt),
        { kind: 'approval', title: MCP_APPROVAL_TITLE, widgets: false }));
      return;
    }
    if (request.method === 'item/tool/requestUserInput') {
      prompt.questions = array(request.params.questions).map(object);
      if (prompt.questions.length === 0 || prompt.questions.length > 10 ||
          new Set(prompt.questions.map(q => string(q.id))).size !== prompt.questions.length ||
          prompt.questions.some(q => !string(q.id) || !string(q.question) || q.isSecret === true ||
            JSON.stringify(q).length > 18_000 || array(q.options).length > 10 ||
            array(q.options).some(o => !string(object(o).label)))) {
        this.attention(binding, request, 'A native question needs the terminal (unsupported or sensitive input).'); return;
      }
      this.prompts.set(prompt.token, prompt);
      this.restoreQuestionAnswers(prompt);
      this.showQuestion(prompt);
      return;
    }
    const methods = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'];
    if (!methods.includes(request.method)) {
      this.attention(binding, request, 'Codex needs input that this relay cannot safely answer. Use the terminal.'); return;
    }
    const detailsParams = { ...request.params };
    if (request.method === 'item/fileChange/requestApproval') {
      if (!this.codex.hasRequest(request.id)) {
        this.attention(binding, request, 'The file request is no longer live. Use /approvals to check current requests.'); return;
      }
      const proposal = await this.fileReview(request);
      if (this.closed || !this.codex.hasRequest(request.id) || !await this.promptAllowed(prompt) || !this.codex.hasRequest(request.id)) return;
      if (existing && this.prompts.get(existing.token) !== existing) return;
      if (!proposal.changes) {
        if (existing?.missingDiff) { await this.recoverApproval(existing); return; }
        prompt.missingDiff = true;
        const reason = proposal.reason ?? 'No matching file change was found for this turn.';
        const origin = agent ? `Agent ${agent.name} · ${agent.threadId}\n` : '';
        const note = origin + `The complete proposed diff is not available. ${reason} Use /approvals to check again. Allow is disabled.`;
        const decisions = request.params.availableDecisions;
        if (!Array.isArray(decisions) || decisions.includes('decline')) prompt.options.set('d', { decision: 'decline' });
        if (array(decisions).includes('cancel')) prompt.options.set('c', { decision: 'cancel' });
        await this.registerApproval(prompt, note, key => this.state.enqueue(key, binding.topicId,
          note + (prompt.options.size ? '' : ' Use /stop to interrupt this turn.'), this.approvalKeyboard(prompt)));
        return;
      }
      if (existing?.missingDiff) {
        await this.clearPrompt(existing);
        if (!this.codex.hasRequest(request.id) || !await this.promptAllowed(prompt) || !this.codex.hasRequest(request.id)) return;
      }
      detailsParams.proposedChanges = proposal.changes;
    }
    const card = approvalMessage(request.method, detailsParams, agent);
    if (request.method === 'item/permissions/requestApproval') {
      prompt.options.set('a', { permissions: object(request.params.permissions), scope: 'turn' });
      prompt.options.set('d', { permissions: {}, scope: 'turn' });
    } else {
      const decisions = array(request.params.availableDecisions);
      const advertised = Array.isArray(request.params.availableDecisions);
      if (!advertised || decisions.includes('accept')) prompt.options.set('a', { decision: 'accept' });
      if (!advertised || decisions.includes('decline')) prompt.options.set('d', { decision: 'decline' });
      if (advertised && decisions.includes('cancel')) prompt.options.set('c', { decision: 'cancel' });
    }
    if (!prompt.options.size) { this.attention(binding, request, 'Approval choices are unsupported. Use the terminal.'); return; }
    const overview = approvalOverview(request.method, detailsParams, binding.cwd, agent);
    await this.registerApproval(prompt, card, key => this.screens.enqueue(key, binding.topicId,
      overview ?? approvalDisplayMessage(request.method, detailsParams, agent), this.approvalKeyboard(prompt),
      { kind: 'approval', title: overview?.split('\n')[0] ?? (request.method === 'item/commandExecution/requestApproval' ? 'Command approval' : 'Approval review'),
        markdown: true, fullText: overview ? approvalDetailsMessage(request.method, detailsParams, agent) : card, details: !!overview || prompt.widgets === true, widgets: prompt.widgets }));
  }

  private approvalKeyboard(prompt: Prompt, token = prompt.token): Json {
    const rows = [...prompt.options.keys()].map(code => ({
      text: code === 'a' ? 'Allow once' : code === 'c' ? prompt.mcp ? 'Cancel request' : 'Cancel turn' : 'Decline',
      callback_data: `r:${token}:${code}`,
    }));
    return { inline_keyboard: rows.length ? [rows] : [] };
  }

  private async registerApproval(prompt: Prompt, card: string, enqueue: (key: string) => void): Promise<void> {
    const { request, binding } = prompt;
    const identity = (prompt.mcp ? 'mcp/' : '') + approvalIdentity(request);
    const cardIdentity = approvalCardIdentity(prompt.mcp ? `${identity}/${this.generation}` : identity, binding, card);
    prompt.approval = this.state.approvalCard(cardIdentity, identity, string(request.params.threadId), string(request.params.turnId), request.id, prompt.token);
    if (prompt.approval.status !== 'pending') {
      if (prompt.mcp) this.attention(binding, request, 'A previous decision was recorded for this MCP request. Check the tool result or use /stop if the turn is still waiting.');
      else if (prompt.approval.status === 'consumed') this.attention(binding, request, 'A decision was already submitted for this approval. Check its outcome in Codex; it will not be submitted again.');
      if (prompt.mcp) this.prompts.set(prompt.token, prompt);
      return;
    }
    this.prompts.set(prompt.token, prompt);
    const key = this.promptKey(prompt);
    const markup = this.approvalKeyboard(prompt);
    prompt.approvalMarkup = markup;
    const receipt = this.state.approvalReceipt(key);
    if (!receipt) { this.enqueueApproval(prompt, enqueue); return; }
    prompt.approvalMarkup = this.screens.markup(key, markup)!;
    if (receipt.status === 'pending' || receipt.status === 'held') this.state.approvalMarkup(key, prompt.approvalMarkup, prompt.token);
    else await this.refreshApproval(prompt);
  }

  private enqueueApproval(prompt: Prompt, enqueue: (key: string) => void): boolean {
    const key = this.promptKey(prompt);
    try { enqueue(key); }
    catch (error) {
      // Only a definite admission refusal can precede a fresh attempt. Never replay a known outbox row.
      const attachment = this.attached.get(prompt.binding.threadId);
      if (!(error instanceof DeliveryQueueFullError) || !attachment || this.state.approvalReceipt(key)) {
        delete prompt.waitingForSpace;
        throw error;
      }
      prompt.waitingForSpace ??= { enqueue, attachment, owner: this.config.ownerId, attemptedAt: 0 };
      return false;
    }
    delete prompt.waitingForSpace;
    prompt.approvalMarkup = this.screens.markup(key, this.approvalKeyboard(prompt))!;
    return true;
  }

  private async retryApprovalAdmission(prompt: Prompt): Promise<boolean> {
    const waiting = prompt.waitingForSpace;
    if (!waiting || prompt.refreshing) return false;
    const { threadId, topicId, cwd } = prompt.binding;
    const current = () => {
      const saved = this.state.binding(threadId);
      if (this.closed || this.prompts.get(prompt.token) !== prompt || !this.pending(prompt) ||
          this.config.ownerId !== waiting.owner || this.attached.get(threadId) !== waiting.attachment ||
          saved?.topicId !== topicId || saved.cwd !== cwd || this.state.topicOperation(threadId) ||
          this.state.archivedSession(threadId) || this.closingSessions.has(threadId) || this.state.resettingTopic(topicId) ||
          this.config.ignoredThreadIds?.includes(threadId)) return 'denied';
      return sessionDirectoryAccess(cwd, this.config, this.state.ownsScratch(cwd, threadId));
    };
    prompt.refreshing = true;
    waiting.attemptedAt = Date.now();
    this.nextApprovalAdmissionAt = waiting.attemptedAt + 1000;
    try {
      // Check without detaching the session when a mounted directory temporarily disappears.
      const before = current();
      if (before === 'unavailable') return false;
      let verified = false;
      if (before === 'allowed') {
        try {
          const origin = string(prompt.request.params.threadId) || threadId;
          if (origin === threadId) {
            const live = await this.codex.read(threadId, 1000);
            verified = live.id === threadId && live.cwd === cwd && object(live.status).type !== 'notLoaded';
          } else verified = await this.promptAllowed(prompt);
        } catch (error) {
          if (error instanceof RpcError) return false;
          throw error;
        }
      }
      const after = current();
      if (verified && after === 'unavailable') return false;
      if (!verified || after !== 'allowed') {
        delete prompt.waitingForSpace;
        if (this.prompts.get(prompt.token) === prompt) this.prompts.delete(prompt.token);
        return false;
      }
      if (this.state.approvalReceipt(this.promptKey(prompt))) { delete prompt.waitingForSpace; return false; }
      return this.enqueueApproval(prompt, waiting.enqueue);
    } finally { prompt.refreshing = false; }
  }

  /** Refresh known card controls; edits never manufacture another message after a lost acknowledgement. */
  async flushApproval(): Promise<boolean> {
    let waiting: Prompt | undefined;
    for (const prompt of this.prompts.values()) {
      if (prompt.waitingForSpace) {
        if (!prompt.refreshing && prompt.waitingForSpace.attemptedAt < (waiting?.waitingForSpace?.attemptedAt ?? Infinity)) waiting = prompt;
      } else if (await this.refreshApproval(prompt)) return true;
    }
    // At most one admission check per second. A refusal must let output drain ordinary work.
    return waiting && Date.now() >= this.nextApprovalAdmissionAt ? this.retryApprovalAdmission(waiting) : false;
  }

  private async refreshApproval(prompt: Prompt): Promise<boolean> {
    if (!prompt.approval || !prompt.approvalMarkup || prompt.refreshing ||
        Date.now() < Math.max(this.approvalRefreshAt, prompt.refreshAfter ?? 0) || !this.pending(prompt)) return false;
    const key = this.promptKey(prompt);
    const receipt = this.state.approvalReceipt(key);
    if (!receipt || ['pending', 'sending'].includes(receipt.status)) return false;
    if (receipt.status !== 'held' && (receipt.status !== 'sent' || receipt.messageId === null)) {
      this.approvalRecoveryNotice(prompt);
      prompt.refreshAfter = Infinity; return true;
    }
    if (receipt.status === 'sent' && JSON.stringify(receipt.markup) === JSON.stringify(prompt.approvalMarkup)) return false;
    if (receipt.status === 'sent' && this.state.deliveryLimit.retryAt(this.config.ownerId) > Date.now()) return false;
    prompt.refreshing = true;
    this.approvalRefreshAt = Date.now() + 1000;
    let editing = false;
    try {
      if (!await this.promptAllowed(prompt)) { await this.clearPrompt(prompt); return true; }
      if (this.prompts.get(prompt.token) !== prompt || !this.pending(prompt)) return false;
      if (receipt.status === 'held') return this.state.approvalMarkup(key, prompt.approvalMarkup, prompt.token);
      if (this.state.deliveryLimit.retryAt(this.config.ownerId) > Date.now()) return false;
      try {
        editing = true;
        await this.telegram.call('editMessageReplyMarkup', { chat_id: this.config.ownerId, message_id: receipt.messageId, reply_markup: prompt.approvalMarkup });
      } catch (error) {
        if (!(error instanceof TelegramError) || error.status !== 400 || !/message is not modified|MESSAGE_NOT_MODIFIED/iu.test(error.message)) throw error;
      }
      if (!this.state.ownsApprovalCard(key, prompt.token)) return true;
      if (this.prompts.get(prompt.token) !== prompt || !this.pending(prompt)) {
        await this.clearPrompt(prompt); return true;
      }
      this.state.approvalMarkup(key, prompt.approvalMarkup, prompt.token);
      prompt.refreshAttempts = 0;
    } catch (error) {
      const retryAt = error instanceof TelegramError && error.status === 429 ? this.state.deliveryLimit.defer(this.config.ownerId, error.retryAfter ?? 2) : undefined;
      const binding = this.state.binding(prompt.binding.threadId);
      if (this.prompts.get(prompt.token) !== prompt || !this.pending(prompt) ||
          binding?.topicId !== prompt.binding.topicId || binding.cwd !== prompt.binding.cwd) return true;
      if (isMissingTopic(error)) { this.state.missingTopic(prompt.binding); prompt.refreshAfter = Infinity; }
      else if (error instanceof TelegramError && [400, 403, 404].includes(error.status)) {
        this.approvalRecoveryNotice(prompt);
        prompt.refreshAfter = Infinity;
      } else {
        prompt.refreshAttempts = Math.min((prompt.refreshAttempts ?? 0) + 1, 5);
        prompt.refreshAfter = retryAt ?? Date.now() + Math.min(2 ** prompt.refreshAttempts, 30) * 1000;
        this.approvalRefreshAt = prompt.refreshAfter;
      }
    } finally {
      prompt.refreshing = false;
      // An old HTTP edit may arrive after the new owner wrote its controls. Reconcile that known message again.
      if (editing && !this.state.ownsApprovalCard(key, prompt.token)) {
        this.state.invalidateApprovalMarkup(key);
        if (!this.state.approvalPending(prompt.approval.identity)) await this.clearPrompt(prompt);
      }
    }
    return true;
  }

  /** Telegram-generated bot service events have a separate, strictly read-only-to-Codex route. */
  private pinNotice(message: Json): void {
    const chat = object(message.chat); const from = object(message.from); const pinned = object(message.pinned_message);
    const original = object(pinned.from); const pinnedChat = object(pinned.chat);
    const serviceId = integer(message.message_id); const pinnedId = integer(pinned.message_id);
    const botId = integer(from.id);
    if (chat.id !== this.config.ownerId || chat.type !== 'private' || pinnedChat.id !== this.config.ownerId || pinnedChat.type !== 'private' ||
        from.is_bot !== true || original.is_bot !== true || !botId || botId < 1 || from.id !== original.id ||
        !serviceId || serviceId < 1 || !pinnedId || pinnedId < 1 || serviceId === pinnedId ||
        message.forward_origin || ['text', 'caption', 'photo', 'document', 'video', 'audio', 'voice', 'animation'].some(key => message[key] !== undefined)) return;
    const subject = this.state.pinnedRelayMessage(pinnedId, this.config.ownerId); if (!subject) return;
    const binding = this.state.binding(subject.threadId);
    if (!binding || binding.topicId !== subject.topicId || binding.cwd !== subject.cwd ||
        this.config.ignoredThreadIds?.includes(binding.threadId) || !this.allowed(binding.cwd, binding.threadId) ||
        pinned.message_thread_id !== undefined && pinned.message_thread_id !== binding.topicId) return;
    try {
      this.state.enqueueScreen(`notice/widget-pin-cleanup/${this.config.ownerId}/${serviceId}`, binding.topicId, '', null,
        [{ method: 'deleteMessage', params: { chat_id: this.config.ownerId, message_id: serviceId } }]);
    } catch (error) {
      // Optional cleanup must not block polling when all delivery slots are occupied.
      if (!(error instanceof DeliveryQueueFullError)) throw error;
    }
  }

  async update(update: Json): Promise<void> {
    const id = integer(update.update_id);
    if (id === undefined) return;
    const callback = object(update.callback_query);
    const message = Object.keys(callback).length ? object(callback.message) : object(update.message);
    const from = Object.keys(callback).length ? object(callback.from) : object(message.from);
    const chat = object(message.chat);
    if (!Object.keys(callback).length && message.pinned_message !== undefined) {
      this.pinNotice(message); this.state.advance(id); return;
    }
    // Authorize before any payload journal, task allocation, native request, or outbound reply.
    if (from.id !== this.config.ownerId || from.is_bot === true || chat.id !== this.config.ownerId || chat.type !== 'private') {
      this.state.advance(id); return;
    }
    const topic = integer(message.message_thread_id) ?? null;
    const text = string(message.text).trim();
    const replyId = integer(object(message.reply_to_message).message_id);
    // A continuation, unlike other callbacks, submits a new instruction and uses the input journal.
    const continuation = string(callback.data).startsWith('continue:');
    const inputBinding = topic !== null && (continuation || !Object.keys(callback).length && !text.startsWith('/') &&
      (!!text || hasAttachment(message)) && !this.state.waitingTopicRenameMenu(topic) &&
      !(replyId && this.state.topicRenameReply(topic, replyId))) ? this.state.topic(topic) : undefined;
    if (!this.state.admit(id, topic, !!inputBinding)) { this.state.advance(id); return; }
    if (inputBinding) this.inputStages.set(id, 'checking');
    let acceptedInput = false;
    try {
      if (continuation) {
        await this.continueStream(callback, message, inputBinding, id);
        if (this.inputStages.get(id) !== 'accepted') this.state.finish(id, 'done');
        return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('tr:')) {
        await this.topicRenames.callback(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('cl:')) {
        await this.sessionClose.callback(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('recover:')) {
        await this.recoverTopic(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('n:')) {
        if (await this.newSessions.callback(callback, message, topic) === 'bind') this.pendingBind = undefined;
        this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('m:')) {
        this.state.finish(id, await this.models.callback(callback, message, topic)); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('p:')) {
        this.state.finish(id, await this.permissions.callback(callback, message, topic, id)); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('v:')) {
        await this.views.callback(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('a:')) {
        await this.answerCallback(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && /^s[cd]:/u.test(string(callback.data))) {
        await this.screens.text(callback, message, topic); this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length && string(callback.data).startsWith('ar:')) {
        const key = `prompt/approval/card/${string(callback.data).slice(3)}`;
        const sourceId = integer(message.message_id);
        const prompt = sourceId !== undefined && sourceId > 0 ? [...this.prompts.values()].find(p => p.approval?.deliveryKey === key &&
          p.binding.topicId === topic && this.pending(p) && sourceId === this.state.promptMessage(`attention/approval-recovery/${key}`)) : undefined;
        await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id,
          ...(!prompt ? { text: 'This recovery control is closed or belongs to another topic.' } : {}) });
        if (prompt) await this.recoverApproval(prompt);
        this.state.finish(id, 'done'); return;
      }
      if (Object.keys(callback).length) await this.callback(callback, message, topic, id);
      else acceptedInput = await this.message(message, topic, id) === true;
      if (this.inputStages.get(id) !== 'accepted') this.state.finish(id, 'done');
    } catch (error) {
      const stage = this.inputStages.get(id);
      const notify = (text: string): void => {
        if (inputBinding) this.state.enqueue(`attention/input-status/${id}`, topic, text, null, inputBinding.cwd, inputBinding.threadId);
        else this.notice(topic, text);
      };
      if (stage === 'checking') {
        this.state.finish(id, 'not_sent');
        notify(error instanceof AttachmentError || error instanceof InputCheckError ? error.message :
          'No instruction was sent. Check the relay connection and try again.');
        return;
      }
      if (stage === 'accepted') {
        if (this.state.inputStatus(id) !== 'done') this.state.finish(id, 'done');
        notify('Codex accepted your instruction, but the relay could not finish tracking its reply. Check the conversation in Codex before repeating it.');
        acceptedInput = true;
      } else {
        if (error instanceof AttachmentError && !stage) { this.state.finish(id, 'rejected'); this.notice(topic, error.message); return; }
        if (error instanceof RpcError && !error.uncertain) {
          this.state.finish(id, 'rejected');
          notify((stage ? 'Codex did not accept the request.' : error.message) + '\nNo instruction was accepted. You can retry after resolving this issue.');
          return;
        }
        this.state.finish(id, 'uncertain');
        notify('⚠️ Delivery could not be confirmed. Do not resend yet. After reconnection, check this topic for replies and use /approvals or /questions to check for pending requests. These checks cannot confirm delivery.');
        throw error;
      }
    } finally { this.inputStages.delete(id); this.state.advance(id); }
    if (acceptedInput) await this.reactToInput(message);
  }

  private async reactToInput(message: Json): Promise<void> {
    const messageId = integer(message.message_id);
    if (messageId === undefined || messageId < 1) return;
    try {
      await this.telegram.call('setMessageReaction', {
        chat_id: this.config.ownerId, message_id: messageId, reaction: [{ type: 'emoji', emoji: '👀' }],
      });
    } catch { /* Reaction availability has no effect on accepted input. */ }
  }

  private async message(message: Json, topicId: number | null, inputId: number): Promise<boolean | void> {
    if (await this.topicRenames.message(message, topicId)) return;
    if (hasAttachment(message)) {
      return this.mediaMessage(message, topicId, inputId);
    }
    const text = string(message.text).trim();
    if (!text) return;
    if (/^\/approvals(?:\s|$)/u.test(text)) {
      if (text !== '/approvals' || topicId === null) { this.notice(topicId, 'Send /approvals without arguments inside a session topic.'); return; }
      const pending = [...this.prompts.values()].filter(p => p.approval && (p.mcp || p.options.size || p.missingDiff) &&
        p.binding.topicId === topicId && this.pending(p));
      if (!pending.length) {
        const binding = this.state.topic(topicId);
        if (binding) {
          try {
            const thread = await this.codex.read(binding.threadId, 2500);
            if (this.allowed(string(thread.cwd), binding.threadId) && this.state.topic(topicId)?.threadId === binding.threadId &&
                array(object(thread.status).activeFlags).includes('waitingOnApproval')) {
              this.notice(topicId, 'Codex is waiting for approval, but no live request is available here. Retry /approvals after reconnection or use /stop to interrupt the turn. No decision was sent.'); return;
            }
          } catch { this.notice(topicId, 'Cannot verify approvals with Codex. Retry /approvals after reconnection.'); return; }
        }
        this.notice(topicId, 'No live approvals are available in this topic. A decision already submitted will not be submitted again.');
      }
      for (const prompt of pending) {
        if (prompt.missingDiff && await this.promptAllowed(prompt) && this.pending(prompt)) await this.request(prompt.request, true);
        else await this.recoverApproval(prompt);
      }
      return;
    }
    if (/^\/(start|help)(?:\s|$)/u.test(text)) {
      this.notice(topicId, commandHelp()); return;
    }
    if (/^\/new(?:\s|$)/u.test(text)) { await this.newSessions.open(topicId, text); return; }
    if (/^\/close(?:\s|$)/u.test(text)) {
      if (text === '/close') await this.sessionClose.open(topicId);
      else this.notice(topicId, 'Send /close without arguments and choose a session.');
      return;
    }
    if (/^\/stop(?:\s|$)/u.test(text)) {
      const binding = topicId === null ? undefined : this.state.topic(topicId);
      if (text !== '/stop' || !binding) { this.notice(topicId, 'Send /stop without arguments inside an attached session topic.'); return; }
      this.state.revokeContinuation(binding.threadId);
      await this.stopCurrentTurn(binding); return;
    }
    if (/^\/clear(?:\s|$)/u.test(text)) {
      const binding = topicId === null ? undefined : this.state.topic(topicId);
      if (text !== '/clear' || !binding) { this.notice(topicId, 'Send /clear without arguments inside an attached session topic.'); return; }
      if (this.state.archivedSession(binding.threadId)) this.notice(topicId, 'This session is archived. Restore it in Codex before using /clear.');
      else await this.newSessions.clear(binding);
      return;
    }
    if (/^\/limits(?:\s|$)/u.test(text)) {
      if (text !== '/limits') { this.notice(topicId, 'Use /limits without arguments.'); return; }
      try { const snapshot = await this.codex.rateLimits(); this.screen(topicId, 'Codex account limits', formatLimits(snapshot), limitMeters(snapshot)); }
      catch { this.notice(topicId, 'Could not load Codex limits. Check the connection and Codex sign-in, then retry /limits.'); }
      return;
    }
    if (text === '/sessions') {
      const sessions = this.state.bindings().map(b => `${b.title}\n${b.threadId}\nSaved topic #${b.topicId} · ${this.sessionStatus(b)}`);
      this.screen(topicId, 'Sessions', sessions.join('\n\n') || 'No saved topics yet. Open Codex in an eligible project and send its first prompt.');
      return;
    }
    if (text === '/status') { const runtime = this.codex.runtimeInfo?.(); this.screens.enqueue(`attention/status/${randomUUID()}`, topicId, `Connected sessions: ${this.attached.size}\nRelay: ${runtime?.relayVersion ?? 'unknown'}\nProxy: ${runtime?.proxyVersion ?? 'unknown'}\nDaemon: ${runtime?.daemonVersion ?? 'unknown'}\nAPI: ${runtime?.compatibility ?? 'unknown'}\nSession discovery: ${this.config.sessionScope === 'all' ? 'automatic (all projects)' : 'selected projects'}\nView for all topics: ${this.state.viewMode() === 'widgets' ? 'Widgets · experimental' : 'Classic'}\nMessage mode: ${this.state.messageMode()}\nLive previews: ${this.state.streamingEnabled() ? 'on' : 'off'}\nPending final answers: ${this.state.pendingFinalCount()}\nUncertain deliveries: ${this.state.uncertainCount()}\nTopics awaiting recovery: ${this.state.topicOperations().length}\nConfirmed /model and /permissions selections apply to this session and future /new conversations.\nChecked: ${new Date().toISOString()}`, null, { kind: 'info', title: 'Relay status' }, true); return; }
    if (/^\/stream(?:\s|$)/u.test(text)) {
      const [, mode, extra] = text.split(/\s+/u);
      if (extra || mode !== undefined && mode !== 'on' && mode !== 'off') { this.notice(topicId, 'Use /stream on or /stream off.'); return; }
      if (mode) { this.state.setStreaming(mode === 'on'); if (mode === 'off') this.drafts.clear(); }
      this.screen(topicId, 'Live previews', `Live previews for all sessions: ${this.state.streamingEnabled() ? 'on' : 'off'}.\n/stream on — show answers as they are generated, with rich formatting\n/stream off — deliver completed messages only\nComplete answers and tables are saved separately in both modes. Changes apply immediately; an existing preview may take up to 30 seconds to disappear.`); return;
    }
    if (/^\/(?:bind|repair)(?:\s|$)/u.test(text)) {
      const [command, supplied, extra] = text.split(/\s+/u);
      let prefix = supplied;
      let selectedBind: typeof this.pendingBind;
      if (command === '/bind' && !prefix && !this.pendingBind && await this.newSessions.bindPending(topicId)) return;
      if (command === '/bind' && !prefix && this.pendingBind) {
        const pending = this.pendingBind;
        if (pending.expires < Date.now() || this.state.topicOperation(pending.threadId)?.attempt !== pending.attempt) {
          this.pendingBind = undefined; this.notice(topicId, 'The binding selection expired. Press the recovery button again.'); return;
        }
        prefix = pending.threadId;
        selectedBind = pending;
      }
      if (!prefix || extra || (command === '/bind' && topicId === null)) { this.notice(topicId, 'Use /bind SESSION_ID inside the existing topic, or /repair SESSION_ID to explicitly retry creation.'); return; }
      try {
        const session = this.topics.resolve(prefix);
        const saved = this.state.binding(session.id);
        if (saved && !this.state.topicOperation(session.id)) {
          if (topicId !== saved.topicId) {
            this.notice(topicId, `Session ${session.id.slice(0, 8)} has a saved binding to topic #${saved.topicId}.\n${await this.connectionStatus(saved)}\nOpen that topic and send /bind ${session.id}. No replacement was created and its binding was not changed.`);
            return;
          }
          await this.discover();
          this.notice(topicId, `Saved topic #${saved.topicId} for session ${session.id.slice(0, 8)}.\n${await this.connectionStatus(saved)}\nNo replacement was created; no Codex instruction was sent.`);
          return;
        }
        await this.codex.turns(session.id); // Explicit recovery must respect the same first-message gate as discovery.
        if (selectedBind) {
          let live = (await this.codex.list(s => s.id === session.id)).find(s => s.id === session.id);
          if (!live && await this.newSessions.recoverOwned(session.id)) live = (await this.codex.list(s => s.id === session.id)).find(s => s.id === session.id);
          if (!live || live.cwd !== session.cwd || !this.allowed(live.cwd, session.id) || this.config.ignoredThreadIds?.includes(session.id))
            throw new Error('The session is no longer available in the selected project. Resume it in Codex and retry recovery.');
          if (this.pendingBind !== selectedBind || selectedBind.expires < Date.now() || this.state.topicOperation(session.id)?.attempt !== selectedBind.attempt)
            throw new Error('The binding selection expired. Press the recovery button again.');
        }
        const binding = command === '/bind' ? this.topics.bind(prefix, topicId!) : await this.topics.retry(prefix);
        if (binding) {
          if (this.pendingBind?.threadId === binding.threadId) this.pendingBind = undefined;
          this.attached.delete(binding.threadId);
          await this.retireTopicPrompts(binding.threadId);
          this.notice(topicId, `Topic bound to session ${binding.threadId.slice(0, 8)}. The relay will reconnect it automatically; no Codex instruction was sent.`);
        }
      } catch (error) { this.notice(topicId, string(object(error).message) || 'Topic recovery failed.'); }
      return;
    }
    if (/^\/mode(?:\s|$)/u.test(text)) {
      const mode = text.split(/\s+/u)[1];
      if (mode !== undefined && mode !== 'all' && mode !== 'compact') { this.notice(topicId, 'Use /mode all or /mode compact.'); return; }
      if (mode) this.state.setMessageMode(mode);
      this.screen(topicId, 'Message mode', `Message mode for all sessions: ${this.state.messageMode()}.\n/mode all — every assistant message, without tool/system output\n/mode compact — first reply to Telegram input, separate replies during work, and the final answer\nChanges apply immediately to future messages.`); return;
    }
    if (text === '/questions') {
      let count = 0;
      for (const p of [...this.prompts.values()].filter(p => p.binding.topicId === topicId && p.questions.length)) {
        if (this.pending(p) && await this.asyncStillPending(p) && await this.promptAllowed(p) && this.prompts.get(p.token) === p && this.pending(p)) { this.showQuestion(p, true); count++; }
        else if (this.prompts.get(p.token) === p) await this.clearPrompt(p);
      }
      if (!count) this.notice(topicId, 'No current questions. Requests from before connection may still need the terminal.');
      return;
    }
    if (/^\/view(?:\s|$)/u.test(text)) {
      const choice = text.split(/\s+/u);
      if (choice.length > 2 || choice[1] !== undefined && !['classic', 'widgets'].includes(choice[1])) {
        this.notice(topicId, 'Use /view, /view classic or /view widgets.'); return;
      }
      await this.views.open(topicId, choice[1] as 'classic' | 'widgets' | undefined); return;
    }
    if (/^\/permissions(?:\s|$)/u.test(text)) {
      const binding = topicId === null ? undefined : this.state.topic(topicId);
      if (!binding) { this.notice(topicId, 'Open an attached session topic and send /permissions.'); return; }
      if (text !== '/permissions') { this.notice(topicId, 'Use /permissions and choose a mode with the buttons.'); return; }
      await this.permissions.open(binding); return;
    }
    if (/^\/model(?:\s|$)/u.test(text)) {
      const binding = topicId === null ? undefined : this.state.topic(topicId);
      if (!binding) { this.notice(topicId, 'Open an attached session topic and send /model.'); return; }
      if (text !== '/model') { this.notice(topicId, 'Use /model and choose a model with the buttons.'); return; }
      await this.models.open(binding); return;
    }
    const binding = topicId === null ? undefined : this.state.topic(topicId);
    if (!binding) { this.notice(topicId, 'This topic has no saved session binding. Use /sessions to find the session and its saved topic; /bind SESSION_ID only recovers a topic awaiting recovery.'); return; }
    if (!this.attached.has(binding.threadId)) { this.notice(topicId, `Saved topic #${binding.topicId} for session ${binding.threadId.slice(0, 8)}.\n${await this.connectionStatus(binding)}\nNo instruction was sent.`); return; }
    if (!this.allowed(binding.cwd, binding.threadId)) throw new Error('Project is outside configured roots.');
    const question = [...this.prompts.values()].filter(p => p.binding.topicId === topicId && p.questions.length && this.pending(p));
    if (!text.startsWith('/') && question.length) {
      const focused = question.filter(p => p.freeText);
      const target = focused.length === 1 ? focused[0] : question.length === 1 ? question[0] : undefined;
      if (!target) { this.notice(topicId, 'Several questions are pending. Choose “Type an answer” on the question you want to answer.'); return; }
      return this.answer(target, text, inputId);
    }
    if (text.startsWith('/')) { this.notice(topicId, 'Unknown command. Use /help; /model changes this session’s model settings.'); return; }
    const prompt = text;
    if (!prompt || prompt.length > 16_000) { this.notice(topicId, 'Send a text instruction of at most 16000 characters.'); return; }
    return this.sendInput(binding, inputId, prompt);
  }

  private async answerCallback(callback: Json, message: Json, topicId: number | null): Promise<void> {
    const token = /^a:([a-f0-9]{32})$/u.exec(string(callback.data))?.[1];
    const answer = token ? this.state.widgetAnswer(token) : undefined;
    const valid = (): boolean => {
      const current = topicId === null ? undefined : this.state.topic(topicId);
      return !!answer && !!current && !this.closed && answer.messageId !== null && answer.messageId === integer(message.message_id) &&
        topicId === answer.binding.topicId && this.state.historicalAnswerBinding(answer.binding) &&
        !this.config.ignoredThreadIds?.includes(answer.binding.threadId) && this.allowed(answer.binding.cwd, answer.binding.threadId) &&
        !this.config.ignoredThreadIds?.includes(current.threadId) && !this.state.topicOperation(current.threadId) && this.allowed(current.cwd, current.threadId);
    };
    const authorized = valid();
    try { await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, ...(!authorized ? { text: 'This answer is no longer available in this topic.' } : {}) }); }
    catch { /* A read-only cached reply does not depend on Telegram accepting the acknowledgement. */ }
    if (authorized && valid() && answer) {
      const current = this.state.topic(topicId!)!;
      const click = createHash('sha256').update(string(callback.id)).digest('hex');
      this.state.enqueue(`attention/widget-answer/${token}/${click}`, current.topicId, answer.text, null, current.cwd, current.threadId, displayName(answer.binding));
    }
  }

  private sessionStatus({ threadId, topicId, cwd }: Binding): string {
    if (this.config.ignoredThreadIds?.includes(threadId)) return 'Paused — ignored locally';
    if (this.state.archivedSession(threadId)) return 'Archived';
    const access = sessionDirectoryAccess(cwd, this.config, this.state.ownsScratch(cwd, threadId));
    if (access === 'unavailable') return 'Paused — folder unavailable';
    if (access === 'denied') return 'Paused — outside selected projects';
    if (this.state.topicOperation(threadId)) return 'Paused — topic recovery';
    if (this.observedUnmaterialized.has(threadId)) return 'Waiting for first local message';
    if (this.connectingSessions.has(threadId)) return 'Connecting';
    if (this.closingSessions.has(threadId)) return 'Closing';
    if (!this.attached.has(threadId) || this.closed) return 'Not connected';
    return this.state.resettingTopic(topicId) ? 'Switching sessions' : 'Connected';
  }

  private async connectionStatus(binding: Binding): Promise<string> {
    if (this.config.ignoredThreadIds?.includes(binding.threadId)) return 'This session is ignored. Re-enable it locally before reconnecting.';
    if (!this.allowed(binding.cwd, binding.threadId)) return 'This session is outside your selected projects. Select its project locally before reconnecting.';
    if (this.state.archivedSession(binding.threadId)) return 'This session is closed and its history is archived. Restore it in Codex to use this topic again.';
    if (this.attached.has(binding.threadId)) return 'The native session is connected. Send instructions in its saved topic.';
    try {
      const sessions = await this.codex.list(session => session.id === binding.threadId);
      if (!sessions.length) return `The session is not loaded as an eligible interactive session in Codex. Resume this exact session locally (codex resume ${binding.threadId}, or reopen the same conversation in the IDE). The relay will reconnect automatically; /bind ${binding.threadId} in the saved topic retries the connection.`;
      await this.codex.turns(binding.threadId);
    } catch (error) {
      if (error instanceof FirstMessageRequiredError) return error.message;
      return 'The native connection could not be checked. The saved binding does not confirm that the session is running. Check Codex locally and retry /bind in the saved topic.';
    }
    return `The native session is loaded but relay attachment has not succeeded. Check Codex locally and retry /bind ${binding.threadId} in the saved topic. Creating another Telegram topic will not reconnect it.`;
  }

  private async recoverTopic(callback: Json, message: Json, topicId: number | null): Promise<void> {
    const messageId = integer(message.message_id);
    if (!messageId || messageId < 1) {
      await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'This recovery action is no longer available.' }); return;
    }
    const match = /^recover:([a-f0-9]{32}):([br])$/u.exec(string(callback.data));
    const operation = match ? this.state.topicOperations().find(op => op.attempt.replaceAll('-', '') === match[1]) : undefined;
    const creation = operation ? this.state.findNewSession('threadId', operation.threadId) : undefined;
    const originalMenu = creation?.status === 'topic' && creation.topicId === topicId && integer(message.message_id) === this.state.promptMessage(creation.menuKey);
    const recoveryNotice = operation && topicId === null && integer(message.message_id) === this.state.promptMessage(`topic-problem/${operation.attempt}`);
    const creationNotice = creation && operation && creation.topicId === topicId &&
      [this.state.promptMessage(`notice/new-topic/${creation.id}/${operation.attempt}`), this.state.promptMessage(`notice/new-topic/${creation.id}/${operation.attempt}/${operation.status}`)].includes(integer(message.message_id));
    if (!operation || !['failed', 'uncertain'].includes(operation.status) || !(originalMenu || recoveryNotice || creationNotice)) {
      await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'This recovery action is no longer available.' }); return;
    }
    await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id });
    try {
      const session = this.topics.resolve(operation.threadId);
      let live = (await this.codex.list(s => s.id === session.id)).find(s => s.id === session.id);
      if (!live && await this.newSessions.recoverOwned(session.id)) live = (await this.codex.list(s => s.id === session.id)).find(s => s.id === session.id);
      if (!live || live.cwd !== session.cwd) throw new Error('Resume this session locally in Codex before recovering the topic.');
      await this.codex.turns(session.id);
      const current = this.state.topicOperation(session.id);
      if (current?.attempt !== operation.attempt || !['failed', 'uncertain'].includes(current.status)) throw new Error('The recovery state has changed. Check /sessions.');
      if (match![2] === 'b') {
        this.newSessions.clearPendingBind();
        this.pendingBind = { threadId: session.id, attempt: operation.attempt, expires: Date.now() + 10 * 60 * 1000 };
        this.state.enqueueOwnerNotice(`notice/recovery/${randomUUID()}`, topicId, `${operation.title}\nOpen the topic that appeared and send /bind without an ID. The selection expires in 10 minutes; no Codex instruction will be sent.`);
      } else {
        const binding = await this.topics.retry(session.id);
        if (binding) {
          this.attached.delete(binding.threadId); await this.retireTopicPrompts(binding.threadId);
          this.notice(binding.topicId, 'Topic recovered. The relay will attach the session automatically.');
        }
      }
    } catch (error) { this.notice(topicId, string(object(error).message) || 'Could not recover the topic.'); }
  }

  private async mediaMessage(message: Json, topicId: number | null, inputId: number): Promise<boolean> {
    const binding = topicId === null ? undefined : this.state.topic(topicId);
    if (!binding) throw new AttachmentError('Send attachments in an attached project topic. No instruction was sent.');
    const attachment = this.attached.get(binding.threadId);
    if (!attachment) throw new AttachmentError(`${await this.connectionStatus(binding)} No attachment was downloaded or instruction sent.`);
    if (!await this.stillAllowed(binding)) throw new AttachmentError('This session is outside your selected projects. No attachment was downloaded or instruction sent.');
    const caption = string(message.caption).trim();
    if (caption.length > 16_000) throw new AttachmentError('Attachment captions are limited to 16000 characters. No instruction was sent.');
    const pending = [...this.prompts.values()].filter(p => p.binding.threadId === binding.threadId && p.questions.length && this.pending(p));
    const focused = pending.filter(p => p.freeText);
    const question = focused.length === 1 ? focused[0] : pending.length === 1 ? pending[0] : undefined;
    if (pending.length && !question) throw new AttachmentError('Several questions are pending. Choose “Type an answer” on the intended question before attaching a file. No attachment was downloaded.');
    if (!question && this.mcpBlocksInput(binding)) return false;
    let inputs: UserInput[];
    try { inputs = await new Attachments(this.state.home, this.telegram).prepare(message); }
    catch (error) {
      if (error instanceof AttachmentError) throw error;
      throw new AttachmentError('The attachment could not be saved in the private cache. No instruction was sent.');
    }
    if (!inputs.length) throw new AttachmentError('The attachment could not be identified. No instruction was sent.');
    if (this.attached.get(binding.threadId) !== attachment) throw new AttachmentError('The session reconnected while downloading the attachment. No instruction was sent.');
    if (question) {
      const text = [caption, ...inputs.map(i => i.type === 'text' ? i.text : `Image file available for inspection: ${JSON.stringify(i.path)}`)].filter(Boolean).join('\n\n');
      return this.answer(question, text, inputId, inputs.filter(i => i.type === 'localImage'));
    }
    return this.sendInput(binding, inputId, [{ type: 'text', text: caption || 'Please inspect the attached file.' }, ...inputs]);
  }

  private async callback(callback: Json, message: Json, topicId: number | null, inputId: number): Promise<void> {
    const data = string(callback.data);
    const match = /^r:([a-f0-9]{32}):([a-z0-9]+)$/u.exec(data);
    const prompt = match ? this.prompts.get(match[1]!) : undefined;
    if (!prompt || prompt.binding.topicId !== topicId || !this.attached.has(prompt.binding.threadId) || !this.pending(prompt) ||
        prompt.mcp && (!integer(message.message_id) || integer(message.message_id) !== this.state.promptMessage(this.promptKey(prompt)))) {
      await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'This request is closed or belongs to another topic.' }); return;
    }
    if (!await this.asyncStillPending(prompt)) { await this.clearPrompt(prompt); await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'This question is closed or cannot currently be verified. Check Codex.' }); return; }
    if (!await this.promptAllowed(prompt)) { await this.clearPrompt(prompt); await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id, text: 'This session or its parent is no longer eligible for this topic.' }); return; }
    await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id });
    if (this.prompts.get(prompt.token) !== prompt || !this.pending(prompt)) return;
    const code = match![2]!;
    if (prompt.questions.length) {
      if (code === 't') {
        for (const p of this.prompts.values()) if (p.binding.topicId === topicId) p.freeText = false;
        prompt.freeText = true; this.notice(topicId, 'Send your answer as a text message in this topic.'); return;
      }
      const option = array(prompt.questions[prompt.index]?.options)[Number(code)];
      if (!option || !/^\d+$/u.test(code)) return;
      await this.answer(prompt, string(object(option).label), inputId); return;
    }
    const result = prompt.options.get(code);
    if (!result) return;
    // Consume before writing the response; a duplicated click cannot repeat a decision.
    if (prompt.approval && !this.state.consumeApproval(prompt.approval.identity)) { await this.clearPrompt(prompt); return; }
    if (prompt.mcp) {
      prompt.submittingMcp = true;
      let outcome = 'Response unconfirmed. Check the tool result before retrying.';
      try {
        const respond = () => this.codex.respond(prompt.request.id, result);
        if (prompt.request.params.threadId === prompt.binding.threadId) {
          await this.awaitAssistant(prompt.binding.threadId, inputId, string(prompt.request.params.turnId) || null, respond);
        } else await respond();
        outcome = code === 'a' ? 'Approved once. Response sent to Codex.' :
          code === 'd' ? 'Declined. Response sent to Codex.' : 'Request cancelled. Response sent to Codex.';
      } finally { await this.clearPrompt(prompt, outcome); }
      return;
    }
    await this.clearPrompt(prompt);
    if (string(prompt.request.params.threadId) !== prompt.binding.threadId) await this.codex.respond(prompt.request.id, result);
    else await this.awaitAssistant(prompt.binding.threadId, inputId, string(prompt.request.params.turnId) || null,
      () => this.codex.respond(prompt.request.id, result));
  }

  private showQuestion(prompt: Prompt, repeat = false): void {
    const waiting = this.state.reply(prompt.binding.threadId);
    if (waiting) this.state.clearReply(prompt.binding.threadId, waiting.inputId);
    const question = prompt.questions[prompt.index]!;
    const options = array(question.options).map(object);
    const rows = options.slice(0, 10).map((o, i) => [{ text: Array.from(`${i + 1} · ${string(o.label)}`).slice(0, 60).join(''), callback_data: `r:${prompt.token}:${i}` }]);
    rows.push([{ text: 'Type an answer', callback_data: `r:${prompt.token}:t` }]);
    const progress = prompt.questions.length > 1 ? ` · ${prompt.index + 1}/${prompt.questions.length}` : '';
    const choices = options.map((o, i) => `${i + 1}. ${string(o.label)}${o.description ? '\n' + string(o.description) : ''}`).join('\n\n');
    const text = `❓ ${string(question.header) || 'Codex needs your answer'}${progress}\n\n${string(question.question)}` +
      (choices ? '\n\n' + choices : '') + '\n\nChoose a button or write your own answer in this topic.';
    this.screens.enqueue(this.promptKey(prompt) + (repeat ? '/' + randomUUID() : ''), prompt.binding.topicId, text, { inline_keyboard: rows },
      { kind: 'question', title: (string(question.header) || 'Codex needs your answer') + progress, widgets: prompt.widgets });
  }
  private async answer(prompt: Prompt, text: string, inputId: number, images: UserInput[] = []): Promise<boolean> {
    if (!await this.stillAllowed(prompt.binding)) { await this.clearPrompt(prompt); return false; }
    if (!await this.asyncStillPending(prompt)) { await this.clearPrompt(prompt); this.notice(prompt.binding.topicId, 'This question is closed or cannot currently be verified. Check Codex before answering again.'); return false; }
    if (this.prompts.get(prompt.token) !== prompt || !this.pending(prompt)) return false;
    const question = prompt.questions[prompt.index]!;
    prompt.answers[string(question.id)] = { answers: [text] };
    const saved = this.progressIdentity(prompt);
    if (saved) this.state.saveQuestionAnswers(saved.key, saved.signature, prompt.answers);
    if (prompt.index + 1 < prompt.questions.length) {
      await this.clearPrompt(prompt);
      prompt.index++; prompt.freeText = false;
      // Each question gets a fresh capability; old buttons cannot answer the next question.
      prompt.token = randomBytes(16).toString('hex');
      this.prompts.set(prompt.token, prompt);
      this.showQuestion(prompt);
    } else {
      if (prompt.asyncCallId) {
        // Host async tools have no pending app-server RPC. Deliver a normal, explicit user answer.
        if (!this.state.beginAsyncAnswer(prompt.binding.threadId, prompt.asyncCallId)) return false;
        const text = prompt.questions.map(q => `Question: ${string(q.question)}\nAnswer: ${prompt.answers[string(q.id)]!.answers.join(', ')}`).join('\n\n');
        try {
          if (!await this.sendInput(prompt.binding, inputId, images.length ? [{ type: 'text', text }, ...images] : text)) {
            this.state.finishAsyncAnswer(prompt.binding.threadId, prompt.asyncCallId, 'rejected');
            return false;
          }
          this.state.finishAsyncAnswer(prompt.binding.threadId, prompt.asyncCallId, 'accepted');
          if (saved) this.state.clearQuestionAnswers(saved.key);
          await this.clearPrompt(prompt);
        } catch (error) {
          const stage = this.inputStages.get(inputId);
          const rejected = stage === 'checking' || stage !== 'accepted' && error instanceof RpcError && !error.uncertain;
          this.state.finishAsyncAnswer(prompt.binding.threadId, prompt.asyncCallId, rejected ? 'rejected' : stage === 'accepted' ? 'accepted' : 'uncertain');
          if (!rejected) await this.clearPrompt(prompt);
          if (!rejected && saved) this.state.clearQuestionAnswers(saved.key);
          throw error;
        }
      } else {
        await this.clearPrompt(prompt);
        await this.awaitAssistant(prompt.binding.threadId, inputId, string(prompt.request.params.turnId) || null,
          () => this.codex.respond(prompt.request.id, { answers: prompt.answers }));
        if (saved) this.state.clearQuestionAnswers(saved.key);
      }
    }
    return true;
  }
  private pending(prompt: Prompt): boolean {
    if (this.state.turnStop(prompt.binding.threadId, string(prompt.request.params.turnId))?.status === 'completed') return false;
    return prompt.asyncCallId ? !this.state.asyncAnswered(prompt.binding.threadId, prompt.asyncCallId) :
      (!prompt.approval || this.state.approvalPending(prompt.approval.identity) && this.state.ownsApprovalCard(prompt.approval.deliveryKey, prompt.token)) && this.codex.hasRequest(prompt.request.id);
  }
  private async asyncStillPending(prompt: Prompt): Promise<boolean> {
    if (!prompt.asyncCallId) return true;
    try {
      const questions = await this.codex.asyncQuestions?.(prompt.binding.threadId, this.state.hostSince(prompt.binding.threadId), this.state.asyncAnswerIds(prompt.binding.threadId));
      return questions?.some(q => q.callId === prompt.asyncCallId && !q.needsTerminal) === true;
    } catch { return false; }
  }
  private async syncAsyncQuestions(binding: Binding): Promise<void> {
    if (!this.codex.asyncQuestions) return;
    let questions;
    try { questions = await this.codex.asyncQuestions(binding.threadId, this.state.hostSince(binding.threadId), this.state.asyncAnswerIds(binding.threadId)); }
    catch (error) {
      if (error instanceof RpcError && error.uncertain) throw error;
      this.state.enqueue(`question-source-unavailable/${this.generation}/${binding.threadId}`, binding.topicId,
        'Host questions cannot currently be read from this Codex session. Check the terminal for questions; ordinary messages and native approvals remain connected.'); return;
    }
    questions = questions.filter(question => this.state.turnStop(binding.threadId, question.turnId)?.status !== 'completed');
    this.state.trackHostQuestions(binding.threadId, questions);
    const current = new Set(questions.map(q => q.callId));
    for (const p of [...this.prompts.values()]) {
      if (p.binding.threadId === binding.threadId && p.asyncCallId && !current.has(p.asyncCallId)) await this.clearPrompt(p);
      else if (p.binding.threadId === binding.threadId && p.asyncCallId) {
        const updated = questions.find(q => q.callId === p.asyncCallId);
        if (updated && updated.questions.length < p.questions.length) await this.clearPrompt(p);
      }
    }
    for (const q of questions) {
      if (q.needsTerminal) {
        this.attention(binding, { id: q.callId, method: 'request_user_input_async', params: { turnId: q.turnId, itemId: q.callId } },
          q.reason === 'capacity' ? 'More host questions are pending than this relay can display safely. Answer the additional questions in Codex; they were not auto-accepted.' :
            'A host question needs the terminal: its format is unsupported, too large, or marked as sensitive. Its contents were not forwarded.'); continue;
      }
      if (this.state.asyncAnswered(binding.threadId, q.callId) || [...this.prompts.values()].some(p => p.binding.threadId === binding.threadId && p.asyncCallId === q.callId)) continue;
      const prompt: Prompt = {
        token: randomBytes(16).toString('hex'), asyncCallId: q.callId, binding,
        request: { id: q.callId, method: 'request_user_input_async', params: { turnId: q.turnId } },
        options: new Map(), questions: q.questions.map((question, index) => ({ id: string(question.id) || String(index), question: question.title, options: array(question.options).map(o => ({ label: o })) })),
        answers: Object.create(null) as Record<string, { answers: string[] }>, index: 0, freeText: false,
      };
      this.restoreQuestionAnswers(prompt);
      this.prompts.set(prompt.token, prompt); this.showQuestion(prompt);
    }
  }
  private progressIdentity(prompt: Prompt): { key: string; signature: string } | undefined {
    const turn = string(prompt.request.params.turnId), item = string(prompt.request.params.itemId);
    if (!prompt.asyncCallId && (!turn || !item)) return;
    const identity = [prompt.binding.threadId, prompt.asyncCallId ?? [prompt.request.method, turn, item]];
    const signature = createHash('sha256').update(JSON.stringify(prompt.questions.map(q => ({ id: q.id, question: q.question, options: q.options })))).digest('hex');
    return { key: JSON.stringify(identity), signature };
  }
  private restoreQuestionAnswers(prompt: Prompt): void {
    const saved = this.progressIdentity(prompt);
    if (!saved) return;
    const answers = this.state.questionAnswers(saved.key, saved.signature);
    for (const q of prompt.questions) {
      const values = array(object(answers[string(q.id)]).answers);
      if (values.length && values.every(a => typeof a === 'string')) prompt.answers[string(q.id)] = { answers: values as string[] };
    }
    const missing = prompt.questions.findIndex(q => !prompt.answers[string(q.id)]);
    // Never replay a completed/uncertain native write automatically; require a fresh last answer.
    prompt.index = missing >= 0 ? missing : prompt.questions.length - 1;
  }
  private mcpBlocksInput(binding: Binding): boolean {
    const pending = [...this.prompts.values()].filter(prompt => prompt.mcp && prompt.binding.threadId === binding.threadId &&
      prompt.binding.topicId === binding.topicId && this.codex.hasRequest(prompt.request.id));
    if (!pending.length) return false;
    const actionable = pending.find(prompt => prompt.options.size && this.pending(prompt));
    const live = actionable ?? pending.find(prompt => this.pending(prompt));
    const prompt = live ?? pending[0]!;
    const advice = actionable ? 'Use the buttons on its card or /approvals to show it again.' :
      live ? 'Use /approvals to see why this request is waiting.' : 'A decision was already submitted. Check for the tool result in this topic.';
    this.state.enqueue(`attention/mcp-wait/${prompt.approval!.identity}`, binding.topicId,
      `Codex is waiting on an MCP request. Your message was not forwarded. ${advice} Use /stop to interrupt the waiting turn.`);
    return true;
  }

  private async continueStream(callback: Json, message: Json, binding: Binding | undefined, inputId: number): Promise<void> {
    const token = /^continue:([a-f0-9-]{36})$/u.exec(string(callback.data))?.[1];
    const messageId = integer(message.message_id);
    const click = token && binding && messageId && messageId > 0 ?
      { token, binding, ownerId: this.config.ownerId, messageId } : undefined;
    const receipt = click && this.state.continuation(click);
    const attachment = binding && this.attached.get(binding.threadId);
    const ready = !!receipt && !!attachment;
    try {
      await this.telegram.call('answerCallbackQuery', { callback_query_id: callback.id,
        text: ready ? 'Checking the latest turn…' : 'This continuation is no longer available here.' });
    } catch { /* A callback acknowledgement does not authorize or cancel a write. */ }
    if (!binding || !click || !receipt || !attachment) return;
    const { threadId, topicId, cwd, lastTurn } = binding;
    const eligible = (): boolean => !this.closed && this.attached.get(threadId) === attachment &&
      this.config.ownerId === click.ownerId && !this.config.ignoredThreadIds?.includes(threadId) && this.allowed(cwd, threadId) &&
      !this.closingSessions.has(threadId) && !this.connectingSessions.has(threadId) && !this.state.resettingTopic(topicId) &&
      !this.state.retiredSession(threadId) && !this.state.archivedSession(threadId) && !this.state.topicOperation(threadId) &&
      !this.state.pendingTurnStops(threadId).length && !!this.state.continuation(click) &&
      !this.codex.hasThreadRequest?.(threadId) &&
      ![...this.agentSubscriptions].some(([child, root]) => root === threadId && this.codex.hasThreadRequest?.(child)) &&
      ![...this.prompts.values()].some(p => p.binding.threadId === threadId && (this.pending(p) || this.codex.hasRequest(p.request.id)));
    const idle = async (): Promise<boolean> => {
      const thread = await this.codex.read(threadId, 3000);
      const status = object(thread.status);
      return eligible() && thread.id === threadId && thread.cwd === cwd && thread.ephemeral !== true && !thread.parentThreadId &&
        thread.canAcceptDirectInput === true && ['cli', 'vscode', 'appServer'].includes(string(thread.source)) &&
        ['idle', 'systemError'].includes(string(status.type)) && !array(status.activeFlags).length;
    };
    if (!eligible() || !await idle()) throw new InputCheckError('This conversation has changed or is waiting for input.');
    if (this.codex.asyncQuestions && (await this.codex.asyncQuestions(threadId, this.state.hostSince(threadId), this.state.asyncAnswerIds(threadId)))
      .some(q => this.state.turnStop(threadId, q.turnId)?.status !== 'completed'))
      throw new InputCheckError('Answer the pending question before continuing.');
    if (!await idle())
      throw new InputCheckError('This session is busy or no longer available here.');
    // Another turn may have started AND finished while checking questions or permissions.
    const turns = await this.codex.turns(threadId, 3000);
    if (!eligible() || !turns[0] || turns[0].id !== lastTurn || !streamFailure(turns[0]) || turns.some(turn => turn.status === 'inProgress'))
      throw new InputCheckError('This interruption is no longer the latest failed turn.');
    try {
      // No await between the final check, durable reservation, and start. Never steer an active turn.
      await this.awaitAssistant(threadId, inputId, null, () => this.codex.start(threadId, CONTINUE_INSTRUCTION),
        binding.taskName ?? undefined, click);
    } finally {
      if (this.inputStages.get(inputId) !== 'checking') {
        const reader = receipt.reader ? [[{ text: 'Text version', callback_data: `a:${receipt.reader}` }]] : [];
        try {
          await this.telegram.call('editMessageReplyMarkup', { chat_id: click.ownerId, message_id: click.messageId,
            reply_markup: { inline_keyboard: reader } });
        } catch { /* A stale button cannot reuse the consumed reservation. */ }
      }
    }
  }

  private async sendInput(binding: Binding, inputId: number, prompt: string | UserInput[], requireIdle = false,
    expected?: { signature: string; anchorTurnId: string | null }): Promise<boolean> {
    const attachment = this.attached.get(binding.threadId);
    const current = (): boolean => !!attachment && this.attached.get(binding.threadId) === attachment &&
      !this.connectingSessions.has(binding.threadId) && !this.state.topicOperation(binding.threadId) && this.allowed(binding.cwd, binding.threadId) &&
      !this.closed && !this.closingSessions.has(binding.threadId) && !this.state.archivedSession(binding.threadId) && !this.state.resettingTopic(binding.topicId) &&
      this.state.binding(binding.threadId)?.topicId === binding.topicId && this.state.binding(binding.threadId)?.cwd === binding.cwd &&
      !this.config.ignoredThreadIds?.includes(binding.threadId);
    if (!current()) throw new InputCheckError('This topic is switching conversations. Wait for completion.');
    if (!requireIdle && this.mcpBlocksInput(binding)) return false;
    const thread = await this.codex.read(binding.threadId);
    if (!this.allowed(string(thread.cwd), binding.threadId)) throw new InputCheckError('Native session moved outside configured roots.');
    if (!current() || thread.id !== binding.threadId || thread.cwd !== binding.cwd || thread.parentThreadId || thread.ephemeral === true ||
        thread.canAcceptDirectInput === false) throw new InputCheckError('Native session or topic changed.');
    const status = string(object(thread.status).type);
    if (status === 'active') {
      if (requireIdle) throw new RpcError('A new root turn has started. No replacement instruction was sent.', false);
      const turn = (await this.codex.turns(binding.threadId)).find(t => t.status === 'inProgress');
      if (!current()) throw new InputCheckError('The topic changed.');
      if (!string(turn?.id)) throw new InputCheckError('The active turn could not be identified safely. Check Codex before retrying.');
      if (this.mcpBlocksInput(binding)) return false;
      await this.awaitAssistant(binding.threadId, inputId, string(turn?.id), () => this.codex.steer(binding.threadId, string(turn?.id), prompt),
        taskTitle(array(turn?.items)) ?? taskTitle([{ type: 'userMessage', content: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt }]));
      return true;
    }
    if (status === 'systemError' && !requireIdle) {
      // Codex can retain the previous turn's failure status until the next user turn.
      const turns = await this.codex.turns(binding.threadId, 3000);
      if (turns[0]?.status !== 'failed' || !string(turns[0].id) || turns.some(turn => turn.status === 'inProgress')) {
        throw new InputCheckError('Codex reports a session error and the previous turn could not be verified as failed.');
      }
      const fresh = await this.codex.read(binding.threadId, 3000);
      if (!current() || !this.attached.has(binding.threadId) || this.state.topicOperation(binding.threadId) || fresh.id !== binding.threadId ||
          fresh.cwd !== binding.cwd || !this.allowed(binding.cwd, binding.threadId) || fresh.parentThreadId || fresh.ephemeral === true ||
          fresh.canAcceptDirectInput !== true || !['cli', 'vscode', 'appServer'].includes(string(fresh.source)) ||
          !['systemError', 'idle'].includes(string(object(fresh.status).type))) {
        throw new InputCheckError('The session changed while checking the failed turn. Send again once the session is available.');
      }
    } else if (status !== 'idle') throw new InputCheckError('This session is not ready. Open it in Codex before retrying.');

    if (expected) {
      const turns = await this.codex.turns(binding.threadId);
      const settings = this.codex.permissionState?.(binding.threadId);
      if (!current() || !settings || permissionSignature(settings) !== expected.signature ||
          (string(turns[0]?.id) || null) !== expected.anchorTurnId || turns.some(turn => turn.status === 'inProgress')) {
        throw new RpcError('The root turn or permissions changed before dispatch. No replacement instruction was sent.', false);
      }
    }
    if (!requireIdle && this.mcpBlocksInput(binding)) return false;
    await this.awaitAssistant(binding.threadId, inputId, null, () => this.codex.start(binding.threadId, prompt),
      requireIdle ? binding.taskName || binding.sessionName || 'Agent handoff' :
        taskTitle([{ type: 'userMessage', content: typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt }]));
    return true;
  }
  private async awaitAssistant(threadId: string, inputId: number, turnId: string | null, write: () => Promise<unknown>, task?: string, click?: StreamClick): Promise<void> {
    const binding = this.state.binding(threadId);
    const tracked = this.inputStages.get(inputId) === 'checking';
    if (!this.state.reserveReply(threadId, inputId, turnId, tracked, click))
      throw new InputCheckError('This continuation is no longer available.');
    try {
      if (tracked) this.inputStages.set(inputId, 'dispatching');
      const result = object(await write());
      if (tracked) {
        this.inputStages.set(inputId, 'accepted');
        this.state.finish(inputId, 'done');
      }
      const acceptedTurn = string(object(result.turn).id) || string(result.turnId);
      if (acceptedTurn) this.state.replyTurn(threadId, inputId, acceptedTurn);
      const current = this.state.binding(threadId);
      const knownTurn = acceptedTurn || turnId;
      if (knownTurn && binding && !this.closed && current?.topicId === binding.topicId && current.cwd === binding.cwd &&
          !this.config.ignoredThreadIds?.includes(threadId)) {
        this.state.rememberTask(threadId, knownTurn, task, current.taskTurnId === binding.taskTurnId || current.taskTurnId === knownTurn);
        this.widgets.refreshTask(this.state.turnBinding(current, knownTurn), knownTurn);
      }
    } catch (error) {
      if (this.inputStages.get(inputId) !== 'accepted') this.state.clearReply(threadId, inputId);
      throw error;
    }
  }
  private promptKey(prompt: Prompt): string { return prompt.approval?.deliveryKey ?? `prompt/${this.generation}/${prompt.token}/${prompt.index}`; }
  private async clearPrompt(prompt: Prompt, outcome = 'Request closed in Codex.'): Promise<void> {
    delete prompt.waitingForSpace;
    this.prompts.delete(prompt.token);
    const key = this.promptKey(prompt);
    if (prompt.approval && this.state.approvalPending(prompt.approval.identity) && !this.state.ownsApprovalCard(key, prompt.token)) return;
    const messageId = this.state.cancelPrompt(key);
    if (prompt.mcp) {
      this.state.finishMcpApprovalCard(key, prompt.token);
      if (messageId) await this.editMcpCard(key, prompt.binding.topicId, prompt.mcp.text, outcome);
      return;
    }
    if (messageId) {
      try {
        if (!await this.screens.close(key, prompt.approval ? 'Review closed' : 'Question closed'))
          await this.telegram.call('editMessageReplyMarkup', { chat_id: this.config.ownerId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
        if (prompt.approval) this.state.approvalMarkup(key, { inline_keyboard: [] }, prompt.token);
      }
      catch { /* A stale keyboard cannot pass hasRequest/token checks. */ }
      finally { if (prompt.approval && !this.state.ownsApprovalCard(key, prompt.token)) this.state.invalidateApprovalMarkup(key); }
    }
  }
  private async editMcpCard(key: string, topicId: number, card: string, outcome: string): Promise<void> {
    try {
      // Only the last message of a multipart review owns the buttons. Never try to fit the whole review into its edit.
      const summary = card.length > 3300 ? MCP_APPROVAL_TITLE : card.replace('\n\nWaiting for your decision.', '');
      await this.screens.edit(key, topicId, outcome + '\n\n' + summary,
        { inline_keyboard: [] }, { kind: 'approval', title: MCP_APPROVAL_TITLE, widgets: false });
    } catch { /* The decision capability was already retired. */ }
    this.state.invalidateApprovalMarkup(key);
  }
  private async retireTopicPrompts(threadId: string): Promise<void> {
    // A parent resume cannot replay child requests whose old destination controls were retired.
    for (const [id, rootId] of this.agentSubscriptions) if (rootId === threadId) this.agentSubscriptions.delete(id);
    for (const prompt of [...this.prompts.values()]) if (prompt.binding.threadId === threadId) await this.clearPrompt(prompt);
  }

  private async clearTurnPrompts(threadId: string, turnId: string): Promise<void> {
    if (!threadId || !turnId) return;
    for (const key of this.fileChanges.keys()) if (key.startsWith(threadId + '/')) this.fileChanges.delete(key);
    this.state.resolveApprovalTurn(threadId, turnId);
    for (const prompt of [...this.prompts.values()]) {
      if (prompt.asyncCallId && prompt.binding.threadId === threadId && prompt.request.params.turnId === turnId &&
          this.state.turnStop(threadId, turnId)?.status === 'completed') { await this.clearPrompt(prompt); continue; }
      if (!prompt.asyncCallId && !prompt.submittingMcp && (string(prompt.request.params.threadId) || prompt.binding.threadId) === threadId &&
          (!prompt.request.params.turnId || prompt.request.params.turnId === turnId)) await this.clearPrompt(prompt);
    }
  }
  private notice(topicId: number | null, text: string): void { this.state.enqueue(`notice/${randomUUID()}`, topicId, text); }
  private screen(topicId: number | null, title: string, text: string, meters?: { label: string; remaining: number }[]): void {
    this.screens.enqueue(`notice/screen/${randomUUID()}`, topicId, text, null, { kind: 'info', title, meters }, true);
  }
  private approvalRecoveryNotice(prompt: Prompt): void {
    this.state.enqueue(`attention/approval-recovery/${prompt.approval!.deliveryKey}`, prompt.binding.topicId,
      'Approval delivery was not confirmed. Use the button below or /approvals to show the pending request again. No decision will be sent.',
      { inline_keyboard: [[{ text: 'Show approval again', callback_data: `ar:${prompt.approval!.deliveryKey.split('/').at(-1)}` }]] });
  }
  private async recoverApproval(prompt: Prompt): Promise<void> {
    if (prompt.waitingForSpace) {
      if (prompt.refreshing) return;
      await this.retryApprovalAdmission(prompt);
      if (prompt.waitingForSpace && this.pending(prompt)) this.state.enqueue(`attention/approval-queue/${this.promptKey(prompt)}`,
        prompt.binding.topicId, 'The approval is waiting for space in the queue. The relay will retry while the request is open. No decision was sent.',
        null, prompt.binding.cwd, prompt.binding.threadId);
      return;
    }
    if (!prompt.approval || !this.pending(prompt) || !await this.promptAllowed(prompt) ||
        this.prompts.get(prompt.token) !== prompt || !this.pending(prompt)) {
      this.notice(prompt.binding.topicId, 'This approval is closed or cannot currently be verified. No decision was submitted.'); return;
    }
    const token = randomBytes(16).toString('hex');
    const markup = this.approvalKeyboard(prompt, token);
    const prepared = this.screens.replacement(prompt.approval.deliveryKey, markup);
    const replacement = this.state.replaceApprovalCard(prompt.approval.deliveryKey, prompt.token, token, prepared.markup, prepared.parts);
    if (!replacement) {
      this.notice(prompt.binding.topicId, 'Approval delivery is already pending. Wait for its review card; another copy was not created.'); return;
    }
    this.prompts.delete(prompt.token);
    this.prompts.set(token, { ...prompt, token, approval: { ...prompt.approval, deliveryKey: replacement.deliveryKey },
      approvalMarkup: prepared.markup, refreshing: false, refreshAfter: 0, refreshAttempts: 0 });
    if (replacement.messageId !== null) {
      // Retire stale instructions as well as buttons, including an old /stop hint on a read-only card.
      if (prompt.mcp) return this.editMcpCard(prompt.approval.deliveryKey, prompt.binding.topicId, MCP_APPROVAL_TITLE,
        'This card has been replaced. Use /approvals to see current requests.');
      try { await this.telegram.call('editMessageReplyMarkup', { chat_id: this.config.ownerId, message_id: replacement.messageId, reply_markup: { inline_keyboard: [] } }); }
      catch { /* Old capability was retired atomically; an uneditable keyboard cannot submit a decision. */ }
    }
  }
  private attention(binding: Binding, request: RpcRequest, text: string): void {
    // Terminal-only notices use native item/context identity independently of the connection.
    const identity = JSON.stringify([string(request.params.threadId) || binding.threadId, request.method, request.params.turnId,
      request.params.itemId ?? request.params.elicitationId ?? request.params]);
    const key = 'attention/' + createHash('sha256').update(identity).digest('hex');
    this.state.enqueue(key, binding.topicId, text);
  }
  private async stillAllowed(binding: Binding, timeoutMs?: number): Promise<boolean> {
    const current = await this.codex.read(binding.threadId, timeoutMs);
    if (this.allowed(string(current.cwd), binding.threadId)) return current.id === binding.threadId && current.cwd === binding.cwd;
    this.attached.delete(binding.threadId);
    this.notice(binding.topicId, 'This native session moved outside your selected projects. Relaying is paused; select that project locally to reconnect it.');
    return false;
  }

  private async requestRoute(threadId: string): Promise<{ binding: Binding; agent?: AgentOrigin } | undefined> {
    if (!threadId || this.config.ignoredThreadIds?.includes(threadId)) return;
    const binding = this.state.binding(threadId);
    if (binding && this.attached.has(threadId)) return await this.stillAllowed(binding) ? { binding } : undefined;
    try {
      const route = await agentRoute(threadId, this.codex, this.config, id => this.attached.has(id) ? this.state.binding(id) : undefined, cwd => this.state.ownsScratch(cwd));
      if (!route) this.agentSubscriptions.delete(threadId);
      return route;
    } catch (error) { this.agentSubscriptions.delete(threadId); throw error; }
  }

  private async promptAllowed(prompt: Prompt): Promise<boolean> {
    const route = await this.requestRoute(string(prompt.request.params.threadId) || prompt.binding.threadId);
    return route?.binding.threadId === prompt.binding.threadId && route.binding.topicId === prompt.binding.topicId && route.binding.cwd === prompt.binding.cwd;
  }
}
