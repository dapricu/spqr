/**
 * Follower: keeps up with the newest rounds. Every poll it asks the indexer for
 * its latest round and scans [cursor+1, latest] for each stream. It never skips
 * rounds; under budget pressure it only polls less often.
 */
import { getMeta, setMeta, type Stream } from '../db.js';
import { log } from '../log.js';
import { nap, type JobContext } from './context.js';
import { scanWindow } from './scan.js';

/** Largest window per request series, so a long outage is caught up in steps. */
const MAX_WINDOW = 20_000;
/** On first start, look back this many rounds (~15 min); older rounds are the backfiller's. */
const FIRST_LOOKBACK = 300;

export function followerStart(ctx: JobContext, stream: Stream): number | undefined {
  const v = getMeta(ctx.db, `follower_start_${stream}`);
  return v === undefined ? undefined : Number(v);
}

export async function indexerRound(ctx: JobContext): Promise<number> {
  const h = await ctx.client.get<{ round: number }>('indexer', '/health', {}, 'live');
  setMeta(ctx.db, 'indexer_round', h.round);
  return h.round;
}

export async function runFollower(ctx: JobContext): Promise<void> {
  log.info('follower: started', { streams: ctx.streams.join(',') });
  while (!ctx.stopping.stopped) {
    let caughtUp = true;
    try {
      const latest = await indexerRound(ctx);
      for (const stream of ctx.streams) {
        const key = `follower_cursor_${stream}`;
        let cursor = Number(getMeta(ctx.db, key) ?? NaN);
        if (!Number.isFinite(cursor)) {
          cursor = latest - FIRST_LOOKBACK;
          setMeta(ctx.db, key, cursor);
          setMeta(ctx.db, `follower_start_${stream}`, cursor + 1);
          log.info('follower: first start', { stream, fromRound: cursor + 1 });
        }
        const from = cursor + 1;
        const to = Math.min(latest, from + MAX_WINDOW - 1);
        if (to < from) continue;
        // The cursor moves in the same transaction that counts the window.
        const r = await scanWindow(ctx.client, ctx.db, stream, from, to, 'live', 'follower', () => setMeta(ctx.db, key, to));
        if (to < latest) caughtUp = false;
        if (r.newTxns > 0 || to - from > 1000) {
          log.info('follower: scanned', { stream, from, to, pages: r.pages, newTxns: r.newTxns, newAccounts: r.newAccounts });
        }
      }
    } catch (e) {
      log.error('follower: cycle failed', { error: (e as Error).message });
      await nap(ctx, 60_000);
      continue;
    }
    if (!caughtUp) continue;
    // Last resort under budget pressure: poll less often (scans the same rounds later).
    const slow = ctx.client.budget.liveOverProjected() ? 5 : 1;
    await nap(ctx, ctx.cfg.followerPollSeconds * 1000 * slow);
  }
}
