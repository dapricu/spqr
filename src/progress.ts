/**
 * Backfill progress and ETA, shared by the logs, `status` and summary.json.
 *
 * Streams are filled one after the other (pqsig first, then lsig), so a
 * stream's ETA includes the time left on the streams before it. Each stream's
 * time is the slower of two estimates:
 *   - its recent scan rate (rounds per hour), and
 *   - the daily byte budget: remaining rounds × bytes per round, divided by the
 *     bytes the backfill may spend per day (the cap minus live usage).
 */
import { streamStart, type Config } from './config.js';
import { getMeta, getRanges, type DB, type Stream } from './db.js';
import { coveredCount, gaps } from './ranges.js';

export interface StreamProgress {
  stream: Stream;
  targetStart: number;
  targetEnd: number;
  covered: number;
  total: number;
  percent: number;
  /** Oldest missing round, if any. */
  nextGap: number | null;
  roundsPerHour: number;
  /** Hours until this stream is complete, counting the streams before it. */
  etaHours: number | null;
  complete: boolean;
}

export interface Progress {
  streams: StreamProgress[];
  percent: number;
  remainingRounds: number;
  roundsPerHour: number;
  etaHours: number | null;
  complete: boolean;
}

export type ProgressConfig = Pick<Config, 'startRound' | 'lsigStartRound' | 'bytesPerDay' | 'safetyShare'>;

/** Bytes per round before a stream has been sampled (measured on mainnet, Dec 2026). */
const DEFAULT_BYTES_PER_ROUND: Record<Stream, number> = { pqsig: 7_600, lsig: 1_700, msig: 120 /* sampled Dec 2026: ~150 multisig txns per 3,000 rounds */ };
const ORDER: Stream[] = ['pqsig', 'lsig', 'msig'];

export function backfillProgress(db: DB, streams: Stream[], cfg: ProgressConfig): Progress {
  const since = Date.now() - 6 * 3600_000;
  const live = db.prepare('SELECT AVG(live_bytes) AS b FROM budget WHERE live_bytes > 0').get() as { b: number | null };
  const allowance = cfg.bytesPerDay * cfg.safetyShare - (live.b ?? 0);
  let before: number | null = 0; // hours needed by earlier streams (null: unknown)
  const out: StreamProgress[] = [];
  for (const stream of ORDER.filter((s) => streams.includes(s))) {
    const start = streamStart(cfg, stream);
    const fs = Number(getMeta(db, `follower_start_${stream}`) ?? NaN);
    const targetEnd = Number.isFinite(fs) ? fs - 1 : start - 1;
    const total = Math.max(0, targetEnd - start + 1);
    const ranges = getRanges(db, stream);
    const covered = total > 0 ? coveredCount(ranges, start, targetEnd) : 0;
    const remaining = total - covered;

    const rate = db
      .prepare("SELECT COALESCE(SUM(rounds),0) AS r, MIN(ts) AS first FROM scan_log WHERE job = 'backfill' AND stream = ? AND ts > ?")
      .get(stream, since) as { r: number; first: number | null };
    const hours = rate.first ? Math.max((Date.now() - rate.first) / 3600_000, 0.25) : 0;
    const roundsPerHour = hours > 0 ? rate.r / hours : 0;

    const sample = db
      .prepare("SELECT SUM(rounds) AS r, SUM(bytes) AS b FROM scan_log WHERE job = 'backfill' AND stream = ? AND bytes > 0")
      .get(stream) as { r: number | null; b: number | null };
    const bytesPerRound = sample.r ? (sample.b ?? 0) / sample.r : DEFAULT_BYTES_PER_ROUND[stream];

    let own: number | null = 0;
    if (remaining > 0) {
      const byRate = roundsPerHour > 0 ? remaining / roundsPerHour : null;
      const byBudget = allowance > 0 ? (24 * remaining * bytesPerRound) / allowance : null;
      own = byRate === null ? byBudget : byBudget === null ? byRate : Math.max(byRate, byBudget);
    }
    const etaHours: number | null = own === null || before === null ? null : before + own;
    before = etaHours;

    out.push({
      stream,
      targetStart: start,
      targetEnd,
      covered,
      total,
      percent: total > 0 ? (100 * covered) / total : 0,
      nextGap: total > 0 ? (gaps(ranges, start, targetEnd)[0]?.start ?? null) : null,
      roundsPerHour,
      etaHours: remaining === 0 ? 0 : etaHours,
      complete: total > 0 && remaining === 0,
    });
  }
  const total = out.reduce((n, s) => n + s.total, 0);
  const covered = out.reduce((n, s) => n + s.covered, 0);
  const last = out[out.length - 1];
  return {
    streams: out,
    percent: total > 0 ? (100 * covered) / total : 0,
    remainingRounds: total - covered,
    roundsPerHour: out.reduce((n, s) => n + s.roundsPerHour, 0),
    etaHours: last ? last.etaHours : null,
    complete: out.length > 0 && out.every((s) => s.complete),
  };
}
