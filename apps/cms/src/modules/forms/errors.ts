import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError } from 'zod';
import type { AppEnv } from '../../env';

export interface FormIssue {
  code: string;
  message: string;
  /** Dotted path, e.g. `data.email`. */
  field?: string;
}

export class FormError extends Error {
  constructor(
    readonly code: string,
    readonly status: ContentfulStatusCode,
    message: string,
    readonly issues?: FormIssue[],
  ) {
    super(message);
    this.name = 'FormError';
  }
}

export function zodFormIssues(error: ZodError, prefix = ''): FormIssue[] {
  return error.issues.map((i) => ({
    code: 'VALIDATION',
    message: i.message,
    field: [prefix, ...i.path.map(String)].filter(Boolean).join('.'),
  }));
}

/** Map a thrown error onto `{ errors: [...] }`; rethrows anything unknown. */
export function formErrorResponse(c: Context<AppEnv>, err: unknown): Response {
  if (err instanceof FormError) {
    return c.json({ errors: err.issues ?? [{ code: err.code, message: err.message }] }, err.status);
  }
  if (err instanceof ZodError) return c.json({ errors: zodFormIssues(err) }, 400);
  throw err;
}
