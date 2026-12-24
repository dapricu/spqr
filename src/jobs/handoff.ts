/**
 * History hand-off: another machine (the owner's PC, with its own Nodely quota) fetches part of the history and
 * the server adds it. Only classified results travel: Falcon observations and time samples, a few MB a night
 * instead of the gigabytes downloaded.
 *
 *   server  `main.js ranges`              what each stream has processed, and where live following began
 *   PC      `main.js fetch RANGES OUT MB`  fetch the missing history from the newest end backwards, up to MB
 *   server  `main.js ingest FILE`         add it; rounds the server already has are skipped (unprocessedOnly)
 *
 * The server's own backfill works from the oldest end, so the two meet in the middle without stepping on
 * each other, and if they overlap nothing is counted twice.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { createGunzip, createGzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { streamStart, type Config } from '../config.js';
import { getRanges, type ClassifiedPage, type DB, type Stream } from '../db.js';
import { gaps, type Range } from '../ranges.js';
import { QueryTimeoutError } from '../net/client.js';
import { BudgetSpentError } from '../net/budget.js';
import { log } from '../log.js';
import type { JobContext } from './context.js';
import { followerStart } from './follower.js';
import { commitWindow, fetchWindow } from './scan.js';

export interface StreamState {
  start: number;
  /** First round the server follows live; history ends just before it. */
  followerStart: number | null;
  ranges: Range[];
}
export type RangesFile = Record<Stream, StreamState>;

export interface HandoffWindow {
  stream: Stream;
  min: number;
  max: number;
  pages: ClassifiedPage[];
}

/** Pages (of up to 1000 transactions, ~1.5 MB) per piece of a dense window: bounds memory and what a cut loses. */
const MAX_PAGES = 40;

const LIMITS: Record<Stream, { initial: number; min: number; max: number }> = {
  pqsig: { initial: 20_000, min: 200, max: 500_000 },
  lsig: { initial: 2_000, min: 100, max: 50_000 },
  msig: { initial: 2_000, min: 100, max: 50_000 },
};

/** Server side: the processed ranges of every stream. */
export function rangesFile(ctx: JobContext): RangesFile {
  const out = {} as RangesFile;
  for (const stream of ['pqsig', 'lsig'] as Stream[]) {
    const fs = followerStart(ctx, stream);
    out[stream] = { start: streamStart(ctx.cfg, stream), followerStart: fs ?? null, ranges: getRanges(ctx.db, stream) };
  }
  return out;
}

/** The missing history of a stream, newest first. */
export function missingNewestFirst(s: StreamState): Range[] {
  if (s.followerStart === null) return [];
  return gaps(s.ranges, s.start, s.followerStart - 1).reverse();
}

/**
 * PC side: fetch missing windows, newest first (LogicSigs, then Falcon signatures), until `maxBytes` of counted
 * bytes are used or the budget stops it. Each window is written as one gzipped JSON line as soon as it is done.
 */
export async function fetchHandoff(
  ctx: JobContext,
  ranges: RangesFile,
  out: string,
  maxBytes: number,
): Promise<{ windows: number; rounds: number; observations: number; bytes: number }> {
  const gz = createGzip();
  const file = createWriteStream(out);
  gz.pipe(file);
  const startBytes = ctx.client.budget.current().bytes;
  const used = () => ctx.client.budget.current().bytes - startBytes;
  let windows = 0, rounds = 0, observations = 0;
  // A spent budget ends the run instead of waiting for 00:00 UTC (the complete rounds of the window in progress
  // are kept), and the file is always closed whole, so whatever was fetched can be handed over.
  const budget = ctx.client.budget;
  budget.failFast = true;
  try {
    outer: for (const stream of ['lsig', 'pqsig'] as Stream[]) {
      let size = LIMITS[stream].initial;
      for (const g of missingNewestFirst(ranges[stream])) {
        let hi = g.end;
        while (hi >= g.start) {
          const lo = Math.max(g.start, hi - size + 1);
          // Windows go from the newest end backwards; inside a window the pages run forwards, and a dense
          // window (Falcon bursts of hundreds of transactions a round) is taken in pieces of MAX_PAGES.
          let from = lo;
          let dataPages = 0;
          let pieces = 0;
          try {
            while (from <= hi) {
              if (ctx.stopping.stopped || used() >= maxBytes || !budget.allows('backfill')) break outer;
              const f = await fetchWindow(ctx.client, stream, from, hi, 'backfill', { maxPages: MAX_PAGES, keepPartial: true });
              const w: HandoffWindow = { stream, min: from, max: f.max, pages: f.classified };
              if (!gz.write(JSON.stringify(w) + '\n')) await once(gz, 'drain');
              windows++;
              pieces++;
              rounds += f.max - from + 1;
              observations += f.classified.reduce((n, p) => n + p.obs.length, 0);
              dataPages += f.res.dataPages;
              if (windows % 5 === 0) log.info('handoff: progress', { stream, at: f.max, windows, rounds, observations, usedMB: Math.round(used() / 1e6) });
              if (f.cut === 'budget') {
                log.info('handoff: daily budget spent, handing over what was fetched', { usedMB: Math.round(used() / 1e6) });
                break outer;
              }
              from = f.max + 1;
            }
            if (pieces > 1) size = Math.max(LIMITS[stream].min, Math.round(size / 4));
            else if (dataPages <= 1) size = Math.min(LIMITS[stream].max, size * 2);
            else if (dataPages >= 4) size = Math.max(LIMITS[stream].min, Math.round(size / 2));
            hi = lo - 1;
          } catch (e) {
            if (e instanceof QueryTimeoutError) {
              size = Math.max(LIMITS[stream].min, Math.round(size / 4));
              // Nothing of this window saved yet: try it again smaller. Otherwise leave the rest of it
              // ([from, hi]) for a later run, which lists it as missing, and go on backwards.
              if (from > lo) hi = lo - 1;
              continue;
            }
            if (e instanceof BudgetSpentError) {
              log.info('handoff: daily budget spent, handing over what was fetched', { usedMB: Math.round(used() / 1e6) });
            } else {
              log.warn('handoff: stopped by an error, handing over what was fetched', { error: (e as Error).message.slice(0, 200) });
            }
            break outer;
          }
        }
      }
    }
  } finally {
    budget.failFast = false;
    gz.end();
    await once(file, 'finish');
  }
  return { windows, rounds, observations, bytes: used() };
}

/** Server side: add a hand-off file, one transaction per window; rounds already processed are skipped. */
export async function ingestHandoff(db: DB, path: string): Promise<{ windows: number; rounds: number; newTxns: number; newAccounts: number }> {
  const lines = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity });
  let windows = 0, rounds = 0, newTxns = 0, newAccounts = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    const w = JSON.parse(line) as HandoffWindow;
    if (w.stream !== 'pqsig' && w.stream !== 'lsig' && w.stream !== 'msig') throw new Error(`unknown stream ${String(w.stream)}`);
    if (!Number.isSafeInteger(w.min) || !Number.isSafeInteger(w.max) || w.max < w.min) throw new Error(`bad window ${w.min}-${w.max}`);
    const r = commitWindow(db, w.stream, w.min, w.max, w.pages, 'handoff', 0);
    windows++;
    rounds += w.max - w.min + 1;
    newTxns += r.newTxns;
    newAccounts += r.newAccounts;
  }
  return { windows, rounds, newTxns, newAccounts };
}

/** For callers that only need the config to name the default hand-off budget. */
export const DEFAULT_HANDOFF_MB = (cfg: Pick<Config, 'bytesPerDay'>) => Math.round((cfg.bytesPerDay * 0.85) / 1e6);
