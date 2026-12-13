/**
 * Nodely algod/indexer client: every request goes through the shared rate
 * limiter and the daily budget, is counted (bytes and requests, including
 * failures), and is retried with exponential backoff. HTTP 429 honours
 * Retry-After.
 */
import { httpGet, httpPost, type RequestBody } from './http.js';
import type { Budget, Category } from './budget.js';
import type { RateLimiter } from './budget.js';
import { log, sleep } from '../log.js';

export class HttpError extends Error {
  constructor(readonly status: number, readonly url: string, readonly body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
  }
}

/** The indexer gave up on a query (Postgres statement timeout): ask for a smaller round window. */
export class QueryTimeoutError extends HttpError {}

export interface ClientOptions {
  algodUrl: string;
  indexerUrl: string;
  maxAttempts?: number;
}

type Service = 'algod' | 'indexer';
type Query = Record<string, string | number | boolean | undefined>;

export class NodelyClient {
  private readonly maxAttempts: number;

  constructor(
    private readonly opts: ClientOptions,
    private readonly limiter: RateLimiter,
    readonly budget: Budget,
  ) {
    this.maxAttempts = opts.maxAttempts ?? 8;
  }

  url(service: Service, path: string, query: Query = {}): string {
    const base = service === 'algod' ? this.opts.algodUrl : this.opts.indexerUrl;
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    return `${base}${path}${qs ? '?' + qs : ''}`;
  }

  async get<T>(service: Service, path: string, query: Query, cat: Category): Promise<T> {
    return this.send<T>(service, path, query, cat);
  }

  /** POST (algod: /v2/transactions/simulate, /v2/teal/disassemble); counted and retried like a GET. */
  async post<T>(service: Service, path: string, query: Query, body: RequestBody, cat: Category): Promise<T> {
    return this.send<T>(service, path, query, cat, body);
  }

  private async send<T>(service: Service, path: string, query: Query, cat: Category, reqBody?: RequestBody): Promise<T> {
    const url = this.url(service, path, query);
    for (let attempt = 1; ; attempt++) {
      await this.budget.waitFor(cat);
      await this.limiter.acquire();
      let status = 0;
      let retryAfterMs: number | undefined;
      let body = '';
      try {
        const res = reqBody ? await httpPost(url, reqBody) : await httpGet(url);
        status = res.status;
        body = res.body.toString('utf8');
        const throttled = status === 429;
        this.budget.record(cat, res.bodyBytes, res.wireBytes, { error: status >= 400, throttled });
        if (status >= 200 && status < 300) return JSON.parse(body) as T;
        if (throttled) retryAfterMs = parseRetryAfter(res.headers['retry-after']);
        else if (/statement timeout|canceling statement/i.test(body)) throw new QueryTimeoutError(status, url, body);
        else if (status >= 400 && status < 500) throw new HttpError(status, url, body);
      } catch (e) {
        if (e instanceof HttpError) throw e;
        if (status === 0) this.budget.record(cat, 0, 0, { error: true });
        body = (e as Error).message;
      }
      if (attempt >= this.maxAttempts) throw new HttpError(status, url, body || 'giving up after retries');
      const backoff = Math.min(300_000, 1000 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
      const wait = Math.max(retryAfterMs ?? 0, backoff);
      log.warn('request failed, retrying', { status, attempt, waitMs: Math.round(wait), url: shortUrl(url), error: body.slice(0, 120) });
      await sleep(wait);
    }
  }
}

function parseRetryAfter(h: string | string[] | undefined): number | undefined {
  const v = Array.isArray(h) ? h[0] : h;
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return secs * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function shortUrl(u: string): string {
  return u.replace(/^https?:\/\/[^/]+/, '').slice(0, 140);
}
