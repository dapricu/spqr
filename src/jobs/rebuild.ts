/**
 * Rebuild (CLI `rebuild`, run once): the daily history SPQR did not keep, read back from the chain.
 *
 *   ALGO on Falcon (and so the SPQR index): each Falcon account's balance at the end of every UTC day, walked back from
 *     its balance today through every transaction that touched it (inner ones included) and every block payout it
 *     earned as a proposer.            indexer /v2/accounts/{a}/transactions, /v2/block-headers?proposers=a
 *   Stake on Falcon: those balances while each account was online (key registrations, suspensions, expired keys), over
 *     the online stake that block headers record every 256 rounds (state proof tracking, "spt").
 *   Tokens and collections ready: today's keys, each Falcon key counted from its first Falcon signature and each
 *     account that went back to an ordinary key only while it was on Falcon; token configuration changes replayed.
 *
 * Accounts are read in full, page by page and summed by day as the pages arrive. Bots with more than BOT_TXNS Falcon
 * transactions keep today's balance: reading them would take about 13 GB (a Falcon signature does not compress), for
 * under a thousand ALGO in all (owner's choice, 20 Dec 2026). Each account's result is kept (rebuild_cache) so a
 * stopped run resumes.
 * Writes metrics_daily rows "<figure>:rebuilt" for the days before SPQR kept the figure itself, and returns them.
 */
import { FALCON_ACTIVATION_DAY, FALCON_ACTIVATION_ROUND, SNAPSHOTS_FROM } from '../config.js';
import { falconLookup, type DB } from '../db.js';
import { QueryTimeoutError } from '../net/client.js';
import { log, utcDay } from '../log.js';
import { overallStatus, ROLES, type RoleStatus } from '../roles.js';
import type { JobContext } from './context.js';
import type { CollectionData } from './collections.js';

const DAY = 86_400_000;
/** Pages read for one account at most (a million transactions); beyond it the account would keep today's balance. */
const MAX_PAGES = 1_000;
/** Accounts read at once (the rate limiter still caps the requests per second). */
const WORKERS = 4;
/** Above this many Falcon transactions an account keeps today's balance (a bot holding next to nothing). */
export const BOT_TXNS = 1_000;

export interface IdxTxn {
  sender: string;
  fee: number;
  'tx-type': string;
  'round-time'?: number;
  'confirmed-round'?: number;
  'closing-amount'?: number;
  'sender-rewards'?: number;
  'receiver-rewards'?: number;
  'close-rewards'?: number;
  'payment-transaction'?: { amount: number; receiver: string; 'close-remainder-to'?: string };
  'keyreg-transaction'?: { 'vote-participation-key'?: string; 'non-participation'?: boolean };
  'rekey-to'?: string;
  'inner-txns'?: IdxTxn[];
}

/** How much ALGO (microALGO) a transaction, with everything it set off, moved into account `a` (negative: out of it). */
export function balanceDelta(t: IdxTxn, a: string): number {
  let d = 0;
  const p = t['payment-transaction'];
  if (t.sender === a) {
    d -= t.fee;
    d += t['sender-rewards'] ?? 0;
    if (p) d -= p.amount + (p['close-remainder-to'] ? t['closing-amount'] ?? 0 : 0);
  }
  if (p?.receiver === a) d += p.amount + (t['receiver-rewards'] ?? 0);
  if (p?.['close-remainder-to'] === a) d += (t['closing-amount'] ?? 0) + (t['close-rewards'] ?? 0);
  for (const i of t['inner-txns'] ?? []) d += balanceDelta(i, a);
  return d;
}

/** A key registration by `a`: true when it goes online, false when it goes offline, null for anything else. */
export function keyregOnline(t: IdxTxn, a: string): boolean | null {
  if (t['tx-type'] !== 'keyreg' || t.sender !== a) return null;
  const k = t['keyreg-transaction'];
  return !!k?.['vote-participation-key'] && !k['non-participation'];
}

const endOf = (day: string) => Date.parse(`${day}T00:00:00Z`) + DAY;

/** Balance at the end of each day (ascending), from the balance `now` and the net change of each UTC day, walked back. */
export function endOfDayBalances(now: number, byDay: Map<string, number>, days: string[]): number[] {
  const out: number[] = new Array(days.length);
  const last = days[days.length - 1] ?? '';
  // Changes after the last day listed (today, so far) come off first.
  let bal = now - [...byDay].filter(([d]) => d > last).reduce((n, [, v]) => n + v, 0);
  for (let i = days.length - 1; i >= 0; i--) {
    out[i] = bal;
    bal -= byDay.get(days[i]!) ?? 0;
  }
  return out;
}

const addTo = (m: Map<string, number>, ms: number, d: number) => {
  const day = utcDay(ms);
  m.set(day, (m.get(day) ?? 0) + d);
};

/** Online at the end of each day (ascending), from the state before the first day and dated switches (ms). */
export function onlineByDay(before: boolean, switches: { ms: number; on: boolean }[], days: string[]): boolean[] {
  const asc = [...switches].sort((x, y) => x.ms - y.ms);
  let on = before;
  let k = 0;
  return days.map((d) => {
    const end = endOf(d);
    while (k < asc.length && asc[k]!.ms < end) on = asc[k++]!.on;
    return on;
  });
}

export function dayList(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY) out.push(utcDay(t));
  return out;
}

/** The days an address was on Falcon: from its first Falcon signature, until it went back to an ordinary key. */
export interface FalconWindow {
  from: string;
  until: string | null; // first day no longer on Falcon
}
export const inWindow = (w: FalconWindow | undefined, day: string) => !!w && w.from <= day && (!w.until || day < w.until);

/**
 * A key's status on a past day: a Falcon key before its window was an ordinary one; an account that went back to an
 * ordinary key was Falcon inside its window; anything else is as today.
 */
export function statusOn(today: RoleStatus, w: FalconWindow | undefined, day: string): RoleStatus {
  // A Falcon key SPQR has no account for: counted from the day native Falcon went live.
  if (!w) return today === 'falcon' && day < FALCON_ACTIVATION_DAY ? 'ed25519' : today;
  if (inWindow(w, day)) return 'falcon';
  return today === 'falcon' ? 'ed25519' : today;
}

// ---------------------------------------------------------------- reading the chain

interface Page<T> {
  'next-token'?: string;
  transactions?: T[];
  blocks?: T[];
}

/** Every page of a search, handed over page by page; a window the indexer cannot answer in time is split in two. */
async function scan<T>(ctx: JobContext, path: string, query: Record<string, string | number | boolean | undefined>, minRound: number, maxRound: number, key: 'transactions' | 'blocks', onPage: (items: T[]) => void, maxPages = MAX_PAGES): Promise<{ pages: number; capped: boolean }> {
  let pages = 0;
  try {
    let next: string | undefined;
    do {
      const p = await ctx.client.get<Page<T>>('indexer', path, { ...query, 'min-round': minRound, 'max-round': maxRound, limit: 1000, next }, 'live');
      onPage(p[key] ?? []);
      next = p[key]?.length ? p['next-token'] : undefined;
      if (++pages >= maxPages && next) return { pages, capped: true };
    } while (next && !ctx.stopping.stopped);
    return { pages, capped: false };
  } catch (e) {
    if (!(e instanceof QueryTimeoutError) || maxRound - minRound < 1000 || pages) throw e;
    const mid = Math.floor((minRound + maxRound) / 2);
    const a = await scan<T>(ctx, path, query, minRound, mid, key, onPage, maxPages);
    if (a.capped) return a;
    const b = await scan<T>(ctx, path, query, mid + 1, maxRound, key, onPage, maxPages - a.pages);
    return { pages: a.pages + b.pages, capped: b.capped };
  }
}

/** All the items of a short search. */
async function search<T>(ctx: JobContext, path: string, query: Record<string, string | number | boolean | undefined>, minRound: number, maxRound: number, key: 'transactions' | 'blocks', maxPages = 20): Promise<T[]> {
  const items: T[] = [];
  await scan<T>(ctx, path, query, minRound, maxRound, key, (p) => items.push(...p), maxPages);
  return items;
}

interface Header {
  round: number;
  timestamp: number;
  'proposer-payout'?: number;
}

interface AccountResult {
  address: string;
  /** Balance at the end of each day of the account's Falcon window (null outside it). */
  balances: (number | null)[];
  online: boolean[] | null;
  window: FalconWindow;
  exact: boolean;
}

/** One account: its Falcon window, its balance at the end of each day, and when it was online. */
async function rebuildAccount(
  ctx: JobContext,
  acct: { address: string; kind: string; first_round: number; first_day: string; tx: number },
  days: string[],
  isFalcon: (a: string) => boolean,
): Promise<AccountResult> {
  const a = acct.address;
  const now = await ctx.client.get<{ amount: number; round: number; status?: string }>('algod', `/v2/accounts/${a}`, { exclude: 'all' }, 'live');
  const window: FalconWindow = { from: acct.first_day, until: null };
  if (acct.tx > BOT_TXNS) {
    // A bot: today's balance on each of its Falcon days (one that went back to an ordinary key is left out).
    if (acct.kind === 'reverted') window.until = window.from;
    return { address: a, balances: days.map((d) => (inWindow(window, d) ? now.amount : null)), online: null, window, exact: false };
  }
  const byDay = new Map<string, number>();
  const switches: { ms: number; on: boolean }[] = [];
  const read = await scan<IdxTxn>(ctx, `/v2/accounts/${a}/transactions`, {}, acct.first_round, now.round, 'transactions', (page) => {
    for (const t of page) {
      const ms = (t['round-time'] ?? 0) * 1000;
      const d = balanceDelta(t, a);
      if (d) addTo(byDay, ms, d);
      const on = keyregOnline(t, a);
      if (on !== null) switches.push({ ms, on });
      // Went back to an ordinary key: the window closes on that day.
      if (acct.kind === 'reverted' && t.sender === a && t['rekey-to'] && !isFalcon(t['rekey-to'])) {
        const day = utcDay(ms);
        if (!window.until || day > window.until) window.until = day;
      }
    }
  });
  // An account that went back to an ordinary key but whose rekey was not found is left out rather than guessed.
  if (acct.kind === 'reverted' && !window.until) window.until = window.from;
  // Online before its Falcon days: the last key registration before them, unless a later suspension or expiry undid it.
  const prior = await search<IdxTxn>(ctx, `/v2/accounts/${a}/transactions`, { 'tx-type': 'keyreg' }, 0, Math.max(0, acct.first_round - 1), 'transactions', 5);
  const lastReg = prior.filter((t) => t.sender === a).sort((x, y) => (y['confirmed-round'] ?? 0) - (x['confirmed-round'] ?? 0))[0];
  let before = lastReg ? keyregOnline(lastReg, a) === true : false;
  if (before && lastReg) {
    for (const flag of ['absent', 'expired'] as const) {
      const hs = await search<Header>(ctx, '/v2/block-headers', { [flag]: a }, (lastReg['confirmed-round'] ?? 0) + 1, Math.max(0, acct.first_round - 1), 'blocks', 2);
      if (hs.length) before = false;
    }
  }
  let online: boolean[] | null = null;
  if (before || switches.length || now.status === 'Online') {
    // Proposer payouts arrive with the block, not as a transaction.
    await scan<Header>(ctx, '/v2/block-headers', { proposers: a }, acct.first_round, now.round, 'blocks', (page) => {
      for (const h of page) if (h['proposer-payout']) addTo(byDay, h.timestamp * 1000, h['proposer-payout']);
    });
    // Suspended for absence, or a participation key that expired: offline from that block.
    for (const flag of ['absent', 'expired'] as const) {
      for (const h of await search<Header>(ctx, '/v2/block-headers', { [flag]: a }, acct.first_round, now.round, 'blocks')) switches.push({ ms: h.timestamp * 1000, on: false });
    }
    online = onlineByDay(before, switches, days);
  }
  const exact = !read.capped;
  const balances = exact ? endOfDayBalances(now.amount, byDay, days) : days.map(() => now.amount);
  return { address: a, balances: balances.map((b, i) => (inWindow(window, days[i]!) ? b : null)), online, window, exact };
}

// ---------------------------------------------------------------- tokens and collections

interface AcfgTxn extends IdxTxn {
  'asset-config-transaction'?: { params?: Partial<Record<'manager' | 'reserve' | 'freeze' | 'clawback', string>> };
}

async function rebuildReady(ctx: JobContext, days: string[], windows: Map<string, FalconWindow>): Promise<{ tokens: number[]; collections: number[] }> {
  const roles = ctx.db.prepare('SELECT asset_id, role, address, status FROM role_status').all() as { asset_id: number; role: string; address: string | null; status: RoleStatus }[];
  const byAsset = new Map<number, Map<string, { address: string | null; status: RoleStatus }>>();
  for (const r of roles) (byAsset.get(r.asset_id) ?? byAsset.set(r.asset_id, new Map()).get(r.asset_id)!).set(r.role, r);
  const tokens = days.map(() => 0);
  for (const [id, rs] of byAsset) {
    const today = [...rs.values()];
    const touched = today.some((r) => r.address && windows.has(r.address));
    const readyToday = overallStatus(today.map((r) => r.status)) === 'ready';
    if (!touched && !readyToday) continue; // never ready: no Falcon key ever held one of its roles, and it is not ready now
    // Its configuration over time (creation and every change), to know which addresses held the roles on each day.
    const cfg = await search<AcfgTxn>(ctx, `/v2/assets/${id}/transactions`, { 'tx-type': 'acfg' }, 0, 999_999_999, 'transactions', 5);
    const steps = cfg
      .filter((t) => t['asset-config-transaction']?.params)
      .map((t) => ({ ms: (t['round-time'] ?? 0) * 1000, p: t['asset-config-transaction']!.params! }))
      .sort((x, y) => x.ms - y.ms);
    days.forEach((day, i) => {
      const step = [...steps].reverse().find((s) => s.ms < endOf(day));
      if (steps.length && !step) return; // not created yet
      const status = ROLES.map((role) => {
        const now = rs.get(role)!;
        const addr = step ? step.p[role] ?? null : now.address;
        if (addr === now.address) return statusOn(now.status, now.address ? windows.get(now.address) : undefined, day);
        if (!addr) return 'empty' as RoleStatus;
        // An address that held the role before today's: Falcon inside its window, else taken as an ordinary key.
        return inWindow(windows.get(addr), day) ? ('falcon' as RoleStatus) : ('ed25519' as RoleStatus);
      });
      if (overallStatus(status) === 'ready') tokens[i]!++;
    });
  }
  const cols = ctx.db.prepare('SELECT data FROM collections').all() as { data: string }[];
  const collections = days.map(() => 0);
  for (const c of cols) {
    const d = JSON.parse(c.data) as CollectionData;
    const keys = [...d.wallets.map((w) => w), ...d.samples.flatMap((x) => ROLES.map((r) => x.roles[r]))];
    if (!keys.some((k) => k.address && windows.has(k.address)) && overallStatus(keys.map((k) => k.status)) !== 'ready') continue;
    days.forEach((day, i) => {
      const s = keys.map((k) => statusOn(k.status, k.address ? windows.get(k.address) : undefined, day));
      if (s.length && overallStatus(s) === 'ready') collections[i]!++;
    });
  }
  return { tokens, collections };
}

// ---------------------------------------------------------------- the whole rebuild

export interface RebuiltRow {
  day: string;
  metric: string;
  value: number;
}

export async function rebuild(ctx: JobContext, now = Date.now()): Promise<RebuiltRow[]> {
  const db = ctx.db;
  const yesterday = utcDay(now - DAY);
  const first = (db.prepare('SELECT MIN(first_day) AS d FROM accounts WHERE first_day IS NOT NULL').get() as { d: string }).d;
  const days = dayList(first, yesterday);
  const isFalcon = falconLookup(db);
  const accts = db
    .prepare(
      `SELECT a.address, a.kind, a.first_round, a.first_day, COALESCE(t.tx, 0) AS tx FROM accounts a
       LEFT JOIN (SELECT sender, SUM(txns) AS tx FROM txn_counts GROUP BY sender) t ON t.sender = a.address
       WHERE a.first_day IS NOT NULL ORDER BY a.microalgos DESC`,
    )
    .all() as { address: string; kind: string; first_round: number; first_day: string; tx: number }[];
  // Each account's result is kept, so a stopped run picks up where it left off (for the same list of days).
  db.exec('CREATE TABLE IF NOT EXISTS rebuild_cache (address TEXT PRIMARY KEY, days TEXT NOT NULL, data TEXT NOT NULL)');
  const key = `${days[0]}..${days[days.length - 1]}`;
  const cached = new Map((db.prepare('SELECT address, data FROM rebuild_cache WHERE days = ?').all(key) as { address: string; data: string }[]).map((r) => [r.address, JSON.parse(r.data) as AccountResult]));
  const keep = db.prepare('INSERT OR REPLACE INTO rebuild_cache(address, days, data) VALUES (?, ?, ?)');
  const results: AccountResult[] = [];
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < accts.length && !ctx.stopping.stopped) {
      const acct = accts[next++]!;
      let r = cached.get(acct.address);
      if (!r) {
        r = await rebuildAccount(ctx, acct, days, isFalcon);
        keep.run(acct.address, key, JSON.stringify(r));
      }
      results.push(r);
      if (++done % 100 === 0) log.info('rebuild: accounts', { done, of: accts.length, fromCache: cached.size });
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  if (ctx.stopping.stopped) throw new Error('stopped: run it again to carry on');
  const algo = days.map(() => 0);
  const stake = days.map(() => 0);
  const windows = new Map<string, FalconWindow>();
  for (const r of results) {
    windows.set(r.address, r.window);
    r.balances.forEach((b, i) => {
      if (b === null) return;
      algo[i]! += b;
      if (r.online?.[i]) stake[i]! += b;
    });
  }
  const bots = results.filter((r) => !r.exact);
  const botAlgo = bots.reduce((n, r) => n + (r.balances.filter((b) => b !== null).at(-1) ?? 0), 0) / 1e6;
  log.info('rebuild: accounts read', { accounts: accts.length, atTodaysBalance: bots.length, theirAlgoToday: Math.round(botAlgo) });

  // The online stake on each day, from the header of the day's last block.
  const lastRounds = new Map((db.prepare('SELECT day, last_round FROM network_days').all() as { day: string; last_round: number }[]).map((r) => [r.day, r.last_round]));
  const onlineStake = new Map<string, number>();
  for (const day of days) {
    if (day < FALCON_ACTIVATION_DAY || !lastRounds.has(day)) continue;
    // Only every 256th block carries the total (the state proof round): the last such block of the day.
    const r = lastRounds.get(day)!;
    const { block } = await ctx.client.get<{ block: { spt?: Record<string, { t?: number }> } }>('algod', `/v2/blocks/${r - (r % 256)}`, { 'header-only': true }, 'live');
    const t = block.spt?.['0']?.t;
    if (t) onlineStake.set(day, t);
  }

  const ready = await rebuildReady(ctx, days, windows);
  const firstConsensus = (db.prepare('SELECT MIN(day) AS d FROM consensus_snapshot').get() as { d: string | null }).d ?? yesterday;
  const firstReady = (table: string) => (db.prepare(`SELECT MIN(day) AS d FROM ${table}`).get() as { d: string | null }).d ?? yesterday;
  const rows: RebuiltRow[] = [];
  days.forEach((day, i) => {
    // Every day is written, so the overlap with what SPQR recorded itself can be compared; the site uses the earlier ones.
    rows.push({ day, metric: 'algo:rebuilt', value: algo[i]! / 1e6 });
    if (onlineStake.has(day)) rows.push({ day, metric: 'consensus:rebuilt', value: (100 * stake[i]!) / onlineStake.get(day)! });
    if (day >= FALCON_ACTIVATION_DAY || ready.tokens[i]) rows.push({ day, metric: 'tokens:rebuilt', value: ready.tokens[i]! });
    if (day >= FALCON_ACTIVATION_DAY || ready.collections[i]) rows.push({ day, metric: 'collections:rebuilt', value: ready.collections[i]! });
  });
  saveRebuilt(db, rows);
  log.info('rebuild: done', { rows: rows.length, snapshotsFrom: SNAPSHOTS_FROM, firstConsensus, tokensFrom: firstReady('asset_history'), collectionsFrom: firstReady('collection_history'), activationRound: FALCON_ACTIVATION_ROUND });
  return rows;
}

export function saveRebuilt(db: DB, rows: RebuiltRow[]): void {
  const put = db.prepare('INSERT OR REPLACE INTO metrics_daily(day, metric, value) VALUES (?, ?, ?)');
  db.transaction(() => {
    for (const r of rows) put.run(r.day, r.metric, r.value);
  })();
}
