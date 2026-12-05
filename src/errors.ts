export type ErrorCode =
  | 'E_USAGE'
  | 'E_SCHEMA'
  | 'E_NOT_FOUND'
  | 'E_CONFLICT'
  | 'E_TOOLCHAIN'
  | 'E_DSP_VERIFY'
  | 'E_WASM'
  | 'E_INTERNAL';

export type ErrorCategory =
  | 'usage'
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'toolchain'
  | 'dsp'
  | 'wasm'
  | 'internal';

export interface ErrorSpec {
  readonly category: ErrorCategory;
  readonly retryable: boolean;
}

export const ERROR_REGISTRY: Record<ErrorCode, ErrorSpec> = {
  E_USAGE: { category: 'usage', retryable: false },
  E_SCHEMA: { category: 'validation', retryable: false },
  E_NOT_FOUND: { category: 'not_found', retryable: false },
  E_CONFLICT: { category: 'conflict', retryable: false },
  E_TOOLCHAIN: { category: 'toolchain', retryable: true },
  E_DSP_VERIFY: { category: 'dsp', retryable: false },
  E_WASM: { category: 'wasm', retryable: false },
  E_INTERNAL: { category: 'internal', retryable: false },
};

export interface FeluccaErrorOptions {
  pointer?: string;
  hint?: string;
  received?: unknown;
  retryable?: boolean;
  cause?: unknown;
}

export interface FeluccaErrorPayload {
  code: ErrorCode;
  category: ErrorCategory;
  retryable: boolean;
  message: string;
  pointer?: string;
  hint?: string;
  received?: unknown;
}

export class FeluccaError extends Error {
  readonly code: ErrorCode;
  readonly category: ErrorCategory;
  readonly retryable: boolean;
  readonly pointer?: string;
  readonly hint?: string;
  readonly received?: unknown;

  constructor(code: ErrorCode, message: string, options: FeluccaErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'FeluccaError';
    const spec = ERROR_REGISTRY[code];
    this.code = code;
    this.category = spec.category;
    this.retryable = options.retryable ?? spec.retryable;
    if (options.pointer !== undefined) {
      this.pointer = options.pointer;
    }
    if (options.hint !== undefined) {
      this.hint = options.hint;
    }
    if (options.received !== undefined) {
      this.received = options.received;
    }
  }

  toPayload(): FeluccaErrorPayload {
    const payload: FeluccaErrorPayload = {
      code: this.code,
      category: this.category,
      retryable: this.retryable,
      message: this.message,
    };
    if (this.pointer !== undefined) {
      payload.pointer = this.pointer;
    }
    if (this.hint !== undefined) {
      payload.hint = this.hint;
    }
    if (this.received !== undefined) {
      payload.received = this.received;
    }
    return payload;
  }
}

export function toFeluccaError(err: unknown): FeluccaError {
  if (err instanceof FeluccaError) {
    return err;
  }
  if (err instanceof Error) {
    return new FeluccaError('E_INTERNAL', err.message, { cause: err });
  }
  return new FeluccaError('E_INTERNAL', String(err));
}

export function exitCodeForError(err: unknown): number {
  const fe = toFeluccaError(err);
  return fe.code === 'E_USAGE' ? 2 : 1;
}

export function formatErrorJson(err: unknown): string {
  const fe = toFeluccaError(err);
  return JSON.stringify({ error: fe.toPayload() });
}
