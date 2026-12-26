/**
 * Reviews by hand (config/contracts.json) take effect at the next refresher cycle. The verdicts that may rest on a
 * contract are otherwise kept for a while (large accounts a week, collections a week each, tokens a day), so a new
 * or changed review would wait for their turn. When the reviews' fingerprint changes, those verdicts are dropped
 * and the three refreshes run at once.
 */
import { createHash } from 'node:crypto';
import { getMeta, setMeta } from '../db.js';
import { loadContractReviews, type ContractReview } from '../contracts.js';
import { log } from '../log.js';
import type { JobContext } from './context.js';

export const REVIEWS_META = 'contract_reviews_fingerprint';

export function reviewsFingerprint(reviews: ContractReview[]): string {
  return createHash('sha256').update(JSON.stringify(reviews)).digest('hex');
}

/** Returns true when the reviews changed since the last cycle, after scheduling the verdicts to be judged again. */
export function applyReviewChanges(ctx: Pick<JobContext, 'db' | 'cfg'>): boolean {
  const fp = reviewsFingerprint(loadContractReviews(ctx.cfg.configDir));
  if (getMeta(ctx.db, REVIEWS_META) === fp) return false;
  const db = ctx.db;
  const changed = db.transaction(() => {
    // Large accounts looked at one by one (contracts among them) are judged again.
    const holders = db.prepare('UPDATE holders SET judged_at = NULL WHERE judged_at IS NOT NULL').run().changes;
    // Collections with a contract anywhere in their verdict go to the front of the weekly queue.
    const collections = db
      .prepare(
        `UPDATE collections SET updated_at = 0 WHERE status = 'check_contract' OR data LIKE '%"status":"contract"%'
         OR data LIKE '%"status":"locked"%' OR data LIKE '%reviewed by hand%'`,
      )
      .run().changes;
    for (const k of ['holders_updated_at', 'assets_updated_at', 'collections_updated_at']) setMeta(db, k, 0);
    setMeta(db, REVIEWS_META, fp);
    return { holders, collections };
  })();
  log.info('reviews: changed, judging contracts again', changed);
  return true;
}
