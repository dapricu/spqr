/**
 * Backfiller: fills history up to where the follower started, oldest gap
 * first, using only spare budget (the budget's "backfill" category, which
 * leaves a reserve for live work). Order of priority:
 *   1. pqsig  since v5.0.0 (round 64,318,659): the core history; until it is
 *             complete the site labels its figures partial.
 *   2. lsig   since AVM v12 (round 54,012,570): the Falcon LogicSig era and
 *             delegated LogicSigs; much more data for few hits, so it goes last.
 *
 * Window sizes adapt: they grow while windows come back in one page and shrink
 * when a window needs many pages or the indexer times out, so each request
 * stays small enough for the free tier and fast for the indexer.
 */
import { getMeta, getRanges, setMeta, type Stream } from '../db.js';
import { streamStart } from '../config.js';
import { gaps } from '../ranges.js';
import { QueryTimeoutError } from '../net/client.js';
import { backfillProgress } from '../progress.js';
import { log } from '../log.js';
import { nap, type JobContext } from './context.js';
import { followerStart } from './follower.js';
import { scanWindow } from './scan.js';

const LIMITS: Record<Stream, { initial: number; min: number; max: number }> = {
  // ~1,000 Falcon txns per 4–20k rounds today
  pqsig: { initial: 20_000, min: 200, max: 500_000 },
  // ~1,000 LogicSig txns per 2–4k rounds: smaller windows
  lsig: { initial: 2_000, min: 100, max: 50_000 },
  // Multisigs: dense like LogicSigs until measured
  msig: { initial: 2_000, min: 100, max: 50_000 },
};

const PROGRESS_EVERY = 15 * 60_000;

function windowSize(ctx: JobContext, s: Stream): number {
  return Number(getMeta(ctx.db, `backfill_window_${s}`) ?? LIMITS[s].initial);
}

function setWindowSize(ctx: JobContext, s: Stream, n: number): void {
  setMeta(ctx.db, `backfill_window_${s}`, Math.round(Math.min(LIMITS[s].max, Math.max(LIMITS[s].min, n))));
}

/** The oldest unscanned window, Falcon signatures before LogicSigs. */
export function nextWindow(ctx: JobContext): { stream: Stream; start: number; end: number } | null {
  for (const stream of ctx.streams) {
    const fs = followerStart(ctx, stream);
    if (fs === undefined) continue;
    const g = gaps(getRanges(ctx.db, stream), streamStart(ctx.cfg, stream), fs - 1)[0];
    if (!g) continue;
    return { stream, start: g.start, end: Math.min(g.end, g.start + windowSize(ctx, stream) - 1) };
  }
  return null;
}

function logProgress(ctx: JobContext, label: string): void {
  const p = backfillProgress(ctx.db, ctx.streams, ctx.cfg);
  log.info(label, {
    percent: p.percent.toFixed(2),
    remainingRounds: p.remainingRounds,
    roundsPerHour: Math.round(p.roundsPerHour),
    eta: p.etaHours === null ? 'unknown' : `${p.etaHours.toFixed(1)}h`,
    ...Object.fromEntries(p.streams.map((s) => [s.stream, `${((100 * s.covered) / Math.max(1, s.total)).toFixed(1)}%`])),
  });
}

export async function runBackfiller(ctx: JobContext): Promise<void> {
  log.info('backfiller: started', { pqsigFrom: ctx.cfg.startRound, lsigFrom: ctx.cfg.lsigStartRound });
  let lastProgress = 0;
  let announcedDone = false;
  while (!ctx.stopping.stopped) {
    const w = nextWindow(ctx);
    if (!w) {
      if (!announcedDone && ctx.streams.every((s) => followerStart(ctx, s) !== undefined)) {
        logProgress(ctx, 'backfiller: history complete');
        announcedDone = true;
      }
      await nap(ctx, 10 * 60_000);
      continue;
    }
    announcedDone = false;
    // Only spare budget: wait here (not inside a request) so the wait is visible.
    if (!ctx.client.budget.allows('backfill')) {
      logProgress(ctx, 'backfiller: paused for budget');
      await ctx.client.budget.waitFor('backfill');
      continue;
    }
    try {
      const r = await scanWindow(ctx.client, ctx.db, w.stream, w.start, w.end, 'backfill', 'backfill');
      const size = w.end - w.start + 1;
      if (r.dataPages <= 1) setWindowSize(ctx, w.stream, size * 2);
      else if (r.dataPages >= 4) setWindowSize(ctx, w.stream, size / 2);
      if (r.newTxns > 0) log.info('backfiller: scanned', { stream: w.stream, from: w.start, to: w.end, pages: r.pages, newTxns: r.newTxns, newAccounts: r.newAccounts });
    } catch (e) {
      if (e instanceof QueryTimeoutError) {
        setWindowSize(ctx, w.stream, (w.end - w.start + 1) / 4);
        log.warn('backfiller: indexer timeout, smaller window', { stream: w.stream, window: windowSize(ctx, w.stream) });
        continue;
      }
      log.error('backfiller: window failed', { stream: w.stream, from: w.start, to: w.end, error: (e as Error).message });
      await nap(ctx, 60_000);
    }
    if (Date.now() - lastProgress > PROGRESS_EVERY) {
      logProgress(ctx, 'backfiller: progress');
      lastProgress = Date.now();
    }
  }
}
