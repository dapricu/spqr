/**
 * Exporter: SQLite → public/data/*.json, the only thing the static site reads.
 * Every file carries generated_at and data_round, and `partial` while the core
 * history (Falcon signatures since v5.0.0) is still being backfilled.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AVM12_ACTIVATION_DAY, FALCON_ACTIVATION_DAY, FALCON_ACTIVATION_ROUND, type Config } from '../config.js';
import { getMeta, type DB, type Stream } from '../db.js';
import { log, utcDay } from '../log.js';
import { ogPng } from './og.js';
import { backfillProgress, type StreamProgress } from '../progress.js';
import { assetsExport } from './assets-export.js';
import { loadAssetsConfig } from '../jobs/assets.js';
import { loadCollectionsConfig } from '../jobs/collections.js';
import { collectionsExport } from './collections-export.js';

export const DATA_FILES = ['summary.json', 'timeseries.json', 'weekly_txns.json', 'assets.json', 'collections.json', 'wallets.json', 'roadmap.json'] as const;
export const CSV_FILES = ['accounts_daily.csv', 'weekly_txns.csv', 'spqr_index.csv', 'assets.csv', 'collections.csv'] as const;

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

/** RFC 4180 CSV: quote fields that need it, null as empty. */
export function toCsv(head: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

function writeCsv(dir: string, name: string, head: string[], rows: unknown[][]): void {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, toCsv(head, rows));
  renameSync(tmp, join(dir, name));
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
  // New accounts per week (Monday-based), for the "new per week" view.
  const weekMap = new Map<string, { week_start: string; native: number; rekeyed: number; logicsig: number }>();
  for (const d of days) {
    const w = weekStart(d.day);
    const e = weekMap.get(w) ?? { week_start: w, native: 0, rekeyed: 0, logicsig: 0 };
    e.native += d.new_native;
    e.rekeyed += d.new_rekeyed;
    e.logicsig += d.new_logicsig;
    weekMap.set(w, e);
  }
  return {
    days,
    new_accounts_weekly: [...weekMap.values()],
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

/** How concentrated the protected ALGO is: a few large accounts can dominate the index. */
export function algoConcentration(db: DB): { accounts_with_balance: number; top_account_share_pct: number | null; top10_share_pct: number | null } {
  const rows = db
    .prepare("SELECT microalgos AS m FROM accounts WHERE kind IN ('native','rekeyed','rekeyed_pending','logicsig') AND microalgos > 0 ORDER BY microalgos DESC")
    .all() as { m: number }[];
  const total = rows.reduce((s, r) => s + r.m, 0);
  if (total === 0) return { accounts_with_balance: 0, top_account_share_pct: null, top10_share_pct: null };
  const round1 = (x: number) => Math.round(x * 10) / 10;
  return {
    accounts_with_balance: rows.length,
    top_account_share_pct: round1((100 * rows[0]!.m) / total),
    top10_share_pct: round1((100 * rows.slice(0, 10).reduce((s, r) => s + r.m, 0)) / total),
  };
}

/** The SPQR index (share of supply behind Falcon keys) per day, from the daily snapshots. */
export function buildIndexHistory(db: DB): { day: string; share_pct: number; protected_microalgos: number }[] {
  const rows = db
    .prepare('SELECT day, protected_microalgos AS p, supply_microalgos AS s FROM daily_snapshot WHERE supply_microalgos > 0 AND protected_microalgos IS NOT NULL ORDER BY day')
    .all() as { day: string; p: number; s: number }[];
  return rows.map((r) => ({ day: r.day, share_pct: (100 * r.p) / r.s, protected_microalgos: r.p }));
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
    `INSERT INTO daily_snapshot(day, protected_microalgos, native, rekeyed, rekeyed_pending, reverted, logicsig, supply_microalgos, data_round)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET protected_microalgos = excluded.protected_microalgos,
     native = excluded.native, rekeyed = excluded.rekeyed, rekeyed_pending = excluded.rekeyed_pending,
     reverted = excluded.reverted, logicsig = excluded.logicsig, supply_microalgos = excluded.supply_microalgos,
     data_round = excluded.data_round`,
  ).run(today, algo.sum, kinds.native, kinds.rekeyed, kinds.rekeyed_pending, kinds.reverted, kinds.logicsig, supply || null, dataRound);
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
      concentration: algoConcentration(db),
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

export async function exportAll(db: DB, cfg: Config, streams: Stream[], now = Date.now()): Promise<{ dataRound: number; dir: string }> {
  mkdirSync(cfg.outDir, { recursive: true });
  const progress = backfillProgress(db, streams, cfg);
  const core = progress.streams.find((s) => s.stream === 'pqsig');
  const lsig = progress.streams.find((s) => s.stream === 'lsig');
  const dataRound = Math.min(...streams.map((s) => Number(getMeta(db, `follower_cursor_${s}`) ?? 0)));
  const env: Envelope = { generated_at: new Date(now).toISOString(), data_round: dataRound, partial: !core?.complete };
  const today = utcDay(now);

  const assets = assetsExport(db, loadAssetsConfig(cfg.configDir).assets.map((a) => a.id));
  const collections = collectionsExport(db, loadCollectionsConfig(cfg.configDir));
  const summary = buildSummary(db, core, lsig, dataRound, now);
  const timeseries = buildTimeseries(db, today);
  const weeks = buildWeekly(db, today);
  const indexHistory = buildIndexHistory(db);
  writeJson(cfg.outDir, 'summary.json', { ...env, ...summary, assets: assets.totals, collections: collections.totals });
  writeJson(cfg.outDir, 'timeseries.json', { ...env, ...timeseries, index_history: indexHistory });
  writeJson(cfg.outDir, 'weekly_txns.json', { ...env, weeks });
  writeJson(cfg.outDir, 'assets.json', { ...env, ...assets });
  writeJson(cfg.outDir, 'collections.json', { ...env, ...collections });

  // The same data as CSV, for people who want to analyse it themselves.
  writeCsv(cfg.outDir, 'accounts_daily.csv', ['day', 'native', 'rekeyed', 'logicsig', 'new_native', 'new_rekeyed', 'new_logicsig', 'txns_native', 'txns_rekeyed', 'txns_logicsig'],
    timeseries.days.map((d) => [d.day, d.native, d.rekeyed, d.logicsig, d.new_native, d.new_rekeyed, d.new_logicsig, d.pq_txns.native, d.pq_txns.rekeyed, d.pq_txns.logicsig]));
  writeCsv(cfg.outDir, 'weekly_txns.csv', ['week_start', 'native', 'rekeyed', 'logicsig', 'total', 'senders', 'top10_share_pct', 'complete'],
    weeks.map((w) => [w.week_start, w.native, w.rekeyed, w.logicsig, w.total, w.senders, w.top10_share_pct, w.complete]));
  writeCsv(cfg.outDir, 'spqr_index.csv', ['day', 'share_of_supply_pct', 'protected_microalgos'],
    indexHistory.map((h) => [h.day, h.share_pct, h.protected_microalgos]));
  writeCsv(cfg.outDir, 'assets.csv', ['asset_id', 'label', 'unit', 'category', 'holders', 'holders_capped', 'status', 'status_since', 'manager', 'manager_address', 'reserve', 'reserve_address', 'freeze', 'freeze_address', 'clawback', 'clawback_address'],
    assets.assets.map((a) => [a.id, a.label, a.unit, a.category, a.holders, a.holders_capped, a.status, a.status_since,
      a.roles.manager.status, a.roles.manager.address, a.roles.reserve.status, a.roles.reserve.address,
      a.roles.freeze.status, a.roles.freeze.address, a.roles.clawback.status, a.roles.clawback.address]));
  writeCsv(cfg.outDir, 'collections.csv', ['statto_id', 'name', 'creator', 'standard', 'size', 'volume_algo', 'status', 'status_since', 'creator_wallets', 'creator_wallets_falcon', 'manager', 'reserve', 'freeze', 'clawback', 'sample_nfts'],
    collections.collections.map((c) => [c.statto_id, c.name, c.creator, c.standard, c.size, c.volume_algo, c.status, c.status_since,
      c.wallets.map((w) => `${w.address}:${w.status}`).join(' '), c.wallets_falcon, c.roles.manager, c.roles.reserve, c.roles.freeze, c.roles.clawback,
      c.samples.map((x) => x.asset_id).join(' ')]));
  // Social preview card with today's figures (a failure here must not stop the export).
  try {
    const png = await ogPng({
      sharePct: summary.algo.share_of_supply_pct,
      protectedAlgo: summary.algo.protected_microalgos / 1e6,
      falconAccounts: summary.accounts.falcon_total,
      pqTxns: summary.pq_txns.total,
      assetsReady: assets.totals.ready,
      assetsTracked: assets.totals.tracked,
      logo: existsSync(join(cfg.configDir, 'brand-logo.png')) ? `data:image/png;base64,${readFileSync(join(cfg.configDir, 'brand-logo.png')).toString('base64')}` : undefined,
      collectionsReady: collections.totals.ready,
      collectionsTracked: collections.totals.tracked,
      dataRound,
      day: new Date(now).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }),
      partial: env.partial,
    });
    const tmp = join(cfg.outDir, '.og.png.tmp');
    writeFileSync(tmp, png);
    renameSync(tmp, join(cfg.outDir, 'og.png'));
  } catch (e) {
    log.warn('social card not rendered', { error: (e as Error).message });
  }
  for (const name of ['wallets.json', 'roadmap.json']) {
    const src = join(cfg.configDir, name);
    if (existsSync(src)) copyFileSync(src, join(cfg.outDir, name));
  }
  return { dataRound, dir: cfg.outDir };
}
