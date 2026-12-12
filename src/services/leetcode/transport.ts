// HTTP/GraphQL transport for the LeetCode client: concurrency + spacing gate, retry/backoff, error mapping.
// Never sends cookies or credentials. Every failure becomes a LeetCodeApiError.
import { LeetCodeApiError } from '../../types.js';
import { GRAPHQL_PATH } from './queries.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TransportOptions {
  baseUrl: string;
  fetch: FetchLike;
  /** Wall clock in ms. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Max requests in flight at once. */
  maxConcurrent: number;
  /** Minimum gap between two request starts, ms. */
  minSpacingMs: number;
  /** Retries after the first attempt for 429 / 5xx / network errors. */
  maxRetries: number;
  /** First backoff delay; doubles per retry. */
  backoffBaseMs: number;
  /** A Retry-After longer than this is not waited for: the call fails with status 429 instead. */
  maxRetryDelayMs: number;
  requestTimeoutMs: number;
  userAgent: string;
}

export interface GraphQLResponse<T> {
  status: number;
  data: T | null;
  errors: Array<{ message?: string }>;
}

/** Limits concurrency and spaces out request starts. */
export class RequestGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private nextStart = 0;

  constructor(
    private readonly max: number,
    private readonly spacingMs: number,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      // The releasing task hands its slot over, so `active` stays unchanged.
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active++;
    }
    try {
      const t = this.now();
      const startAt = Math.max(t, this.nextStart);
      this.nextStart = startAt + this.spacingMs;
      if (startAt > t) await this.sleep(startAt - t);
      return await fn();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** Parse a Retry-After header (delta-seconds or HTTP date) into ms; null when absent or invalid. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (v === '') return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const date = Date.parse(v);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

/** One-line, tag-free excerpt of a response body for error messages. */
export function excerpt(body: string, max = 120): string {
  const text = body.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function describeBlock(status: number, body: string): string {
  const code = /error code:?\s*(\d{4})/i.exec(body)?.[1];
  const cloudflare = /cloudflare|cf-ray|just a moment|attention required|error code:?\s*\d{4}/i.test(body);
  if (cloudflare) {
    return `LeetCode request blocked by Cloudflare (HTTP ${status}${code ? `, error code ${code}` : ''})`;
  }
  const text = excerpt(body);
  return `LeetCode returned HTTP ${status}${text ? `: ${text}` : ''}`;
}

export class LeetCodeTransport {
  private readonly gate: RequestGate;

  constructor(private readonly opts: TransportOptions) {
    this.gate = new RequestGate(opts.maxConcurrent, opts.minSpacingMs, opts.now, opts.sleep);
  }

  /**
   * POST one GraphQL operation. Retries 429/5xx/network failures (exponential backoff, Retry-After honored).
   * Resolves with the parsed envelope even when `errors` is present; the caller decides what that means.
   * Rejects with LeetCodeApiError for HTTP errors, non-JSON bodies and exhausted retries.
   */
  async post<T>(query: string, variables: Record<string, unknown>): Promise<GraphQLResponse<T>> {
    const { opts } = this;
    const url = `${opts.baseUrl}${GRAPHQL_PATH}`;
    const body = JSON.stringify({ query, variables });
    let lastError: LeetCodeApiError | undefined;

    for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
      let retryAfterMs: number | null = null;
      try {
        const res = await this.gate.run(() => this.send(url, body));
        const text = await res.text();

        if (res.status === 429 || res.status >= 500) {
          retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), opts.now());
          lastError = new LeetCodeApiError(
            res.status === 429 ? `LeetCode rate limit hit (HTTP 429)${/1015/.test(text) ? ' [Cloudflare 1015]' : ''}` : describeBlock(res.status, text),
            res.status,
          );
        } else {
          return this.parse<T>(res.status, text);
        }
      } catch (err) {
        if (err instanceof LeetCodeApiError) throw err;
        lastError = new LeetCodeApiError(`LeetCode request failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      if (attempt === opts.maxRetries) break;
      const delay = retryAfterMs ?? opts.backoffBaseMs * 2 ** attempt;
      if (delay > opts.maxRetryDelayMs) break; // server asks for too long a pause: fail fast
      await opts.sleep(delay);
    }
    throw lastError ?? new LeetCodeApiError('LeetCode request failed');
  }

  private send(url: string, body: string): Promise<Response> {
    const { opts } = this;
    return opts.fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': opts.userAgent,
        Referer: `${opts.baseUrl}/`,
      },
      body,
      signal: AbortSignal.timeout(opts.requestTimeoutMs),
    });
  }

  private parse<T>(status: number, text: string): GraphQLResponse<T> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LeetCodeApiError(
        `${describeBlock(status, text)}${status >= 200 && status < 300 ? ' (response was not JSON)' : ''}`,
        status,
      );
    }
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      throw new LeetCodeApiError(`LeetCode returned an unexpected JSON payload (HTTP ${status})`, status);
    }
    const obj = json as { data?: T | null; errors?: unknown };
    const errors = Array.isArray(obj.errors) ? (obj.errors as Array<{ message?: string }>) : [];
    if (status < 200 || status >= 300) {
      const msg = errors[0]?.message;
      throw new LeetCodeApiError(`LeetCode returned HTTP ${status}${msg ? `: ${msg}` : ''}`, status);
    }
    return { status, data: obj.data ?? null, errors };
  }
}

/** Throw LeetCodeApiError when the envelope carries GraphQL errors or no data. */
export function unwrap<T>(res: GraphQLResponse<T>): T {
  if (res.errors.length > 0) {
    throw new LeetCodeApiError(`LeetCode GraphQL error: ${res.errors.map((e) => e.message ?? 'unknown').join('; ')}`, res.status);
  }
  if (res.data === null) throw new LeetCodeApiError('LeetCode GraphQL response had no data', res.status);
  return res.data;
}
