import { object, string, type Binding, type Json } from './types.js';

// Never interpolate the failure, partial output, or previous user message into the new instruction.
export const CONTINUE_INSTRUCTION = 'Continue the task from the interrupted response in this conversation. ' +
  'First verify which steps already completed, including changes to files and external services. ' +
  'Do only the remaining work. Do not repeat completed actions or actions with an uncertain outcome. ' +
  'If you cannot verify an outcome, ask me before retrying. Keep all existing constraints and approvals.';

export function streamFailure(turn: Json): string | undefined {
  if (turn.status !== 'failed') return;
  const error = object(turn.error);
  const message = string(error.message).trim();
  // Only a terminal native error qualifies. Assistant text can quote the exact same diagnostic.
  if (!/^stream disconnected before completion:/iu.test(message)) return;
  const reason = /stream closed before response\.completed/iu.test(message)
    ? 'Codex lost the response stream before the final event arrived.'
    : /error decoding response body/iu.test(message)
      ? 'Codex could not read the rest of the response stream.'
      : 'The Codex response stream ended unexpectedly.';
  return reason + ' Some steps may already be complete.';
}

export const CONTINUE_HINT = 'Continue asks Codex to check what finished and do only the remaining work. Nothing restarts automatically.';

export interface StreamClick {
  token: string;
  ownerId: number;
  messageId: number;
  binding: Binding;
}
