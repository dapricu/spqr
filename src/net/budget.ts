/**
 * Shared request rate limiter and daily request/byte budget (Nodely free tier:
 * 5 req/s, 128k requests and 2 GB of responses per UTC day, reset 00:00 UTC).
 *
 * Bytes are counted as DECOMPRESSED body bytes by default: the larger, safer
 * number (we do not know whether Nodely meters compressed or uncompressed
 * responses). AQR_COUNT_WIRE_BYTES=1 counts the gzip bytes on the wire instead.
 * Both are always recorded (budget.bytes = counted, budget.wire_bytes = wire).
 *
 * Policy (spec: pause the backfiller first, thin the follower only as a last resort):
 *   - Every job stops once a day's usage reaches safetyShare (90%) of a limit.
 *   - "live" work (follower, refresher) gets a reserve for the rest of the day,
 *     projected from its own usage rate; the backfiller only spends what is left.
 *   - If live work alone is projected to exceed the cap, the follower polls less
 *     often. It never skips rounds: it scans the same rounds later.
 */
import type { DB } from '../db.js';
import { log, fmtBytes, msUntilUtcMidnight, sleep, utcDay } from '../log.js';

export type Category = 'live' | 'backfill';

export interface Usage {
  day: string;
  requests: number;
  bytes: number;
  wire_bytes: number;
  live_requests: number;
  live_bytes: number;
  backfill_requests: number;
  backfill_bytes: number;
  errors: number;
  throttled: number;
}

export interface BudgetLimits {
  requestsPerDay: number;
  bytesPerDay: number;
  safetyShare: number;
  /** Count gzip bytes on the wire instead of decompressed bytes. */
  countWireBytes?: boolean;
}

const DAY_MS = 86_400_000;

/** Thrown instead of waiting for the next UTC day when the budget is spent and `failFast` is set. */
export class BudgetSpentError extends Error {
  constructor(readonly category: Category) {
    super(`daily budget spent (${category})`);
    this.name = 'BudgetSpentError';
  }
}

export class Budget {
  private usage: Usage;
  /** One-off runs (a hand-off fetch) set this: a spent budget throws BudgetSpentError instead of waiting for 00:00 UTC. */
  failFast = false;

  constructor(
    private readonly db: DB,
    readonly limits: BudgetLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.usage = this.load(utcDay(this.now()));
  }

  private load(day: string): Usage {
    this.db.prepare('INSERT OR IGNORE INTO budget(day) VALUES (?)').run(day);
    return this.db.prepare('SELECT * FROM budget WHERE day = ?').get(day) as Usage;
  }

  /** Current day's usage; rolls over at 00:00 UTC (and logs the day that ended). */
  current(): Usage {
    const day = utcDay(this.now());
    if (day !== this.usage.day) {
      const ended = this.usage;
      this.usage = this.load(day);
      this.onRollover?.(ended);
    }
    return this.usage;
  }

  onRollover?: (ended: Usage) => void;

  get capRequests(): number {
    return Math.floor(this.limits.requestsPerDay * this.limits.safetyShare);
  }
  get capBytes(): number {
    return Math.floor(this.limits.bytesPerDay * this.limits.safetyShare);
  }

  record(cat: Category, bodyBytes: number, wireBytes: number, opts: { error?: boolean; throttled?: boolean } = {}): void {
    const u = this.current();
    const counted = this.limits.countWireBytes ? wireBytes : bodyBytes;
    u.requests++;
    u.bytes += counted;
    u.wire_bytes += wireBytes;
    if (cat === 'live') {
      u.live_requests++;
      u.live_bytes += counted;
    } else {
      u.backfill_requests++;
      u.backfill_bytes += counted;
    }
    if (opts.error) u.errors++;
    if (opts.throttled) u.throttled++;
    this.db
      .prepare(
        `UPDATE budget SET requests=@requests, bytes=@bytes, wire_bytes=@wire_bytes, live_requests=@live_requests,
         live_bytes=@live_bytes, backfill_requests=@backfill_requests, backfill_bytes=@backfill_bytes,
         errors=@errors, throttled=@throttled WHERE day=@day`,
      )
      .run(u);
  }

  /**
   * Live usage expected for the rest of today: the faster of today's live rate
   * and yesterday's, plus a floor of 5% of each cap.
   */
  liveReserve(): { requests: number; bytes: number } {
    const u = this.current();
    const t = this.now();
    const elapsed = Math.max(DAY_MS - msUntilUtcMidnight(t), 15 * 60_000);
    const left = msUntilUtcMidnight(t);
    const y = this.db.prepare('SELECT live_requests, live_bytes FROM budget WHERE day = ?').get(utcDay(t - DAY_MS)) as
      | { live_requests: number; live_bytes: number }
      | undefined;
    const reqRate = Math.max(u.live_requests / elapsed, (y?.live_requests ?? 0) / DAY_MS);
    const byteRate = Math.max(u.live_bytes / elapsed, (y?.live_bytes ?? 0) / DAY_MS);
    return {
      requests: reqRate * left + this.capRequests * 0.05,
      bytes: byteRate * left + this.capBytes * 0.05,
    };
  }

  /** May a request of this category be made now? */
  allows(cat: Category): boolean {
    const u = this.current();
    if (u.requests >= this.capRequests || u.bytes >= this.capBytes) return false;
    if (cat === 'live') return true;
    const r = this.liveReserve();
    return u.requests + r.requests < this.capRequests && u.bytes + r.bytes < this.capBytes;
  }

  /** Is live work alone projected to exceed the cap today? Then the follower slows down. */
  liveOverProjected(): boolean {
    const u = this.current();
    const r = this.liveReserve();
    return u.requests + r.requests >= this.capRequests || u.bytes + r.bytes >= this.capBytes;
  }

  /** Wait until a request of this category is allowed (at worst, until 00:00 UTC). */
  async waitFor(cat: Category): Promise<void> {
    let warned = false;
    while (!this.allows(cat)) {
      if (this.failFast) throw new BudgetSpentError(cat);
      if (!warned) {
        const u = this.current();
        log.warn(`budget: ${cat} paused`, { requests: u.requests, bytes: fmtBytes(u.bytes), capRequests: this.capRequests, capBytes: fmtBytes(this.capBytes) });
        warned = true;
      }
      await sleep(Math.min(msUntilUtcMidnight(this.now()) + 1000, cat === 'live' ? 60_000 : 300_000));
    }
  }
}

/** Global spacing of requests: at most `rps` per second across every job. */
export class RateLimiter {
  private nextAt = 0;
  constructor(private readonly rps: number) {}

  async acquire(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextAt);
    this.nextAt = slot + 1000 / this.rps;
    if (slot > now) await sleep(slot - now);
  }
}
