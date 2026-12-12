/**
 * Scan one round window of one stream through the indexer:
 *   pqsig → GET /v2/transactions?sig-type=pqsig   (top-level salted-key signatures)
 *   lsig  → GET /v2/transactions?sig-type=lsig    (kept only if logicsig.pqsig is set)
 * Pages are ingested one SQLite transaction at a time (idempotent); the window
 * is marked processed only once every page is in.
 */
import { addRange, ingestPage, logScan, type DB, type Stream } from '../db.js';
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
): Promise<ScanResult> {
  const res: ScanResult = { pages: 0, dataPages: 0, txns: 0, newTxns: 0, newAccounts: 0 };
  const bytesBefore = client.budget.current().bytes;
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
    const txns = stream === 'lsig' ? all.filter((t) => t.signature?.logicsig?.pqsig) : all;
    res.txns += txns.length;
    const r = ingestPage(db, txns);
    res.newTxns += r.newTxns;
    res.newAccounts += r.newAccounts;
    next = all.length > 0 ? page['next-token'] : undefined;
  } while (next);
  db.transaction(() => {
    addRange(db, stream, min, max);
    logScan(db, stream, job, max - min + 1, Math.max(0, client.budget.current().bytes - bytesBefore));
  })();
  return res;
}
