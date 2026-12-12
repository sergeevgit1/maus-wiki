export type WikiErrorCode =
  | 'INVALID_PATH'
  | 'INVALID_SPACE'
  | 'INVALID_ARGUMENT'
  | 'INVALID_FRONTMATTER'
  | 'NOT_FOUND'
  | 'ALREADY_EXISTS'
  | 'CONFLICT'
  | 'IMMUTABLE'
  | 'RESERVED'
  | 'TOO_LARGE'
  | 'PATCH_AMBIGUOUS'
  | 'SEARCH_FAILED'
  | 'READ_ONLY';

/**
 * Errors that are safe to show to an MCP client. Messages never contain
 * absolute host paths: callers pass only space-relative paths.
 */
export class WikiError extends Error {
  readonly code: WikiErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: WikiErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'WikiError';
    this.code = code;
    this.details = details;
  }

  toJSON(): { error: { code: WikiErrorCode; message: string; details: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, details: this.details } };
  }
}

export function toWikiError(error: unknown): WikiError {
  if (error instanceof WikiError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new WikiError('INVALID_ARGUMENT', message);
}
