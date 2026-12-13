/**
 * Scan one round window of one stream through the indexer:
 *   pqsig → GET /v2/transactions?sig-type=pqsig   (top-level salted-key signatures)
 *   lsig  → GET /v2/transactions?sig-type=lsig    (Falcon LogicSig template, or
 *                                                   a delegated LogicSig signed by a Falcon key)
 * Every page is fetched and classified first; then ONE SQLite transaction adds
 * the counts and account states, marks the window processed and runs
 * `onCommit` (the follower's cursor). A crash before that commit simply means
 * the window is scanned again, so nothing is ever counted twice.
 */
import { addRange, applyWindow, classifyPage, getRanges, logScan, type ClassifiedPage, type DB, type Stream } from '../db.js';
import type { IndexerTxn } from '../detect/index.js';
import { BudgetSpentError, type Category } from '../net/budget.js';
import type { NodelyClient } from '../net/client.js';

interface TxnPage {
  'current-round': number;
  'next-token'?: string;
  transactions: IndexerTxn[];
}

export interface ScanResult {
  pages: number;
  /** Pages that held at least one transaction (the last page is usually empty). */
  dataPages: number;
  txns: number;
  newTxns: number;
  newAccounts: number;
}

export const PAGE_LIMIT = 1000;

export interface FetchWindowOptions {
  /** End the window early after this many pages, at the last complete round (hand-off runs in dense history). */
  maxPages?: number;
  /** If the daily budget runs out part way, return the complete rounds fetched so far instead of throwing. */
  keepPartial?: boolean;
}

export interface FetchedWindow {
  classified: ClassifiedPage[];
  res: ScanResult;
  bytes: number;
  /** Last round covered: `max`, or less when the window was cut short. */
  max: number;
  cut?: 'pages' | 'budget';
}

/**
 * Keep only rounds up to `end` (inclusive). Pages come in round order, so when a window stops early every round
 * before the last one seen is complete, while the last one may continue on the next page.
 */
export function cutPages(pages: ClassifiedPage[], end: number): ClassifiedPage[] {
  return pages.map((p) => ({ ...p, obs: p.obs.filter((o) => o.round <= end), times: p.times.filter(([r]) => r <= end) }));
}

/** Fetch and classify one window; nothing is written. */
export async function fetchWindow(
  client: NodelyClient,
  stream: Stream,
  min: number,
  max: number,
  cat: Category,
  opts: FetchWindowOptions = {},
): Promise<FetchedWindow> {
  const res: ScanResult = { pages: 0, dataPages: 0, txns: 0, newTxns: 0, newAccounts: 0 };
  const bytesBefore = client.budget.current().bytes;
  const bytes = () => Math.max(0, client.budget.current().bytes - bytesBefore);
  const classified: ClassifiedPage[] = [];
  let lastRound = min - 1;
  const cut = (why: 'pages' | 'budget'): FetchedWindow | null =>
    lastRound - 1 >= min ? { classified: cutPages(classified, lastRound - 1), res, bytes: bytes(), max: lastRound - 1, cut: why } : null;
  let next: string | undefined;
  try {
    do {
      const page = await client.get<TxnPage>(
        'indexer',
        '/v2/transactions',
        { 'sig-type': stream, 'min-round': min, 'max-round': max, limit: PAGE_LIMIT, next },
        cat,
      );
      res.pages++;
      const all = page.transactions ?? [];
      if (all.length > 0) {
        res.dataPages++;
        lastRound = Math.max(lastRound, all[all.length - 1]!['confirmed-round'] ?? lastRound);
      }
      // Only classified results are kept in memory; LogicSig pages are mostly unrelated programs.
      const c = classifyPage(all);
      res.txns += c.obs.length;
      classified.push(c);
      next = all.length > 0 ? page['next-token'] : undefined;
      if (next && opts.maxPages && res.pages >= opts.maxPages) {
        const early = cut('pages');
        if (early) return early;
      }
    } while (next);
  } catch (e) {
    if (opts.keepPartial && e instanceof BudgetSpentError) {
      const partial = cut('budget');
      if (partial) return partial;
    }
    throw e;
  }
  return { classified, res, bytes: bytes(), max };
}

/**
 * Drop the observations of rounds this stream has already processed. A window can reach the database twice when
 * the PC's hand-off (src/jobs/handoff.ts) and the server's own backfill meet; this keeps every count exact.
 */
export function unprocessedOnly(db: DB, stream: Stream, pages: ClassifiedPage[]): ClassifiedPage[] {
  const ranges = getRanges(db, stream);
  if (!ranges.length) return pages;
  const done = (round: number) => ranges.some((r) => round >= r.start && round <= r.end);
  return pages.map((p) => ({ ...p, obs: p.obs.filter((o) => !done(o.round)) }));
}

/** Write a fetched window: counts and accounts, the processed range and the scan log, in one transaction. */
export function commitWindow(
  db: DB,
  stream: Stream,
  min: number,
  max: number,
  classified: ClassifiedPage[],
  job: string,
  bytes: number,
  onCommit?: () => void,
): { newTxns: number; newAccounts: number } {
  let out = { newTxns: 0, newAccounts: 0 };
  // IMMEDIATE: take the write lock before the first read. A deferred transaction that reads and then writes fails
  // with SQLITE_BUSY_SNAPSHOT (busy_timeout does not wait for it) when another process, such as a hand-off
  // ingest beside the running service, commits in between.
  db.transaction(() => {
    const r = applyWindow(db, unprocessedOnly(db, stream, classified));
    out = { newTxns: r.newTxns, newAccounts: r.newAccounts };
    addRange(db, stream, min, max);
    logScan(db, stream, job, max - min + 1, bytes);
    onCommit?.();
  }).immediate();
  return out;
}

export async function scanWindow(
  client: NodelyClient,
  db: DB,
  stream: Stream,
  min: number,
  max: number,
  cat: Category,
  job: string,
  onCommit?: () => void,
): Promise<ScanResult> {
  const { classified, res, bytes } = await fetchWindow(client, stream, min, max, cat);
  const r = commitWindow(db, stream, min, max, classified, job, bytes, onCommit);
  res.newTxns = r.newTxns;
  res.newAccounts = r.newAccounts;
  return res;
}
