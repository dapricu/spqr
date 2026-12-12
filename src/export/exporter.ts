/**
 * Exporter: SQLite → public/data/*.json, the only thing the static site reads.
 * Every file carries generated_at and data_round, and `partial` while the core
 * history (Falcon signatures since v5.0.0) is still being backfilled.
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AVM12_ACTIVATION_DAY, FALCON_ACTIVATION_DAY, FALCON_ACTIVATION_ROUND, type Config } from '../config.js';
import { getMeta, type DB, type Stream } from '../db.js';
import { utcDay } from '../log.js';
import { backfillProgress, type StreamProgress } from '../progress.js';
import { assetsExport } from './assets-export.js';
import { loadAssetsConfig } from '../jobs/assets.js';

export const DATA_FILES = ['summary.json', 'timeseries.json', 'weekly_txns.json', 'assets.json', 'wallets.json', 'roadmap.json'] as const;

interface Envelope {
  generated_at: string;
  data_round: number;
  partial: boolean;
}

function writeJson(dir: string, name: string, data: unknown): void {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(data, null, 1) + '\n');
  renameSync(tmp, join(dir, name)); // atomic: the publisher never copies a half-written file
}

const DAY_MS = 86_400_000;

/** Monday (UTC) of the week containing `day`. */
export function weekStart(day: string): string {
  const t = Date.parse(day + 'T00:00:00Z');
  const dow = (new Date(t).getUTCDay() + 6) % 7; // 0 = Monday
  return utcDay(t - dow * DAY_MS);
}

export function dayRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += DAY_MS) out.push(utcDay(t));
  return out;
}

/** Account kinds shown on the site: rekeyed includes rekeyed-but-not-yet-used. */
type ShownKind = 'native' | 'rekeyed' | 'logicsig';
const shownKind = (k: string): ShownKind | null =>
  k === 'native' ? 'native' : k === 'rekeyed' || k === 'rekeyed_pending' ? 'rekeyed' : k === 'logicsig' ? 'logicsig' : null;

/** Transaction kinds shown on the site: LogicSig = template accounts + delegated LogicSigs. */
interface TxnSplit {
  native: number;
  rekeyed: number;
  logicsig: number;
}
const emptySplit = (): TxnSplit => ({ native: 0, rekeyed: 0, logicsig: 0 });
function addTxns(s: TxnSplit, kind: string, n: number): void {
  if (kind === 'native') s.native += n;
  else if (kind === 'rekeyed') s.rekeyed += n;
  else s.logicsig += n; // lsig, delegated
}

function kindCounts(db: DB): Record<string, number> {
  const out: Record<string, number> = { native: 0, rekeyed: 0, rekeyed_pending: 0, reverted: 0, logicsig: 0 };
  for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM accounts GROUP BY kind').all() as { kind: string; n: number }[]) out[r.kind] = r.n;
  return out;
}

/** First day with any data, never before the AVM v12 activation; v5.0.0 day if nothing earlier. */
function firstDay(db: DB): string {
  const r = db
    .prepare("SELECT MIN(d) AS d FROM (SELECT MIN(first_day) AS d FROM accounts WHERE first_day IS NOT NULL UNION ALL SELECT MIN(day) FROM txn_counts WHERE day != 'unknown')")
    .get() as { d: string | null };
  const d = r.d && r.d < FALCON_ACTIVATION_DAY ? r.d : FALCON_ACTIVATION_DAY;
  return d < AVM12_ACTIVATION_DAY ? AVM12_ACTIVATION_DAY : d;
}

/** Senders active in [from, to], and the share of transactions sent by the top 10. */
export function concentration(db: DB, from: string, to: string): { senders: number; top10_share_pct: number | null; top_sender_share_pct: number | null } {
  const rows = db
    .prepare('SELECT sender, SUM(txns) AS n FROM txn_counts WHERE day >= ? AND day <= ? GROUP BY sender ORDER BY n DESC')
    .all(from, to) as { sender: string; n: number }[];
  const total = rows.reduce((s, r) => s + r.n, 0);
  if (total === 0) return { senders: 0, top10_share_pct: null, top_sender_share_pct: null };
  const top10 = rows.slice(0, 10).reduce((s, r) => s + r.n, 0);
  const round1 = (x: number) => Math.round(x * 10) / 10;
  return { senders: rows.length, top10_share_pct: round1((100 * top10) / total), top_sender_share_pct: round1((100 * rows[0]!.n) / total) };
}

export function buildTimeseries(db: DB, today: string) {
  // Cumulative accounts by first day seen, by CURRENT kind (reverted accounts drop out).
  const rows = db
    .prepare("SELECT first_day AS day, kind, COUNT(*) AS n FROM accounts WHERE first_day IS NOT NULL AND kind != 'reverted' GROUP BY first_day, kind")
    .all() as { day: string; kind: string; n: number }[];
  const txRows = db.prepare('SELECT day, kind, SUM(txns) AS n FROM txn_counts GROUP BY day, kind').all() as { day: string; kind: string; n: number }[];
  const newByDay = new Map<string, Record<ShownKind, number>>();
  for (const r of rows) {
    const k = shownKind(r.kind);
    if (!k) continue;
    const e = newByDay.get(r.day) ?? { native: 0, rekeyed: 0, logicsig: 0 };
    e[k] += r.n;
    newByDay.set(r.day, e);
  }
  const txByDay = new Map<string, TxnSplit>();
  for (const r of txRows) {
    const e = txByDay.get(r.day) ?? emptySplit();
    addTxns(e, r.kind, r.n);
    txByDay.set(r.day, e);
  }
  const cum = { native: 0, rekeyed: 0, logicsig: 0 };
  const days = dayRange(firstDay(db), today).map((day) => {
    const n = newByDay.get(day) ?? { native: 0, rekeyed: 0, logicsig: 0 };
    cum.native += n.native;
    cum.rekeyed += n.rekeyed;
    cum.logicsig += n.logicsig;
    return {
      day,
      ...cum,
      new_native: n.native,
      new_rekeyed: n.rekeyed,
      new_logicsig: n.logicsig,
      pq_txns: txByDay.get(day) ?? emptySplit(),
    };
  });
  return {
    days,
    first_rekeyed_day: days.find((d) => d.rekeyed > 0)?.day ?? null,
    v5_day: FALCON_ACTIVATION_DAY,
  };
}

export function buildWeekly(db: DB, today: string, weeks = 12) {
  const thisWeek = weekStart(today);
  const starts = Array.from({ length: weeks }, (_, i) => utcDay(Date.parse(thisWeek + 'T00:00:00Z') - (weeks - 1 - i) * 7 * DAY_MS));
  const rows = db
    .prepare('SELECT day, kind, SUM(txns) AS n FROM txn_counts WHERE day >= ? GROUP BY day, kind')
    .all(starts[0]) as { day: string; kind: string; n: number }[];
  const byWeek = new Map(starts.map((w) => [w, emptySplit()]));
  for (const r of rows) {
    const w = byWeek.get(weekStart(r.day));
    if (w) addTxns(w, r.kind, r.n);
  }
  return starts.map((week_start) => {
    const c = byWeek.get(week_start)!;
    const end = utcDay(Date.parse(week_start + 'T00:00:00Z') + 6 * DAY_MS);
    return { week_start, ...c, total: c.native + c.rekeyed + c.logicsig, ...concentration(db, week_start, end), complete: week_start !== thisWeek };
  });
}

function protectedMicroalgos(db: DB): { sum: number; withBalance: number; total: number } {
  const r = db
    .prepare(
      "SELECT COALESCE(SUM(microalgos),0) AS s, COUNT(microalgos) AS b, COUNT(*) AS n FROM accounts WHERE kind IN ('native','rekeyed','rekeyed_pending','logicsig')",
    )
    .get() as { s: number; b: number; n: number };
  return { sum: r.s, withBalance: r.b, total: r.n };
}

function progressJson(p: StreamProgress | undefined) {
  if (!p) return null;
  return {
    percent: Math.round(p.percent * 10) / 10,
    complete: p.complete,
    eta_hours: p.etaHours === null ? null : Math.round(p.etaHours * 10) / 10,
    from_round: p.targetStart,
    oldest_missing_round: p.nextGap,
  };
}

export function buildSummary(db: DB, core: StreamProgress | undefined, lsig: StreamProgress | undefined, dataRound: number, now: number) {
  const today = utcDay(now);
  const kinds = kindCounts(db);
  const algo = protectedMicroalgos(db);
  const supply = Number(getMeta(db, 'supply_total_microalgos') ?? 0);

  db.prepare(
    `INSERT INTO daily_snapshot(day, protected_microalgos, native, rekeyed, rekeyed_pending, reverted, logicsig, data_round)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET protected_microalgos = excluded.protected_microalgos,
     native = excluded.native, rekeyed = excluded.rekeyed, rekeyed_pending = excluded.rekeyed_pending,
     reverted = excluded.reverted, logicsig = excluded.logicsig, data_round = excluded.data_round`,
  ).run(today, algo.sum, kinds.native, kinds.rekeyed, kinds.rekeyed_pending, kinds.reverted, kinds.logicsig, dataRound);
  const weekAgo = db.prepare('SELECT * FROM daily_snapshot WHERE day <= ? ORDER BY day DESC LIMIT 1').get(utcDay(now - 7 * DAY_MS)) as
    | { protected_microalgos: number }
    | undefined;

  const weekFrom = utcDay(now - 6 * DAY_MS); // the last 7 days, today included
  const newAccountsWeek = (
    db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE first_day >= ? AND kind != 'reverted'").get(weekFrom) as { n: number }
  ).n;
  const tx = emptySplit();
  for (const r of db.prepare('SELECT kind, SUM(txns) AS n FROM txn_counts GROUP BY kind').all() as { kind: string; n: number }[]) addTxns(tx, r.kind, r.n);
  const sum = (from: string, to: string) =>
    (db.prepare('SELECT COALESCE(SUM(txns),0) AS n FROM txn_counts WHERE day >= ? AND day <= ?').get(from, to) as { n: number }).n;
  const firstTxnDay = (db.prepare("SELECT MIN(day) AS d FROM txn_counts WHERE day != 'unknown'").get() as { d: string | null }).d;

  return {
    accounts: {
      falcon_total: kinds.native! + kinds.rekeyed! + kinds.rekeyed_pending! + kinds.logicsig!,
      native: kinds.native,
      rekeyed: kinds.rekeyed,
      rekeyed_pending: kinds.rekeyed_pending,
      logicsig: kinds.logicsig,
      reverted: kinds.reverted,
      new_this_week: newAccountsWeek,
    },
    algo: {
      protected_microalgos: algo.sum,
      total_supply_microalgos: supply,
      share_of_supply_pct: supply > 0 ? (100 * algo.sum) / supply : null,
      week_delta_microalgos: weekAgo ? algo.sum - weekAgo.protected_microalgos : null,
      balances_known: algo.withBalance,
      balances_total: algo.total,
      supply_round: Number(getMeta(db, 'supply_round') ?? 0),
    },
    pq_txns: {
      total: tx.native + tx.rekeyed + tx.logicsig,
      ...tx,
      since_day: firstTxnDay,
      last_7_days: sum(weekFrom, today),
      previous_7_days: sum(utcDay(now - 13 * DAY_MS), utcDay(now - 7 * DAY_MS)),
      last_7_days_concentration: concentration(db, weekFrom, today),
    },
    backfill: progressJson(core),
    logicsig_backfill: progressJson(lsig),
    activation: { round: FALCON_ACTIVATION_ROUND, day: FALCON_ACTIVATION_DAY },
  };
}

export function exportAll(db: DB, cfg: Config, streams: Stream[], now = Date.now()): { dataRound: number; dir: string } {
  mkdirSync(cfg.outDir, { recursive: true });
  const progress = backfillProgress(db, streams, cfg);
  const core = progress.streams.find((s) => s.stream === 'pqsig');
  const lsig = progress.streams.find((s) => s.stream === 'lsig');
  const dataRound = Math.min(...streams.map((s) => Number(getMeta(db, `follower_cursor_${s}`) ?? 0)));
  const env: Envelope = { generated_at: new Date(now).toISOString(), data_round: dataRound, partial: !core?.complete };
  const today = utcDay(now);

  const assets = assetsExport(db, loadAssetsConfig(cfg.configDir).assets.map((a) => a.id));
  const summary = buildSummary(db, core, lsig, dataRound, now);
  writeJson(cfg.outDir, 'summary.json', { ...env, ...summary, assets: assets.totals });
  writeJson(cfg.outDir, 'timeseries.json', { ...env, ...buildTimeseries(db, today) });
  writeJson(cfg.outDir, 'weekly_txns.json', { ...env, weeks: buildWeekly(db, today) });
  writeJson(cfg.outDir, 'assets.json', { ...env, ...assets });
  for (const name of ['wallets.json', 'roadmap.json']) {
    const src = join(cfg.configDir, name);
    if (existsSync(src)) copyFileSync(src, join(cfg.outDir, name));
  }
  return { dataRound, dir: cfg.outDir };
}
