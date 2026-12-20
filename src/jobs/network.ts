/**
 * Falcon's weight in the network (refresher, daily): how many transactions Algorand carried each UTC day.
 *
 *   algod GET /v2/blocks/{round}?header-only=true     the ledger's transaction counter (tc) at a round
 *
 * The counter at the last block of a day, less the counter at the last block of the day before, is every transaction
 * of that day, including the ones contracts send on their own (inner transactions, which carry no signature). The last
 * block of each day is found by halving the gap between two rounds whose time is already known (round_times), about
 * ten small requests a day. Only whole days are counted.
 */
import { FALCON_ACTIVATION_DAY } from '../config.js';
import type { DB } from '../db.js';
import { log, utcDay } from '../log.js';
import type { JobContext } from './context.js';

const DAY = 86_400_000;
/** Days read per cycle, newest first, so the first reading does not hold the other jobs up. */
const DAYS_PER_CYCLE = 40;

export interface BlockHeader {
  round: number;
  /** Unix seconds. */
  ts: number;
  /** Transactions on the ledger up to and including this block. */
  counter: number;
}

/** The last block before `end` (unix seconds), between a round known to be before it and one known not to be. */
export async function lastBlockBefore(end: number, lo: number, hi: number, header: (round: number) => Promise<BlockHeader>): Promise<BlockHeader> {
  let best: BlockHeader | undefined;
  while (hi - lo > 1) {
    const h = await header((lo + hi) >> 1);
    if (h.ts < end) {
      lo = h.round;
      best = h;
    } else hi = h.round;
  }
  return best ?? header(lo);
}

/** Whole UTC days, newest first, whose counter is not stored yet. The day before the first gives its starting point. */
export function missingDays(db: DB, now = Date.now()): string[] {
  const have = new Set((db.prepare('SELECT day FROM network_days').all() as { day: string }[]).map((r) => r.day));
  const out: string[] = [];
  const first = Date.parse(`${FALCON_ACTIVATION_DAY}T00:00:00Z`) - DAY;
  for (let t = Date.parse(`${utcDay(now)}T00:00:00Z`) - DAY; t >= first; t -= DAY) if (!have.has(utcDay(t))) out.push(utcDay(t));
  return out;
}

export async function refreshNetworkDays(ctx: JobContext, limit = DAYS_PER_CYCLE): Promise<number> {
  const header = async (round: number): Promise<BlockHeader> => {
    const { block } = await ctx.client.get<{ block: { ts?: number; tc?: number } }>('algod', `/v2/blocks/${round}`, { 'header-only': true }, 'live');
    if (!block?.ts || !block.tc) throw new Error(`network: block ${round} without time or counter`);
    return { round, ts: block.ts, counter: block.tc };
  };
  let done = 0;
  for (const day of missingDays(ctx.db).slice(0, limit)) {
    if (ctx.stopping.stopped) break;
    const end = (Date.parse(`${day}T00:00:00Z`) + DAY) / 1000;
    const lo = ctx.db.prepare('SELECT MAX(round) AS r FROM round_times WHERE ts < ?').get(end) as { r: number | null };
    const hi = ctx.db.prepare('SELECT MIN(round) AS r FROM round_times WHERE ts >= ?').get(end) as { r: number | null };
    // The follower has not passed midnight yet: the next cycle will have both ends.
    if (lo.r === null || hi.r === null) continue;
    const b = await lastBlockBefore(end, lo.r, hi.r, header);
    ctx.db.prepare('INSERT OR REPLACE INTO network_days(day, last_round, counter) VALUES (?, ?, ?)').run(day, b.round, b.counter);
    done++;
  }
  if (done) log.info('network: days read', { days: done, missing: missingDays(ctx.db).length });
  return done;
}
