/**
 * Dormant ALGO (refresher, after the daily Senate reading): how long each account of 1M ALGO or more on an ordinary key
 * has gone without signing anything. Owners who do not act cannot move to Falcon, so the ALGO in accounts silent for
 * a year or more, or that never signed, is the part that would need something like a proof of seed or social recovery.
 *
 *   indexer GET /v2/accounts/{a}/transactions?limit=50                                (its latest ones first)
 *   indexer GET /v2/transactions?address=a&address-role=sender&after-time=…&limit=1    (then up to three more)
 *
 * Each account is looked at again once a week; the answer is kept in holder_activity.
 */
import { log } from '../log.js';
import { QueryTimeoutError } from '../net/client.js';
import type { JobContext } from './context.js';
import { LARGE_MIN } from './holders.js';

const DAY = 86_400_000;
const RECHECK = 6.5 * DAY;

/** When an account last signed: within the year, one to two years ago, more than two, or never. */
export type Activity = 'active' | 'silent_1y' | 'silent_2y' | 'never';
export const DORMANT: ReadonlySet<Activity> = new Set(['silent_1y', 'silent_2y', 'never']);

/** The keys whose owners would have to act themselves (Falcon accounts and contracts are left out). */
const ORDINARY = "('ed25519','open','unknown')";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * Whether the account sent anything between `from` and `to` (ms; from null: ever). The indexer answers with the
 * earliest such one; a window it cannot search in time (a very busy account) is split in two, newest half first.
 */
async function sentIn(ctx: JobContext, address: string, from: number | null, to: number): Promise<boolean> {
  try {
    const r = await ctx.client.get<{ transactions?: unknown[] }>(
      'indexer',
      '/v2/transactions',
      { address, 'address-role': 'sender', limit: 1, 'after-time': from === null ? undefined : iso(from), 'before-time': iso(to) },
      'live',
    );
    return (r.transactions ?? []).length > 0;
  } catch (e) {
    if (!(e instanceof QueryTimeoutError) || from === null || to - from < 7 * DAY) throw e;
    const mid = from + (to - from) / 2;
    return (await sentIn(ctx, address, mid, to)) || sentIn(ctx, address, from, mid);
  }
}

export async function activityOf(ctx: JobContext, address: string, now = Date.now()): Promise<Activity> {
  // Most large accounts are busy: their latest transactions (newest first) already show one of their own this year.
  const recent = await ctx.client.get<{ transactions?: { sender: string; 'round-time'?: number }[] }>('indexer', `/v2/accounts/${address}/transactions`, { limit: 50 }, 'live');
  if ((recent.transactions ?? []).some((t) => t.sender === address && (t['round-time'] ?? 0) * 1000 >= now - 365 * DAY)) return 'active';
  if (await sentIn(ctx, address, now - 365 * DAY, now)) return 'active';
  if (await sentIn(ctx, address, now - 730 * DAY, now - 365 * DAY)) return 'silent_1y';
  return (await sentIn(ctx, address, null, now - 730 * DAY)) ? 'silent_2y' : 'never';
}

export async function refreshActivity(ctx: JobContext, now = Date.now()): Promise<number> {
  const due = ctx.db
    .prepare(
      `SELECT h.address FROM holders h LEFT JOIN holder_activity a ON a.address = h.address
       WHERE h.microalgos >= ? AND h.status IN ${ORDINARY} AND (a.checked_at IS NULL OR a.checked_at < ?)
       ORDER BY a.checked_at IS NOT NULL, h.microalgos DESC`,
    )
    .all(LARGE_MIN, now - RECHECK) as { address: string }[];
  const put = ctx.db.prepare('INSERT OR REPLACE INTO holder_activity(address, activity, checked_at) VALUES (?, ?, ?)');
  let done = 0;
  for (const { address } of due) {
    if (ctx.stopping.stopped) break;
    try {
      put.run(address, await activityOf(ctx, address, now), now);
      done++;
    } catch (e) {
      // A busy account the indexer cannot answer in time keeps last week's answer.
      if (!(e instanceof QueryTimeoutError)) throw e;
    }
  }
  if (done) log.info('activity: large accounts checked', { checked: done, due: due.length });
  return done;
}
