/**
 * Exporter: SQLite → public/data/*.json, the only thing the static site reads.
 * Every file carries generated_at and data_round, and `partial` while the
 * history backfill is incomplete.
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FALCON_ACTIVATION_DAY, FALCON_ACTIVATION_ROUND, type Config } from '../config.js';
import { getMeta, type DB, type Stream } from '../db.js';
import { utcDay } from '../log.js';
import { backfillProgress, type Progress } from '../progress.js';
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

function kindCounts(db: DB): Record<string, number> {
  const out: Record<string, number> = { native: 0, rekeyed: 0, rekeyed_pending: 0, reverted: 0 };
  for (const r of db.prepare('SELECT kind, COUNT(*) AS n FROM accounts GROUP BY kind').all() as { kind: string; n: number }[]) out[r.kind] = r.n;
  return out;
}

export function buildTimeseries(db: DB, today: string) {
  // Cumulative accounts by first day seen, by CURRENT kind (reverted accounts drop out).
  const rows = db
    .prepare("SELECT first_day AS day, kind, COUNT(*) AS n FROM accounts WHERE first_day IS NOT NULL AND kind != 'reverted' GROUP BY first_day, kind")
    .all() as { day: string; kind: string; n: number }[];
  const txRows = db.prepare('SELECT day, kind, COUNT(*) AS n FROM pq_txns GROUP BY day, kind').all() as { day: string; kind: string; n: number }[];
  const newByDay = new Map<string, { native: number; rekeyed: number }>();
  for (const r of rows) {
    const e = newByDay.get(r.day) ?? { native: 0, rekeyed: 0 };
    if (r.kind === 'native') e.native += r.n;
    else e.rekeyed += r.n;
    newByDay.set(r.day, e);
  }
  const txByDay = new Map<string, { native: number; rekeyed: number; delegated: number }>();
  for (const r of txRows) {
    const e = txByDay.get(r.day) ?? { native: 0, rekeyed: 0, delegated: 0 };
    e[r.kind as 'native' | 'rekeyed' | 'delegated'] += r.n;
    txByDay.set(r.day, e);
  }
  let native = 0;
  let rekeyed = 0;
  const days = dayRange(FALCON_ACTIVATION_DAY, today).map((day) => {
    const n = newByDay.get(day);
    native += n?.native ?? 0;
    rekeyed += n?.rekeyed ?? 0;
    const tx = txByDay.get(day) ?? { native: 0, rekeyed: 0, delegated: 0 };
    return { day, native, rekeyed, new_native: n?.native ?? 0, new_rekeyed: n?.rekeyed ?? 0, pq_txns: tx };
  });
  const firstRekeyed = days.find((d) => d.rekeyed > 0)?.day ?? null;
  return { days, first_rekeyed_day: firstRekeyed };
}

export function buildWeekly(db: DB, today: string, weeks = 12) {
  const thisWeek = weekStart(today);
  const starts = Array.from({ length: weeks }, (_, i) => utcDay(Date.parse(thisWeek + 'T00:00:00Z') - (weeks - 1 - i) * 7 * DAY_MS));
  const rows = db
    .prepare('SELECT day, kind, COUNT(*) AS n FROM pq_txns WHERE day >= ? GROUP BY day, kind')
    .all(starts[0]) as { day: string; kind: string; n: number }[];
  const byWeek = new Map(starts.map((w) => [w, { native: 0, rekeyed: 0, delegated: 0 }]));
  for (const r of rows) {
    const w = byWeek.get(weekStart(r.day));
    if (w) w[r.kind as 'native' | 'rekeyed' | 'delegated'] += r.n;
  }
  return starts.map((week_start) => {
    const c = byWeek.get(week_start)!;
    return { week_start, ...c, total: c.native + c.rekeyed + c.delegated, complete: week_start !== thisWeek };
  });
}

function protectedMicroalgos(db: DB): { sum: number; withBalance: number; total: number } {
  const r = db
    .prepare(
      "SELECT COALESCE(SUM(microalgos),0) AS s, COUNT(microalgos) AS b, COUNT(*) AS n FROM accounts WHERE kind IN ('native','rekeyed','rekeyed_pending')",
    )
    .get() as { s: number; b: number; n: number };
  return { sum: r.s, withBalance: r.b, total: r.n };
}

export function buildSummary(db: DB, progress: Progress, dataRound: number, now: number) {
  const today = utcDay(now);
  const kinds = kindCounts(db);
  const algo = protectedMicroalgos(db);
  const supply = Number(getMeta(db, 'supply_total_microalgos') ?? 0);

  db.prepare(
    `INSERT INTO daily_snapshot(day, protected_microalgos, native, rekeyed, rekeyed_pending, reverted, data_round)
     VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET protected_microalgos = excluded.protected_microalgos,
     native = excluded.native, rekeyed = excluded.rekeyed, rekeyed_pending = excluded.rekeyed_pending,
     reverted = excluded.reverted, data_round = excluded.data_round`,
  ).run(today, algo.sum, kinds.native, kinds.rekeyed, kinds.rekeyed_pending, kinds.reverted, dataRound);
  const weekAgo = db.prepare('SELECT * FROM daily_snapshot WHERE day <= ? ORDER BY day DESC LIMIT 1').get(utcDay(now - 7 * DAY_MS)) as
    | { protected_microalgos: number }
    | undefined;

  const weekFrom = utcDay(now - 7 * DAY_MS);
  const newAccountsWeek = (
    db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE first_day > ? AND kind != 'reverted'").get(weekFrom) as { n: number }
  ).n;
  const tx = Object.fromEntries(
    (db.prepare('SELECT kind, COUNT(*) AS n FROM pq_txns GROUP BY kind').all() as { kind: string; n: number }[]).map((r) => [r.kind, r.n]),
  ) as Record<string, number>;
  const txTotal = (tx.native ?? 0) + (tx.rekeyed ?? 0) + (tx.delegated ?? 0);
  const txWeek = (db.prepare('SELECT COUNT(*) AS n FROM pq_txns WHERE day > ?').get(weekFrom) as { n: number }).n;
  const txPrevWeek = (
    db.prepare('SELECT COUNT(*) AS n FROM pq_txns WHERE day > ? AND day <= ?').get(utcDay(now - 14 * DAY_MS), weekFrom) as { n: number }
  ).n;

  const falcon = kinds.native! + kinds.rekeyed! + kinds.rekeyed_pending!;
  return {
    accounts: {
      falcon_total: falcon,
      native: kinds.native,
      rekeyed: kinds.rekeyed,
      rekeyed_pending: kinds.rekeyed_pending,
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
      total: txTotal,
      native: tx.native ?? 0,
      rekeyed: tx.rekeyed ?? 0,
      delegated: tx.delegated ?? 0,
      last_7_days: txWeek,
      previous_7_days: txPrevWeek,
    },
    backfill: {
      percent: Math.round(progress.percent * 10) / 10,
      complete: progress.complete,
      eta_hours: progress.etaHours === null ? null : Math.round(progress.etaHours * 10) / 10,
      oldest_missing_round: progress.streams.map((s) => s.nextGap).filter((x): x is number => x !== null).sort((a, b) => a - b)[0] ?? null,
    },
    activation: { round: FALCON_ACTIVATION_ROUND, day: FALCON_ACTIVATION_DAY },
  };
}

export function exportAll(db: DB, cfg: Config, streams: Stream[], now = Date.now()): { dataRound: number; dir: string } {
  mkdirSync(cfg.outDir, { recursive: true });
  const progress = backfillProgress(db, streams, cfg.startRound, cfg.bytesPerDay * cfg.safetyShare);
  const dataRound = Math.min(...streams.map((s) => Number(getMeta(db, `follower_cursor_${s}`) ?? 0)));
  const env: Envelope = { generated_at: new Date(now).toISOString(), data_round: dataRound, partial: !progress.complete };
  const today = utcDay(now);

  const assets = assetsExport(db, loadAssetsConfig(cfg.configDir).assets.map((a) => a.id));
  const summary = buildSummary(db, progress, dataRound, now);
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
