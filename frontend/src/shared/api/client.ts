export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  token?: string | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onUnauthorized?: () => void;
}

export function createIdempotencyKey(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}:${rand}`;
}

export async function apiRequest<T>(url: string, options: ApiRequestOptions = {}): Promise<T> {
  const headers = new Headers();
  if (options.token) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }
  if (options.idempotencyKey) {
    headers.set('Idempotency-Key', options.idempotencyKey);
  }
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (options.body !== undefined && !isFormData) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 20_000;
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  const signal = options.signal ?? controller.signal;
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body:
        options.body === undefined
          ? undefined
          : isFormData
            ? (options.body as FormData)
            : JSON.stringify(options.body),
      signal,
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (res.status === 401 && options.onUnauthorized) {
      options.onUnauthorized();
    }

    if (!res.ok) {
      const errEnvelope =
        typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? (parsed as { error?: { code?: string; message?: string; details?: unknown } }).error
          : undefined;
      throw new ApiError(
        res.status,
        errEnvelope?.code ?? `HTTP_${res.status}`,
        errEnvelope?.message ?? (typeof parsed === 'string' && parsed ? parsed : res.statusText),
        errEnvelope?.details,
      );
    }

    return parsed as T;
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}
