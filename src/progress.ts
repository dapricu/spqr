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

export function backfillProgress(db: DB, streams: Stream[], startRound: number): Progress {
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
  return {
    streams: out,
    percent: total > 0 ? (100 * covered) / total : 0,
    remainingRounds: remaining,
    roundsPerHour,
    etaHours: remaining === 0 ? 0 : roundsPerHour > 0 ? remaining / roundsPerHour : null,
    complete: total > 0 && remaining === 0,
  };
}
