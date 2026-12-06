import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

import { isEmailMcpError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import { redactDeep, truncateForError } from '../core/redact.js';

export function textResult(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

export function errorResult(error: unknown, logger: Logger): CallToolResult {
  if (isEmailMcpError(error)) {
    const details = error.details === undefined ? undefined : redactDeep(error.details);
    return {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: {
            code: error.code,
            message: truncateForError(error.message),
            retryable: error.retryable,
            ...(details === undefined ? {} : { details }),
          },
        }, null, 2),
      }],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('_NOT_FOUND:')) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'NOT_FOUND', message, retryable: false } }, null, 2) }] };
  }
  if (message.startsWith('JOB_NOT_AUTHORIZED') || message.startsWith('ACCOUNT_DISABLED') || message.startsWith('GRANT_')) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'FORBIDDEN', message, retryable: false } }, null, 2) }] };
  }
  // V0.4.4: honest rejection codes for the approval/draft send boundary so
  // callers (and acceptance tests) can distinguish WHY a submit was refused.
  if (message.startsWith('APPROVAL_TOKEN_REJECTED:')) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'APPROVAL_INVALID', message, retryable: false } }, null, 2) }] };
  }
  if (message.startsWith('DRAFT_ALREADY_SENT') || message.startsWith('APPROVAL_UNCONFIGURED')) {
    return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: message.startsWith('DRAFT_ALREADY_SENT') ? 'APPROVAL_ALREADY_USED' : 'CONFIG_INVALID', message, retryable: false } }, null, 2) }] };
  }
  logger.error('unhandled_engine_tool_error', { error });
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'An internal error occurred.', retryable: false } }, null, 2) }],
  };
}

export function wrap<TArgs>(logger: Logger, handler: (args: TArgs) => Promise<unknown> | unknown): (args: TArgs) => Promise<CallToolResult> {
  return async (args: TArgs) => {
    try {
      return textResult(await handler(args));
    } catch (error) {
      return errorResult(error, logger);
    }
  };
}
