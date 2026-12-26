import { object, string, type Json } from './types.js';

export const MCP_ELICITATION = 'mcpServer/elicitation/request';
export const MCP_APPROVAL_TITLE = 'MCP tool approval';

export interface McpReview {
  text: string;
  supported: boolean;
  allow: boolean;
}

function record(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function label(value: unknown): string {
  const text = string(value).trim();
  return text.length <= 160 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) ? text : '';
}

function toolName(value: unknown): string {
  return string(value).split(/\.|__/u).at(-1)?.replaceAll('_', '-') ?? '';
}

type RailwayTarget = { server: string } & (
  { environmentId: string; beforeMerge: boolean } |
  { projectName: string; environmentName: string }
);

function railwayTarget(params: Json): RailwayTarget | undefined {
  const meta = object(params._meta);
  const server = string(params.serverName);
  if (meta.codex_approval_kind === 'mcp_tool_call' && toolName(meta.tool_name) === 'accept-deploy' &&
      /railway/iu.test(server + '/' + string(meta.connector_name) + '/' + string(meta.connector_id))) {
    const args = object(meta.tool_params);
    return { server, environmentId: label(args.environmentId ?? args.environment_id),
      beforeMerge: (args.applyBeforeMerge ?? args.apply_before_merge) === true };
  }
  // Railway can ask for confirmation itself, without Codex's tool approval metadata.
  if (server !== 'railway' || Object.keys(meta).length) return;
  const prompt = /^Deploy the staged changes to (.{1,160}?) \/ (.{1,160}?)\?(?:\s|$)/u.exec(string(params.message));
  const projectName = label(prompt?.[1]);
  const environmentName = label(prompt?.[2]);
  if (projectName && environmentName) return { server, projectName, environmentName };
}

function emptyForm(params: Json): boolean {
  const schema = object(params.requestedSchema);
  return params.mode === 'form' && schema.type === 'object' &&
    record(schema.properties) && Object.keys(schema.properties).length === 0 &&
    Object.keys(schema).every(key => ['type', 'properties', 'required', '$schema', 'additionalProperties', 'title', 'description'].includes(key)) &&
    (schema.required === undefined || Array.isArray(schema.required) && schema.required.length === 0);
}

export function needsRailwayReview(params: Json): boolean {
  return emptyForm(params) && !!railwayTarget(params);
}

function stagedReview(target: RailwayTarget, items: Json[]): string | undefined {
  // Use only the latest Railway operation in this turn, so a later mutation invalidates the snapshot.
  const last = items.findLast(item => item.type === 'mcpToolCall' && item.server === target.server &&
    (toolName(item.tool) === 'get-staged-changes' || item.readOnlyHint !== true &&
      !(toolName(item.tool) === 'accept-deploy' && item.status === 'inProgress')));
  if (toolName(last?.tool) !== 'get-staged-changes' || last?.status !== 'completed') return;
  const result = object(last.result);
  let preview = object(result.structuredContent);
  if (!Object.keys(preview).length && Array.isArray(result.content) && result.content.length === 1) {
    const part = object(result.content[0]);
    const text = string(part.text);
    if (part.type !== 'text' || text.length > 100_000) return;
    try { preview = object(JSON.parse(text)); } catch { return; }
  }
  const environment = object(preview.environment);
  const name = label(environment.name);
  const project = object(preview.project);
  const projectName = label(project.name);
  const environmentId = label(environment.id);
  const args = object(last.arguments);
  const matches = 'environmentId' in target ? environmentId === target.environmentId :
    name === target.environmentName && projectName === target.projectName &&
    environment.id === args.environmentId && typeof project.id === 'string' && project.id === args.projectId;
  const staged = object(preview.staged);
  if (!matches || !environmentId || !name || !projectName || preview.destructive !== false ||
      staged.status !== 'STAGED' || !Array.isArray(preview.resources) || !Array.isArray(preview.sharedVariables) ||
      !Array.isArray(preview.managedDatabaseEdits) || preview.managedDatabaseEdits.length > 0) return;
  const changes: string[] = [];
  for (const entry of preview.resources) {
    const resource = object(entry);
    const name = label(resource.name);
    const action = string(resource.action);
    const kind = string(resource.kind);
    if (!name || !['create', 'update'].includes(action) || !['service', 'volume', 'bucket', 'group'].includes(kind) ||
        !Array.isArray(resource.changes)) return;
    const fields = resource.changes.map(field => label(object(field).displayName));
    if (fields.some(field => !field)) return;
    changes.push(`• ${action} ${kind} ${name}${fields.length ? ' — ' + fields.join(', ') : ''}`);
  }
  const variables = preview.sharedVariables.map(variable => label(object(variable).displayName));
  if (variables.some(variable => !variable)) return;
  if (variables.length) changes.push('• Shared variables — ' + variables.join(', '));
  if (preview.privateNetworkDisabled) changes.push('• Update private networking');
  if (!changes.length) return;
  const review = [`Deploy the staged changes to ${projectName} / ${name}?`, `Environment: ${name} (${environmentId})`,
    ...('beforeMerge' in target && target.beforeMerge ? ['Deploy before merging the pull request.'] : []),
    'Deploy all staged changes in this environment. Reviewed snapshot from this turn:', ...changes].join('\n');
  return review.length <= 2100 ? review : undefined;
}

// Only public-facing confirmation text may leave the server request. Never serialize
// the request, schema, tool parameters, or display parameters to produce a review.
function unsafeText(value: string): boolean {
  return /[\p{Cf}\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bbearer\s+\S+|\bbasic\s+[a-z0-9+/]{12,}={0,2}\b/iu.test(value) ||
    /\b(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9_]{12,}|github_pat_\w+|AKIA[A-Z\d]{16}|\d{6,}:[\w-]{30,})/iu.test(value) ||
    /(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|signature|private[_-]?key)["']?\s*[:=]\s*\S|:\/\/[^/\s]+:[^/\s]+@/iu.test(value);
}

// A server can echo an unlabelled credential from a named argument into its prompt.
// Compare locally, without including the value in logs, the outbox or a redacted approval.
function exposesSecret(text: string, meta: Json): boolean {
  const secretKey = /password|passwd|secret|token|api[_-]?key|authorization|cookie|signature|private[_-]?key/iu;
  let budget = 2048;
  function exposed(value: unknown, sensitive = false, depth = 0): boolean {
    if (--budget < 0 || depth > 16) return true;
    if (Array.isArray(value)) return value.some(item => exposed(item, sensitive, depth + 1));
    if (!record(value)) return sensitive && (typeof value === 'string' || typeof value === 'number') &&
      String(value).length > 0 && text.includes(String(value));
    const marked = value.sensitive === true || value.isSecret === true ||
      [value.name, value.key, value.label].some(key => secretKey.test(string(key)));
    return Object.entries(value).some(([key, item]) =>
      exposed(item, sensitive || secretKey.test(key) || marked && key === 'value', depth + 1));
  }
  return exposed(meta.tool_params) || exposed(meta.tool_params_display);
}

export function mcpReview(params: Json, items: Json[]): McpReview {
  const title = MCP_APPROVAL_TITLE;
  if (params.mode !== 'form') {
    const reason = params.mode === 'url' ? 'This request needs a browser flow in Codex.' :
      params.mode === 'openai/userVerification' ? 'This request needs native identity verification.' :
      'This MCP request uses an unknown interaction mode.';
    return { text: `${title}\n\n${reason}\nUse /stop in this topic to interrupt the waiting turn.`, supported: false, allow: false };
  }
  const meta = object(params._meta);
  const server = label(params.serverName);
  const blocked = (reason: string): McpReview => ({
    text: [title, reason,
      'You can decline or cancel this request here. Use /approvals to show the card again.'].filter(Boolean).join('\n\n'),
    supported: false, allow: false,
  });
  if (!emptyForm(params)) return blocked('The form has fields or constraints that the relay cannot submit.');
  const target = railwayTarget(params);
  const tool = label(meta.tool_name) || (target ? 'accept-deploy' : '');
  const message = string(params.message);
  if (!server || !message.trim() || message.length > 40_000 || meta.tool_name !== undefined && !label(meta.tool_name))
    return blocked('A complete confirmation could not be displayed.');
  const review = target && stagedReview(target, items);
  const displayed = [server, tool, message, review].join('\n');
  if (meta.sensitive === true || meta.isSecret === true || params.sensitive === true || params.isSecret === true ||
      unsafeText(displayed) || exposesSecret(displayed, meta))
    return blocked('The confirmation may contain private credentials or hidden characters. Its text was withheld.');

  // A malformed or unrecognized deployment prompt must never become a generic approval.
  const railway = /railway/iu.test(server + '/' + string(meta.connector_name) + '/' + string(meta.connector_id));
  const deployment = !!target || railway && (toolName(tool) === 'accept-deploy' ||
    /\b(?:accept[-_])?deploy(?:ment|ing)?\b/iu.test(message.split('?', 1)[0]!));
  const details = deployment ? review ?? 'A matching review of staged changes is unavailable. You can decline or cancel this request.' :
    'Only the server confirmation is shown. Tool arguments are hidden. Allow once applies to this request only.';
  return { text: [title, 'Waiting for your decision.', `MCP server: ${server}`, tool && `Tool: ${tool}`, message, details]
    .filter(Boolean).join('\n\n'), supported: true, allow: !deployment || !!review };
}
