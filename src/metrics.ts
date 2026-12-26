/**
 * One place for what SPQR measures: each figure's name, unit and definition, the time windows, and each figure's
 * history day by day (history.json). The site shows these names and definitions as they are, so a word means the
 * same thing in every section.
 */
import { SNAPSHOTS_FROM, TOTAL_ALGO } from './config.js';
import type { DB } from './db.js';
import { utcDay } from './log.js';

const DAY_MS = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDay = (d: string) => `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;

/**
 * "The last N days" everywhere: the N whole UTC days before today. Today is left out because it is not over: a
 * figure for it would change by the hour and could not be compared with a full day.
 */
export function lastDays(now: number, n: number): { from: string; to: string } {
  return { from: utcDay(now - n * DAY_MS), to: utcDay(now - DAY_MS) };
}

export type Unit = 'count' | 'algo' | 'pct' | 'usd';

export interface MetricDef {
  label: string;
  unit: Unit;
  /** One sentence, shown on the site. */
  def: string;
}

export const METRICS = {
  accounts: { label: 'Post-quantum accounts', unit: 'count', def: 'Accounts signed for by a post-quantum key, Falcon or (from the January 2027 release) ML-DSA: created with one, rekeyed to one, or a Falcon LogicSig. An account that rekeys back to an ordinary key stops counting.' },
  native: { label: 'Native accounts', unit: 'count', def: 'Post-quantum accounts created with their key: the address is the key.' },
  rekeyed: { label: 'Rekeyed accounts', unit: 'count', def: 'Existing accounts rekeyed to a post-quantum key.' },
  new: { label: 'New post-quantum accounts', unit: 'count', def: 'Post-quantum accounts first seen that UTC day.' },
  algo: { label: 'ALGO on post-quantum keys', unit: 'algo', def: 'The ALGO held by post-quantum accounts.' },
  index: { label: 'SPQR index', unit: 'pct', def: 'ALGO on post-quantum keys as a share of all 10 billion ALGO.' },
  txns: { label: 'Post-quantum transactions', unit: 'count', def: 'Transactions signed with a post-quantum key, per UTC day.' },
  network: { label: 'Share of the network', unit: 'pct', def: 'Post-quantum transactions as a share of every transaction on Algorand, per UTC day. Inner transactions count in the total.' },
  signers: { label: 'Accounts that signed', unit: 'count', def: 'Post-quantum accounts that signed at least one transaction that UTC day.' },
  active: { label: 'Accounts in use', unit: 'count', def: 'Post-quantum accounts that signed at least one transaction in the 30 days before.' },
  consensus: { label: 'Stake on post-quantum keys', unit: 'pct', def: 'Share of the ALGO online in consensus that post-quantum accounts hold.' },
  dormant: { label: 'Dormant ALGO', unit: 'pct', def: 'Share of all ALGO in accounts of 1M ALGO or more, on an ordinary key, that have not signed anything for a year or more, or ever. Only their owners can move them to a post-quantum key.' },
  large: { label: 'Large holders on post-quantum keys', unit: 'pct', def: 'Share of the ALGO in accounts of 1M ALGO or more that post-quantum accounts hold.' },
  tokens: { label: 'Tokens quantum-ready', unit: 'count', def: 'Tracked tokens with no admin role on an ordinary key.' },
  collections: { label: 'Collections quantum-ready', unit: 'count', def: 'Tracked NFT collections with no creator wallet or role on an ordinary key.' },
  value: { label: 'Value of quantum-ready tokens', unit: 'usd', def: 'Market cap of the quantum-ready tokens, counted only where the price is credible.' },
} as const satisfies Record<string, MetricDef>;

export type MetricKey = keyof typeof METRICS;

/** Figures that have no history elsewhere: one value a day, written at export. */
export function recordMetrics(db: DB, day: string, values: Partial<Record<MetricKey, number | null>>): void {
  const put = db.prepare('INSERT OR REPLACE INTO metrics_daily(day, metric, value) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const [k, v] of Object.entries(values)) if (v !== null && v !== undefined && Number.isFinite(v)) put.run(day, k, v);
  })();
}

type Point = [day: string, value: number];

function stored(db: DB, metric: string): Point[] {
  return (db.prepare('SELECT day, value FROM metrics_daily WHERE metric = ? ORDER BY day').all(metric) as { day: string; value: number }[]).map((r) => [r.day, r.value]);
}

/**
 * Rebuilt days (src/jobs/rebuild.ts) first, then the days SPQR recorded after them. Where both exist the rebuilt day
 * wins: it is the balance at the end of that UTC day, while a recorded one mixes readings taken through the day.
 */
function withRebuilt(db: DB, metric: string, recorded: Point[]): { points: Point[]; until: string | null } {
  const early = stored(db, `${metric}:rebuilt`);
  const last = early[early.length - 1]?.[0];
  const later = recorded.filter(([d]) => !last || d > last);
  return { points: [...early, ...later], until: early.length ? later[0]?.[0] ?? null : null };
}

/** How many items had a status on each day, from a log of status changes (asset_history, collection_history). */
export function statusCounts(changes: { id: number; day: string; status: string }[], status: string, today: string): Point[] {
  if (!changes.length) return [];
  const byDay = new Map<string, { id: number; status: string }[]>();
  for (const c of changes) byDay.set(c.day, [...(byDay.get(c.day) ?? []), c]);
  const first = [...byDay.keys()].sort()[0]!;
  const current = new Map<number, string>();
  const out: Point[] = [];
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${today}T00:00:00Z`); t += DAY_MS) {
    const day = utcDay(t);
    for (const c of byDay.get(day) ?? []) current.set(c.id, c.status);
    out.push([day, [...current.values()].filter((s) => s === status).length]);
  }
  return out;
}

/** Falcon accounts that signed in the `window` days up to each day (reverted accounts left out, as in the summary). */
export function activeByDay(rows: { day: string; sender: string }[], from: string, to: string, window = 30): Point[] {
  const byDay = new Map<string, string[]>();
  for (const r of rows) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r.sender]);
  const inWindow = new Map<string, number>();
  const add = (day: string, d: number) => {
    for (const s of byDay.get(day) ?? []) {
      const n = (inWindow.get(s) ?? 0) + d;
      if (n) inWindow.set(s, n);
      else inWindow.delete(s);
    }
  };
  const start = Date.parse(`${from}T00:00:00Z`);
  for (let t = start - (window - 1) * DAY_MS; t < start; t += DAY_MS) add(utcDay(t), 1);
  const out: Point[] = [];
  for (let t = start; t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    add(utcDay(t), 1);
    out.push([utcDay(t), inWindow.size]);
    add(utcDay(t - (window - 1) * DAY_MS), -1);
  }
  return out;
}

export interface Series {
  label: string;
  unit: Unit;
  def: string;
  /** The first day; then one value a day, null where there is none. */
  from: string | null;
  values: (number | null)[];
}

/** Daily points as a first day and a list of values (a third of the size of day-value pairs). */
export function dense(points: Point[], digits: number): Pick<Series, 'from' | 'values'> {
  if (!points.length) return { from: null, values: [] };
  const from = points[0]![0];
  const at = new Map(points);
  const values: (number | null)[] = [];
  const f = 10 ** digits;
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${points[points.length - 1]![0]}T00:00:00Z`); t += DAY_MS) {
    const v = at.get(utcDay(t));
    values.push(v === undefined ? null : Math.round(v * f) / f);
  }
  return { from, values };
}

/** Back to day-value pairs (CSV, tests). */
export const points = (s: Pick<Series, 'from' | 'values'>): Point[] =>
  s.from ? s.values.flatMap((v, i) => (v === null ? [] : [[utcDay(Date.parse(`${s.from}T00:00:00Z`) + i * DAY_MS), v] as Point])) : [];

/** Every figure day by day, from whatever history SPQR keeps for it. */
export function buildHistory(db: DB, now: number, firstDay: string): Record<MetricKey, Series> {
  const today = utcDay(now);
  const yesterday = utcDay(now - DAY_MS);
  const DIGITS: Record<Unit, number> = { count: 0, algo: 0, usd: 0, pct: 4 };
  const series = (k: MetricKey, p: Point[], rebuiltUntil: string | null = null): Series => ({
    ...METRICS[k],
    def: rebuiltUntil
      ? `${METRICS[k].def} Days before ${longDay(rebuiltUntil)} are rebuilt from the chain${k === 'algo' || k === 'index' || k === 'consensus' ? '; bots with more than 1,000 transactions count at their balance today (under 1,000 ALGO in all)' : ''}.`
      : METRICS[k].def,
    ...dense(p, DIGITS[METRICS[k].unit]),
  });

  // Falcon accounts by the day of their first signature (reverted ones left out), as the Chronicle chart counts them.
  const firsts = db
    .prepare("SELECT first_day AS day, kind, COUNT(*) AS n FROM accounts WHERE first_day IS NOT NULL AND kind != 'reverted' GROUP BY first_day, kind")
    .all() as { day: string; kind: string; n: number }[];
  const on = (day: string, kinds: string[]) => firsts.filter((r) => r.day === day && kinds.includes(r.kind)).reduce((n, r) => n + r.n, 0);
  const accounts: Point[] = [];
  const native: Point[] = [];
  const rekeyed: Point[] = [];
  const fresh: Point[] = [];
  const cum = { all: 0, native: 0, rekeyed: 0 };
  for (let t = Date.parse(`${firstDay}T00:00:00Z`); t <= Date.parse(`${today}T00:00:00Z`); t += DAY_MS) {
    const d = utcDay(t);
    const n = { all: on(d, ['native', 'rekeyed', 'rekeyed_pending', 'logicsig']), native: on(d, ['native']), rekeyed: on(d, ['rekeyed', 'rekeyed_pending']) };
    cum.all += n.all;
    cum.native += n.native;
    cum.rekeyed += n.rekeyed;
    accounts.push([d, cum.all]);
    native.push([d, cum.native]);
    rekeyed.push([d, cum.rekeyed]);
    if (d <= yesterday) fresh.push([d, n.all]);
  }

  const snaps = db.prepare('SELECT day, protected_microalgos AS p FROM daily_snapshot WHERE day >= ? AND protected_microalgos IS NOT NULL ORDER BY day').all(SNAPSHOTS_FROM) as { day: string; p: number }[];
  const txns = (db.prepare("SELECT day, SUM(txns) AS n FROM txn_counts WHERE day != 'unknown' AND day <= ? GROUP BY day ORDER BY day").all(yesterday) as { day: string; n: number }[]).map((r) => [r.day, r.n] as Point);
  const network = (
    db.prepare(
      `SELECT d.day AS day, 100.0 * COALESCE((SELECT SUM(txns) FROM txn_counts t WHERE t.day = d.day), 0) / (d.counter - p.counter) AS v
       FROM network_days d JOIN network_days p ON p.day = date(d.day, '-1 day') WHERE d.counter > p.counter ORDER BY d.day`,
    ).all() as { day: string; v: number }[]
  ).map((r) => [r.day, r.v] as Point);
  const signers = db
    .prepare("SELECT DISTINCT t.day AS day, t.sender AS sender FROM txn_counts t JOIN accounts a ON a.address = t.sender WHERE a.kind != 'reverted' AND t.day != 'unknown'")
    .all() as { day: string; sender: string }[];
  const consensus = (db.prepare('SELECT day, microalgos AS m, falcon_microalgos AS f FROM consensus_snapshot ORDER BY day').all() as { day: string; m: number; f: number }[])
    .filter((r) => r.m > 0)
    .map((r) => [r.day, (100 * r.f) / r.m] as Point);
  const tracked = (table: string, key: string, from: string) =>
    (db.prepare(`SELECT h.${key} AS id, h.day AS day, h.status AS status FROM ${table} h WHERE h.${key} IN (SELECT ${key} FROM ${from}) ORDER BY h.day, h.rowid`).all() as { id: number; day: string; status: string }[]);

  const algo = withRebuilt(db, 'algo', snaps.map((r) => [r.day, r.p / 1e6]));
  const cons = withRebuilt(db, 'consensus', consensus);
  const toks = withRebuilt(db, 'tokens', statusCounts(tracked('asset_history', 'asset_id', 'assets'), 'ready', today));
  const colls = withRebuilt(db, 'collections', statusCounts(tracked('collection_history', 'statto_id', 'collections'), 'ready', today));
  return {
    accounts: series('accounts', accounts),
    native: series('native', native),
    rekeyed: series('rekeyed', rekeyed),
    new: series('new', fresh),
    algo: series('algo', algo.points, algo.until),
    index: series('index', algo.points.map(([d, v]) => [d, (100 * v * 1e6) / TOTAL_ALGO]), algo.until),
    txns: series('txns', txns),
    network: series('network', network),
    signers: series('signers', (() => {
      const perDay = new Map<string, number>();
      for (const r of signers) if (r.day <= yesterday) perDay.set(r.day, (perDay.get(r.day) ?? 0) + 1);
      return [...perDay].sort(([a], [b]) => (a < b ? -1 : 1)) as Point[];
    })()),
    active: series('active', activeByDay(signers, firstDay, yesterday)),
    consensus: series('consensus', cons.points, cons.until),
    dormant: series('dormant', stored(db, 'dormant')),
    large: series('large', stored(db, 'large')),
    tokens: series('tokens', toks.points, toks.until),
    collections: series('collections', colls.points, colls.until),
    value: series('value', stored(db, 'value')),
  };
}
