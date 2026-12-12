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
import { addRange, applyWindow, classifyPage, logScan, type ClassifiedPage, type DB, type Stream } from '../db.js';
import type { IndexerTxn } from '../detect/index.js';
import type { Category } from '../net/budget.js';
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
  const res: ScanResult = { pages: 0, dataPages: 0, txns: 0, newTxns: 0, newAccounts: 0 };
  const bytesBefore = client.budget.current().bytes;
  const classified: ClassifiedPage[] = [];
  let next: string | undefined;
  do {
    const page = await client.get<TxnPage>(
      'indexer',
      '/v2/transactions',
      { 'sig-type': stream, 'min-round': min, 'max-round': max, limit: PAGE_LIMIT, next },
      cat,
    );
    res.pages++;
    const all = page.transactions ?? [];
    if (all.length > 0) res.dataPages++;
    // Only classified results are kept in memory; LogicSig pages are mostly unrelated programs.
    const c = classifyPage(all);
    res.txns += c.obs.length;
    classified.push(c);
    next = all.length > 0 ? page['next-token'] : undefined;
  } while (next);
  db.transaction(() => {
    const r = applyWindow(db, classified);
    res.newTxns = r.newTxns;
    res.newAccounts = r.newAccounts;
    addRange(db, stream, min, max);
    logScan(db, stream, job, max - min + 1, Math.max(0, client.budget.current().bytes - bytesBefore));
    onCommit?.();
  })();
  return res;
}
