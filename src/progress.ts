/** Backfill progress and ETA, shared by the logs, `status` and summary.json. */
import { getMeta, getRanges, type DB, type Stream } from './db.js';
import { coveredCount, gaps } from './ranges.js';

export interface StreamProgress {
  stream: Stream;
  targetStart: number;
  targetEnd: number;
  covered: number;
  total: number;
  /** Oldest missing round, if any. */
  nextGap: number | null;
}

export interface Progress {
  streams: StreamProgress[];
  percent: number;
  remainingRounds: number;
  /** Rounds per hour scanned by the backfiller over the last 6 hours. */
  roundsPerHour: number;
  etaHours: number | null;
  complete: boolean;
}

/** `capBytesPerDay`: the budget's byte cap, to estimate the ETA under the daily limit. */
export function backfillProgress(db: DB, streams: Stream[], startRound: number, capBytesPerDay?: number): Progress {
  const out: StreamProgress[] = [];
  for (const stream of streams) {
    const fs = Number(getMeta(db, `follower_start_${stream}`) ?? NaN);
    const targetEnd = Number.isFinite(fs) ? fs - 1 : startRound - 1;
    const ranges = getRanges(db, stream);
    const total = Math.max(0, targetEnd - startRound + 1);
    const g = total > 0 ? gaps(ranges, startRound, targetEnd) : [];
    out.push({
      stream,
      targetStart: startRound,
      targetEnd,
      covered: total > 0 ? coveredCount(ranges, startRound, targetEnd) : 0,
      total,
      nextGap: g[0]?.start ?? null,
    });
  }
  const total = out.reduce((n, s) => n + s.total, 0);
  const covered = out.reduce((n, s) => n + s.covered, 0);
  const since = Date.now() - 6 * 3600_000;
  const row = db.prepare("SELECT COALESCE(SUM(rounds),0) AS r, MIN(ts) AS first FROM scan_log WHERE job = 'backfill' AND ts > ?").get(since) as {
    r: number;
    first: number | null;
  };
  const hours = row.first ? Math.max((Date.now() - row.first) / 3600_000, 0.25) : 0;
  const roundsPerHour = hours > 0 ? row.r / hours : 0;
  const remaining = total - covered;
  const rateEta = remaining === 0 ? 0 : roundsPerHour > 0 ? remaining / roundsPerHour : null;

  // The daily byte budget, not the request rate, usually limits the backfill:
  // remaining bytes (from each stream's measured bytes per round) / bytes the
  // backfill may spend per day.
  let budgetEta: number | null = null;
  if (capBytesPerDay && remaining > 0) {
    const perStream = db.prepare("SELECT stream, SUM(rounds) AS r, SUM(bytes) AS b FROM scan_log WHERE job = 'backfill' AND bytes > 0 GROUP BY stream").all() as {
      stream: Stream;
      r: number;
      b: number;
    }[];
    const known = perStream.filter((s) => s.r > 0);
    const fallback = known.length ? known.reduce((n, s) => n + s.b, 0) / known.reduce((n, s) => n + s.r, 0) : 0;
    const remainingBytes = out.reduce((n, s) => {
      const m = known.find((k) => k.stream === s.stream);
      return n + (s.total - s.covered) * (m ? m.b / m.r : fallback);
    }, 0);
    const live = db.prepare('SELECT AVG(live_bytes) AS b FROM budget WHERE live_bytes > 0').get() as { b: number | null };
    const allowance = capBytesPerDay - (live.b ?? 0);
    if (remainingBytes > 0 && allowance > 0) budgetEta = (24 * remainingBytes) / allowance;
  }
  const etaHours = rateEta === null ? budgetEta : budgetEta === null ? rateEta : Math.max(rateEta, budgetEta);
  return {
    streams: out,
    percent: total > 0 ? (100 * covered) / total : 0,
    remainingRounds: remaining,
    roundsPerHour,
    etaHours,
    complete: total > 0 && remaining === 0,
  };
}
