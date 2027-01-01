/**
 * Exporter: SQLite → public/data/*.json, the only thing the static site reads.
 * Every file carries generated_at and data_round, and `partial` while the core
 * history (Falcon signatures since v5.0.0) is still being backfilled.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AVM12_ACTIVATION_DAY, FALCON_ACTIVATION_DAY, FALCON_ACTIVATION_ROUND, SNAPSHOTS_FROM, TOTAL_ALGO, type Config } from '../config.js';
import { getMeta, type DB, type Stream } from '../db.js';
import { log, utcDay } from '../log.js';
import { ogPng } from './og.js';
import { backfillProgress, type StreamProgress } from '../progress.js';
import { assetsExport } from './assets-export.js';
import { loadAssetsConfig } from '../jobs/assets.js';
import { loadCollectionsConfig } from '../jobs/collections.js';
import { collectionsExport, collectionsList } from './collections-export.js';
import { badgeLogo, writeBadges } from './badges.js';
import { holdersExport } from './holders-export.js';
import { firstTimeSenders, networkDaily, networkShare, usageExport } from './usage-export.js';
import { buildHistory, lastDays, METRICS, points, recordMetrics } from '../metrics.js';
import { loadNfdNames } from '../sources/nfd.js';
import { familySql, PQ_FAMILIES, type PqFamily } from '../detect/index.js';

export const DATA_FILES = ['summary.json', 'timeseries.json', 'history.json', 'weekly_txns.json', 'assets.json', 'collections.json', 'collections_list.json', 'new_accounts.json', 'holders.json', 'wallets.json', 'roadmap.json'] as const;
export const CSV_FILES = ['post_quantum_accounts.csv', 'accounts_daily.csv', 'history.csv', 'weekly_txns.csv', 'network_daily.csv', 'spqr_index.csv', 'assets.csv', 'collections.csv'] as const;

interface Envelope {
  generated_at: string;
  data_round: number;
  partial: boolean;
}

function writeJson(dir: string, name: string, data: unknown, compact = false): void {
  const tmp = join(dir, `.${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(data, null, compact ? undefined : 1) + '\n');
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
  const firstTime = firstTimeSenders(db, starts[0]!, weekStart);
  for (const r of rows) {
    const w = byWeek.get(weekStart(r.day));
    if (w) addTxns(w, r.kind, r.n);
  }
  return starts.map((week_start) => {
    const c = byWeek.get(week_start)!;
    const end = utcDay(Date.parse(week_start + 'T00:00:00Z') + 6 * DAY_MS);
    const complete = week_start !== thisWeek;
    const net = networkShare(db, week_start, end);
    return {
      week_start, ...c, total: c.native + c.rekeyed + c.logicsig, ...concentration(db, week_start, end), complete,
      first_time_senders: firstTime.get(week_start) ?? 0,
      // Whole days only: a past week with days still to read has no share yet.
      network: net && (!complete || net.days === 7) ? net : null,
    };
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
export interface NewAccountsDay {
  day: string;
  count: number;
  /** The largest by balance (null balance last): who moved to Falcon that day. */
  top: { address: string; kind: 'native' | 'rekeyed' | 'logicsig'; microalgos: number | null }[];
}

/**
 * The Falcon accounts first seen on each of the last `days` UTC days (today included, still filling in), with the
 * largest by balance. Osiris's daily post in Discord names the biggest one ("whale of the day").
 */
export function buildNewAccounts(db: DB, today: string, days = 8, top = 5): NewAccountsDay[] {
  const from = utcDay(Date.parse(`${today}T00:00:00Z`) - (days - 1) * DAY_MS);
  const rows = db
    .prepare(
      `SELECT first_day AS day, address, kind, microalgos FROM accounts
       WHERE kind IN ('native','rekeyed','rekeyed_pending','logicsig') AND first_day >= ? AND first_day <= ?
       ORDER BY first_day, microalgos IS NULL, microalgos DESC, address`,
    )
    .all(from, today) as { day: string; address: string; kind: string; microalgos: number | null }[];
  const out = new Map<string, NewAccountsDay>();
  for (const d of dayRange(from, today)) out.set(d, { day: d, count: 0, top: [] });
  for (const r of rows) {
    const d = out.get(r.day);
    if (!d) continue;
    d.count++;
    if (d.top.length < top) d.top.push({ address: r.address, kind: r.kind === 'rekeyed_pending' ? 'rekeyed' : (r.kind as 'native' | 'rekeyed' | 'logicsig'), microalgos: r.microalgos });
  }
  return [...out.values()];
}

export function buildIndexHistory(db: DB): { day: string; share_pct: number; protected_microalgos: number }[] {
  const rows = db
    .prepare('SELECT day, protected_microalgos AS p FROM daily_snapshot WHERE day >= ? AND protected_microalgos IS NOT NULL ORDER BY day')
    .all(SNAPSHOTS_FROM) as { day: string; p: number }[];
  return rows.map((r) => ({ day: r.day, share_pct: (100 * r.p) / TOTAL_ALGO, protected_microalgos: r.p }));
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

export interface TypeSplit {
  accounts: number;
  microalgos: number;
  txns: number;
  last_7_days_txns: number;
}

/**
 * The split by type of post-quantum key (owner, 2026-12-24): Falcon and ML-DSA, the second from AVM 14 (January
 * 2027). An account goes by the scheme of the key that controls it; transactions by the scheme that signed them.
 */
export function buildTypeSplit(db: DB, week: { from: string; to: string }): Record<PqFamily, TypeSplit> {
  const out = Object.fromEntries(PQ_FAMILIES.map((f) => [f, { accounts: 0, microalgos: 0, txns: 0, last_7_days_txns: 0 }])) as Record<PqFamily, TypeSplit>;
  const accounts = db
    .prepare(
      `SELECT ${familySql('au.scheme')} AS family, COUNT(*) AS n, COALESCE(SUM(a.microalgos), 0) AS m
       FROM accounts a LEFT JOIN authorizers au ON au.address = a.auth_pq_addr
       WHERE a.kind IN ('native','rekeyed','rekeyed_pending','logicsig') GROUP BY family`,
    )
    .all() as { family: PqFamily; n: number; m: number }[];
  for (const r of accounts) Object.assign(out[r.family], { accounts: r.n, microalgos: r.m });
  const txns = db
    .prepare('SELECT family, SUM(txns) AS n, SUM(CASE WHEN day >= ? AND day <= ? THEN txns ELSE 0 END) AS w FROM txn_family_counts GROUP BY family')
    .all(week.from, week.to) as { family: PqFamily; n: number; w: number }[];
  for (const r of txns) Object.assign(out[r.family], { txns: r.n, last_7_days_txns: r.w });
  return out;
}

/** A share over every one of `n` days, or null while some are still to read. */
const wholeDays = <T extends { days: number }>(s: T | null, n: number): T | null => (s && s.days === n ? s : null);

export function buildSummary(db: DB, core: StreamProgress | undefined, lsig: StreamProgress | undefined, dataRound: number, now: number) {
  const today = utcDay(now);
  const kinds = kindCounts(db);
  const algo = protectedMicroalgos(db);

  db.prepare(
    `INSERT INTO daily_snapshot(day, protected_microalgos, native, rekeyed, rekeyed_pending, reverted, logicsig, supply_microalgos, data_round)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET protected_microalgos = excluded.protected_microalgos,
     native = excluded.native, rekeyed = excluded.rekeyed, rekeyed_pending = excluded.rekeyed_pending,
     reverted = excluded.reverted, logicsig = excluded.logicsig, supply_microalgos = excluded.supply_microalgos,
     data_round = excluded.data_round`,
  ).run(today, algo.sum, kinds.native, kinds.rekeyed, kinds.rekeyed_pending, kinds.reverted, kinds.logicsig, TOTAL_ALGO, dataRound);
  const weekAgo = db.prepare('SELECT * FROM daily_snapshot WHERE day <= ? AND day >= ? ORDER BY day DESC LIMIT 1').get(utcDay(now - 7 * DAY_MS), SNAPSHOTS_FROM) as
    | { protected_microalgos: number }
    | undefined;

  const week = lastDays(now, 7);
  const weekBefore = lastDays(now - 7 * DAY_MS, 7);
  const month = lastDays(now, 30);
  const newAccountsWeek = (
    db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE first_day >= ? AND first_day <= ? AND kind != 'reverted'").get(week.from, week.to) as { n: number }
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
      total_supply_microalgos: TOTAL_ALGO,
      share_of_supply_pct: (100 * algo.sum) / TOTAL_ALGO,
      week_delta_microalgos: weekAgo ? algo.sum - weekAgo.protected_microalgos : null,
      balances_known: algo.withBalance,
      balances_total: algo.total,
      concentration: algoConcentration(db),
    },
    pq_txns: {
      total: tx.native + tx.rekeyed + tx.logicsig,
      ...tx,
      since_day: firstTxnDay,
      last_7_days: sum(week.from, week.to),
      previous_7_days: sum(weekBefore.from, weekBefore.to),
      last_7_days_concentration: concentration(db, week.from, week.to),
      network_30_days: wholeDays(networkShare(db, month.from, month.to), 30),
      network_30_days_concentration: concentration(db, month.from, month.to),
      network_7_days: wholeDays(networkShare(db, week.from, week.to), 7),
    },
    by_type: buildTypeSplit(db, week),
    usage: usageExport(db, now),
    backfill: progressJson(core),
    logicsig_backfill: progressJson(lsig),
    activation: { round: FALCON_ACTIVATION_ROUND, day: FALCON_ACTIVATION_DAY },
  };
}

/**
 * share/<day>.html and share/<day>.png: a page that only carries today's card for link previews (X, Discord...) and
 * sends people on to the site. Its short link is /s/<day> (deploy/web.Caddyfile), what the site's Share link copies. One a UTC day, the latest export's card; the last 30 days are kept.
 */
export function writeSharePage(outDir: string, siteUrl: string, day: string, png: Buffer | Uint8Array, sharePct: number | null, now: Date): void {
  const dir = join(outDir, 'share');
  mkdirSync(dir, { recursive: true });
  const site = siteUrl.replace(/\/?$/, '/');
  const label = now.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const pct = sharePct === null ? '' : `: ${sharePct < 1 ? sharePct.toFixed(2) : sharePct.toFixed(1)}% of all ALGO on post-quantum keys`;
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(`SPQR, ${label}`)}</title>
<meta name="robots" content="noindex">
<meta property="og:type" content="website">
<meta property="og:site_name" content="SPQR by lumirogue.algo">
<meta property="og:title" content="${esc(`SPQR, ${label}${pct}`)}">
<meta property="og:description" content="Post-quantum accounts, ALGO, transactions and ready tokens on Algorand, read from mainnet.">
<meta property="og:url" content="${site}s/${day}">
<meta property="og:image" content="${site}data/share/${day}.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0; url=${site}">
</head><body><p><a href="${site}">SPQR: Status of Post-Quantum Readiness on Algorand</a></p></body></html>
`;
  writeFileSync(join(dir, `.${day}.png.tmp`), png);
  renameSync(join(dir, `.${day}.png.tmp`), join(dir, `${day}.png`));
  writeFileSync(join(dir, `.${day}.html.tmp`), html);
  renameSync(join(dir, `.${day}.html.tmp`), join(dir, `${day}.html`));
  const keep = new Date(now.getTime() - 30 * DAY_MS).toISOString().slice(0, 10);
  for (const f of readdirSync(dir)) if (/^\d{4}-\d{2}-\d{2}\.(png|html)$/.test(f) && f.slice(0, 10) < keep) rmSync(join(dir, f));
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
  const collections = collectionsExport(db, loadCollectionsConfig(cfg.configDir, dirname(cfg.dbPath)));
  const summary = buildSummary(db, core, lsig, dataRound, now);
  const timeseries = buildTimeseries(db, today);
  const weeks = buildWeekly(db, today);
  const indexHistory = buildIndexHistory(db);
  writeJson(cfg.outDir, 'summary.json', { ...env, ...summary, assets: assets.totals, collections: collections.totals });
  writeJson(cfg.outDir, 'timeseries.json', { ...env, ...timeseries, index_history: indexHistory });
  writeJson(cfg.outDir, 'weekly_txns.json', { ...env, weeks });
  writeJson(cfg.outDir, 'assets.json', { ...env, ...assets });
  writeJson(cfg.outDir, 'collections.json', { ...env, ...collections });
  writeJson(cfg.outDir, 'new_accounts.json', { ...env, days: buildNewAccounts(db, today) });
  const holders = holdersExport(db);
  writeJson(cfg.outDir, 'holders.json', { ...env, ...holders });
  // Figures kept nowhere else, so they too can be shown over time.
  const lg = holders.large_groups;
  const largeTotal = lg.falcon.microalgos + lg.ordinary.microalgos + lg.contract.microalgos + lg.unknown.microalgos;
  recordMetrics(db, today, {
    large: holders.updated_at && largeTotal ? (100 * lg.falcon.microalgos) / largeTotal : null,
    value: assets.totals.value_usd.tracked ? assets.totals.value_usd.ready : null,
    // Only once (nearly) every large account on an ordinary key has been looked at.
    dormant: holders.dormant && holders.dormant.checked >= 0.95 * holders.dormant.of ? holders.dormant.share_pct : null,
  });
  const history = buildHistory(db, now, timeseries.days[0]?.day ?? today);
  writeJson(cfg.outDir, 'history.json', { ...env, series: history }, true);
  // Every account counted, one row each, with the key that controls it and one transaction it signed: the list a
  // reader needs to check the total without trusting SPQR's scan (lesson from PXKE's review, 26 Dec 2026).
  const pqRows = db
    .prepare(
      `SELECT a.address, a.kind, ${familySql('au.scheme')} AS type, a.auth_pq_addr AS key, au.scheme, a.first_round, a.first_day, a.last_pq_round,
              a.microalgos, a.evidence_txid, a.evidence_round
       FROM accounts a LEFT JOIN authorizers au ON au.address = a.auth_pq_addr
       WHERE a.kind IN ('native','rekeyed','rekeyed_pending','logicsig') ORDER BY a.first_round, a.address`,
    )
    .all() as { address: string; kind: string; type: string; key: string | null; scheme: string | null; first_round: number; first_day: string | null; last_pq_round: number | null; microalgos: number | null; evidence_txid: string | null; evidence_round: number | null }[];
  writeCsv(cfg.outDir, 'post_quantum_accounts.csv', ['address', 'kind', 'type', 'key_address', 'key_scheme', 'first_round', 'first_day', 'last_signed_round', 'algo', 'evidence_txid', 'evidence_round'],
    pqRows.map((r) => [r.address, r.kind === 'rekeyed_pending' ? 'rekeyed_not_signed_yet' : r.kind, r.type, r.key ?? '', r.scheme ?? '', r.first_round, r.first_day ?? '', r.last_pq_round ?? '',
      r.microalgos === null ? '' : r.microalgos / 1e6, r.evidence_txid && r.evidence_txid !== '-' ? r.evidence_txid : '', r.evidence_txid && r.evidence_txid !== '-' ? (r.evidence_round ?? '') : '']));
  writeCsv(cfg.outDir, 'history.csv', ['day', 'metric', 'value', 'unit'],
    (Object.keys(history) as (keyof typeof history)[]).flatMap((k) => points(history[k]).map(([d, v]) => [d, k, v, METRICS[k].unit])));
  // Verified NFD names of the addresses shown (address → name); the site puts them in place of the addresses.
  const names = loadNfdNames(db);
  writeJson(cfg.outDir, 'names.json', { ...env, names });
  const nfd = (a: string | null | undefined) => (a ? names[a] ?? '' : '');
  // The site's light list of collections, and each row's evidence in small files fetched when a row is opened.
  const light = collectionsList(collections, names);
  const { collections: _all, ...rest } = collections;
  writeJson(cfg.outDir, 'collections_list.json', { ...env, ...rest, collections: light.list }, true);
  mkdirSync(join(cfg.outDir, 'collection_details'), { recursive: true });
  for (const [k, v] of Object.entries(light.details)) writeJson(join(cfg.outDir, 'collection_details'), `${k}.json`, v, true);

  // The same data as CSV, for people who want to analyse it themselves.
  writeCsv(cfg.outDir, 'largest_accounts.csv', ['rank', 'address', 'nfd', 'algo', 'share_of_supply_pct', 'in_consensus', 'status', 'key', 'detail', 'last_signed'],
    holders.accounts.map((a) => [a.rank, a.address, nfd(a.address), a.algo, a.share_pct, a.online, a.status, a.key, a.detail, a.activity ?? '']));
  writeCsv(cfg.outDir, 'consensus.csv', ['day', 'falcon_share_pct', 'falcon_accounts', 'accounts'],
    holders.consensus_history.map((h) => [h.day, h.falcon_share_pct, h.falcon_accounts, h.accounts]));
  writeCsv(cfg.outDir, 'accounts_daily.csv', ['day', 'native', 'rekeyed', 'logicsig', 'new_native', 'new_rekeyed', 'new_logicsig', 'txns_native', 'txns_rekeyed', 'txns_logicsig'],
    timeseries.days.map((d) => [d.day, d.native, d.rekeyed, d.logicsig, d.new_native, d.new_rekeyed, d.new_logicsig, d.pq_txns.native, d.pq_txns.rekeyed, d.pq_txns.logicsig]));
  writeCsv(cfg.outDir, 'weekly_txns.csv', ['week_start', 'native', 'rekeyed', 'logicsig', 'total', 'senders', 'top10_share_pct', 'complete', 'first_time_senders', 'network_txns', 'share_of_network_pct'],
    weeks.map((w) => [w.week_start, w.native, w.rekeyed, w.logicsig, w.total, w.senders, w.top10_share_pct, w.complete, w.first_time_senders, w.network?.txns, w.network?.share_pct]));
  writeCsv(cfg.outDir, 'network_daily.csv', ['day', 'network_txns', 'pq_txns', 'share_of_network_pct'],
    networkDaily(db).map((d) => [d.day, d.txns, d.pq, (100 * d.pq) / d.txns]));
  writeCsv(cfg.outDir, 'spqr_index.csv', ['day', 'share_of_supply_pct', 'protected_microalgos'],
    indexHistory.map((h) => [h.day, h.share_pct, h.protected_microalgos]));
  writeCsv(cfg.outDir, 'assets.csv', ['asset_id', 'label', 'unit', 'category', 'holders', 'holders_capped', 'status', 'status_since', 'manager', 'manager_address', 'reserve', 'reserve_address', 'freeze', 'freeze_address', 'clawback', 'clawback_address', 'manager_nfd', 'reserve_nfd', 'freeze_nfd', 'clawback_nfd'],
    assets.assets.map((a) => [a.id, a.label, a.unit, a.category, a.holders, a.holders_capped, a.status, a.status_since,
      a.roles.manager.status, a.roles.manager.address, a.roles.reserve.status, a.roles.reserve.address,
      a.roles.freeze.status, a.roles.freeze.address, a.roles.clawback.status, a.roles.clawback.address,
      nfd(a.roles.manager.address), nfd(a.roles.reserve.address), nfd(a.roles.freeze.address), nfd(a.roles.clawback.address)]));
  writeCsv(cfg.outDir, 'collections.csv', ['statto_id', 'name', 'creator', 'standard', 'size', 'volume_algo', 'status', 'status_since', 'creator_wallets', 'creator_wallets_falcon', 'manager', 'reserve', 'freeze', 'clawback', 'sample_nfts', 'creator_wallets_nfd'],
    collections.collections.map((c) => [c.statto_id, c.name, c.creator, c.standard, c.size, c.volume_algo, c.status, c.status_since,
      c.wallets.map((w) => `${w.address}:${w.status}`).join(' '), c.wallets_falcon, c.roles.manager, c.roles.reserve, c.roles.freeze, c.roles.clawback,
      c.samples.map((x) => x.asset_id).join(' '), c.wallets.map((w) => nfd(w.address)).filter(Boolean).join(' ')]));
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
    // Today's card under its own address, so a post on X shows today's figures (X keeps a link's card for days).
    writeSharePage(cfg.outDir, cfg.publish.siteUrl || 'https://spqr.lumirogue.com/', today, png, summary.algo.share_of_supply_pct, new Date(now));
  } catch (e) {
    log.warn('social card not rendered', { error: (e as Error).message });
  }
  // Live badges for projects to embed (only the ones whose status changed are redrawn).
  try {
    const small = join(cfg.configDir, 'brand-logo-small.png');
    const drawn = await writeBadges(
      cfg.outDir,
      [
        ...assets.assets.map((a) => ({ kind: 'token' as const, id: a.id, status: a.status })),
        ...collections.collections.map((c) => ({ kind: 'collection' as const, id: c.statto_id, status: c.status })),
      ],
      existsSync(small) ? badgeLogo(readFileSync(small)) : undefined,
    );
    if (drawn) log.info('badges drawn', { drawn });
  } catch (e) {
    log.warn('badges not drawn', { error: (e as Error).message });
  }
  for (const name of ['wallets.json', 'roadmap.json']) {
    const src = join(cfg.configDir, name);
    if (existsSync(src)) copyFileSync(src, join(cfg.outDir, name));
  }
  return { dataRound, dir: cfg.outDir };
}
