/**
 * Evidence: one post-quantum transaction for each account SPQR counts, so anyone can check the list
 * (post_quantum_accounts.csv) without trusting SPQR's own scan. New accounts get theirs as they are seen (db.ts,
 * applyWindow); this fills in the accounts counted before the column existed (26 Dec 2026), a few each cycle.
 *   indexer GET /v2/accounts/{addr}/transactions?min-round=R&max-round=R   (R: the last round it signed, then the first)
 * An account rekeyed to a key that has not signed for it yet has no such transaction: its auth-addr is the proof.
 */
import { classifyTxn, isPqScheme, type IndexerTxn } from '../detect/index.js';
import { log } from '../log.js';
import type { JobContext } from './context.js';

/** Marks an account looked up without finding one (the CSV leaves it blank), so it is not asked again. */
export const NO_EVIDENCE = '-';

export async function fillEvidence(ctx: JobContext, limit: number): Promise<number> {
  const rows = ctx.db
    .prepare(
      `SELECT address, first_round AS first, last_pq_round AS last FROM accounts
       WHERE kind IN ('native','rekeyed','logicsig') AND evidence_txid IS NULL AND last_pq_round IS NOT NULL
       ORDER BY microalgos IS NULL, microalgos DESC LIMIT ?`,
    )
    .all(limit) as { address: string; first: number; last: number }[];
  const save = ctx.db.prepare('UPDATE accounts SET evidence_txid = ?, evidence_round = ? WHERE address = ? AND evidence_txid IS NULL');
  let found = 0;
  for (const r of rows) {
    if (ctx.stopping.stopped) break;
    let hit: { txid: string; round: number } | null = null;
    let page: { transactions?: IndexerTxn[] } | undefined;
    for (const round of [...new Set([r.last, r.first])]) {
      // A failed request must not cost the rest of the refresher's cycle: stop here and try again next time.
      try {
        page = await ctx.client.get<{ transactions?: IndexerTxn[] }>('indexer', `/v2/accounts/${r.address}/transactions`, { 'min-round': round, 'max-round': round, limit: 50 }, 'live');
      } catch (e) {
        log.warn('evidence: lookup failed, retrying next cycle', { address: r.address, error: (e as Error).message });
        return found;
      }
      for (const t of page.transactions ?? []) {
        try {
          const o = classifyTxn(t);
          if (o && o.sender === r.address && isPqScheme(o.scheme)) {
            hit = { txid: o.txid, round: o.round };
            break;
          }
        } catch {
          /* an inconsistent transaction proves nothing: keep looking */
        }
      }
      if (hit) break;
    }
    save.run(hit?.txid ?? NO_EVIDENCE, hit?.round ?? null, r.address);
    if (hit) found++;
  }
  if (rows.length) log.info('evidence: looked up accounts', { looked: rows.length, found });
  return found;
}
