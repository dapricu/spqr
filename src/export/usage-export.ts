/**
 * Two figures about use rather than size: Falcon's share of every transaction on Algorand (from the daily counters of
 * src/jobs/network.ts), and how many Falcon accounts still sign after their first weeks.
 */
import type { DB } from '../db.js';
import { lastDays } from '../metrics.js';

export interface NetworkDay {
  day: string;
  /** Every transaction on Algorand that day, inner ones included. */
  txns: number;
  /** Those signed with Falcon. */
  pq: number;
}

/** The whole days whose total is known, oldest first. */
export function networkDaily(db: DB, from = '0000', to = '9999'): (NetworkDay & { native: number; rekeyed: number; logicsig: number })[] {
  return db
    .prepare(
      `SELECT d.day AS day, d.counter - p.counter AS txns,
         COALESCE(SUM(t.txns), 0) AS pq,
         COALESCE(SUM(CASE WHEN t.kind = 'native' THEN t.txns END), 0) AS native,
         COALESCE(SUM(CASE WHEN t.kind = 'rekeyed' THEN t.txns END), 0) AS rekeyed,
         COALESCE(SUM(CASE WHEN t.kind IN ('lsig', 'delegated') THEN t.txns END), 0) AS logicsig
       FROM network_days d JOIN network_days p ON p.day = date(d.day, '-1 day') LEFT JOIN txn_counts t ON t.day = d.day
       WHERE d.day >= ? AND d.day <= ? AND d.counter > p.counter GROUP BY d.day ORDER BY d.day`,
    )
    .all(from, to) as (NetworkDay & { native: number; rekeyed: number; logicsig: number })[];
}

export interface NetworkShare {
  /** Whole days counted. */
  days: number;
  txns: number;
  share_pct: number;
  /** The same share by kind of Falcon account; they add up to share_pct. */
  native_pct: number;
  rekeyed_pct: number;
  logicsig_pct: number;
}

/** Falcon's share of every transaction in [from, to], over the whole days known; null when there are none. */
export function networkShare(db: DB, from: string, to: string): NetworkShare | null {
  const days = networkDaily(db, from, to);
  const sum = (k: 'txns' | 'pq' | 'native' | 'rekeyed' | 'logicsig') => days.reduce((n, d) => n + d[k], 0);
  const txns = sum('txns');
  if (!txns) return null;
  const pct = (n: number) => (100 * n) / txns;
  return { days: days.length, txns, share_pct: pct(sum('pq')), native_pct: pct(sum('native')), rekeyed_pct: pct(sum('rekeyed')), logicsig_pct: pct(sum('logicsig')) };
}

/** Per week from `since` on, the accounts whose first Falcon signature ever fell in it. */
export function firstTimeSenders(db: DB, since: string, weekOf: (day: string) => string): Map<string, number> {
  const rows = db
    .prepare("SELECT day, COUNT(*) AS n FROM (SELECT MIN(day) AS day FROM txn_counts WHERE day != 'unknown' GROUP BY sender) WHERE day >= ? GROUP BY day")
    .all(since) as { day: string; n: number }[];
  const out = new Map<string, number>();
  for (const r of rows) out.set(weekOf(r.day), (out.get(weekOf(r.day)) ?? 0) + r.n);
  return out;
}

/**
 * Falcon accounts in use: how many signed in the last `window` whole days, and, of those already on Falcon
 * before that, how many still did. Only the second says whether people stay: an account that arrived last week has
 * signed recently by definition. "moved" is an existing account rekeyed to Falcon, "created" one born with a Falcon key.
 */
export function usageExport(db: DB, now: number, window = 30) {
  const { from, to } = lastDays(now, window);
  const rows = db
    .prepare(
      `SELECT CASE WHEN a.kind = 'native' THEN 'created' WHEN a.kind = 'logicsig' THEN 'logicsig' ELSE 'moved' END AS grp,
         COUNT(*) AS n, SUM(s.sender IS NOT NULL) AS active,
         SUM(a.first_day < @from) AS old_n, SUM(a.first_day < @from AND s.sender IS NOT NULL) AS old_active
       FROM accounts a LEFT JOIN (SELECT DISTINCT sender FROM txn_counts WHERE day >= @from AND day <= @to) s ON s.sender = a.address
       WHERE a.kind IN ('native','rekeyed','rekeyed_pending','logicsig') GROUP BY grp`,
    )
    .all({ from, to }) as { grp: 'created' | 'moved' | 'logicsig'; n: number; active: number; old_n: number | null; old_active: number | null }[];
  const stay = (g?: string) => {
    const r = rows.filter((x) => !g || x.grp === g);
    return { accounts: r.reduce((n, x) => n + (x.old_n ?? 0), 0), still_signing: r.reduce((n, x) => n + (x.old_active ?? 0), 0) };
  };
  return {
    window_days: window,
    accounts: rows.reduce((n, r) => n + r.n, 0),
    active: rows.reduce((n, r) => n + r.active, 0),
    // Accounts already on Falcon before the window.
    earlier: { all: stay(), moved: stay('moved'), created: stay('created') },
  };
}
