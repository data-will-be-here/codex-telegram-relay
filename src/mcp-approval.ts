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

function railwayTarget(params: Json): { server: string; environment: string; beforeMerge: boolean } | undefined {
  const meta = object(params._meta);
  const server = string(params.serverName);
  if (toolName(meta.tool_name) !== 'accept-deploy' || !/railway/iu.test(server + '/' + string(meta.connector_name) + '/' + string(meta.connector_id))) return;
  const args = object(meta.tool_params);
  return { server, environment: label(args.environmentId ?? args.environment_id),
    beforeMerge: (args.applyBeforeMerge ?? args.apply_before_merge) === true };
}

export function needsRailwayReview(params: Json): boolean {
  return params.mode === 'form' && object(params._meta).codex_approval_kind === 'mcp_tool_call' && !!railwayTarget(params)?.environment;
}

function stagedReview(params: Json, items: Json[]): string | undefined {
  const target = railwayTarget(params);
  if (!target?.environment) return;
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
  const project = label(object(preview.project).name);
  const staged = object(preview.staged);
  if (environment.id !== target.environment || !name || !project || preview.destructive !== false ||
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
  const review = [`Project: ${project}`, `Environment: ${name} (${target.environment})`,
    ...(target.beforeMerge ? ['Deploy before merging the pull request.'] : []),
    'Deploy all staged changes in this environment. Reviewed snapshot from this turn:', ...changes].join('\n');
  return review.length <= 2100 ? review : undefined;
}

export function mcpReview(params: Json, items: Json[]): McpReview {
  const meta = object(params._meta);
  const schema = object(params.requestedSchema);
  const title = MCP_APPROVAL_TITLE;
  if (params.mode !== 'form' || meta.codex_approval_kind !== 'mcp_tool_call' || schema.type !== 'object' ||
      !record(schema.properties) || Object.keys(schema.properties).length !== 0 ||
      Object.keys(schema).some(key => !['type', 'properties', 'required', '$schema', 'additionalProperties'].includes(key)) ||
      schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length !== 0)) {
    const reason = params.mode === 'url' ? 'This request needs a browser flow in Codex.' :
      params.mode === 'openai/userVerification' ? 'This request needs native identity verification.' :
      'This MCP form needs input that Telegram cannot collect.';
    return { text: `${title}\n\n${reason}\nUse /stop in this topic to interrupt the waiting turn.`, supported: false, allow: false };
  }
  const server = label(params.serverName);
  const tool = label(meta.tool_name);
  const target = railwayTarget(params);
  const review = target ? stagedReview(params, items) : undefined;
  // Tool arguments can contain secrets. Only the reviewed Railway fields are copied to Telegram.
  const allow = !!server && !!tool && (target ? !!review :
    (meta.tool_params === undefined || record(meta.tool_params) && Object.keys(meta.tool_params).length === 0) &&
    (!Array.isArray(meta.tool_params_display) || !meta.tool_params_display.length));
  const details = review ?? (allow ? 'Run this tool once.' : target ?
    'A matching review of staged changes is unavailable. Review the environment in Railway or decline this request.' :
    'The tool arguments cannot be reviewed in Telegram. Review them in Codex or decline this request.');
  return { text: [title, 'Waiting for your decision.', `MCP server: ${server || 'Unknown'}`, tool && `Tool: ${tool}`, details].filter(Boolean).join('\n\n'),
    supported: true, allow };
}
