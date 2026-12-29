/**
 * algorand-quantum-readiness service.
 *
 *   node dist/src/main.js run       follower + backfiller + refresher + hourly export/publish
 *   node dist/src/main.js status    budget, progress and counts, then exit
 *   node dist/src/main.js export    write public/data/*.json once
 *   node dist/src/main.js publish   export, then push the site to gh-pages once
 *   node dist/src/main.js ranges                  (server) processed history ranges, as JSON
 *   node dist/src/main.js fetch RANGES OUT [MB]   (another machine) fetch missing history into a hand-off file
 *   node dist/src/main.js ingest FILE             (server) add a hand-off file
 */
import { readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { getMeta, openDb, type Stream } from './db.js';
import { Budget, RateLimiter, type Usage } from './net/budget.js';
import { NodelyClient } from './net/client.js';
import { fmtBytes, log } from './log.js';
import { backfillProgress } from './progress.js';
import type { JobContext } from './jobs/context.js';
import { nap } from './jobs/context.js';
import { runFollower } from './jobs/follower.js';
import { runRefresher } from './jobs/refresher.js';
import { refreshHolders } from './jobs/holders.js';
import { refreshNetworkDays } from './jobs/network.js';
import { refreshActivity } from './jobs/activity.js';
import { rebuild, saveRebuilt, type RebuiltRow } from './jobs/rebuild.js';
import { writeFileSync } from 'node:fs';
import { runBackfiller } from './jobs/backfiller.js';
import { exportAll } from './export/exporter.js';
import { publish } from './export/publish.js';

import { DEFAULT_HANDOFF_MB, fetchHandoff, ingestHandoff, rangesFile, type RangesFile } from './jobs/handoff.js';
import { refreshNfdNames } from './sources/nfd.js';
import { refreshCollectionList } from './sources/statto.js';
function makeContext(): JobContext {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const budget = new Budget(db, cfg);
  const client = new NodelyClient({ algodUrl: cfg.algodUrl, indexerUrl: cfg.indexerUrl }, new RateLimiter(cfg.requestsPerSecond), budget);
  const streams: Stream[] = cfg.scanLogicSigs ? ['pqsig', 'lsig'] : ['pqsig'];
  if (cfg.msigStartRound !== null) streams.push('msig');
  return { cfg, db, client, streams, stopping: { stopped: false } };
}

function counts(ctx: JobContext) {
  const kinds = Object.fromEntries(
    (ctx.db.prepare('SELECT kind, COUNT(*) AS n FROM accounts GROUP BY kind').all() as { kind: string; n: number }[]).map((r) => [r.kind, r.n]),
  );
  const txns = (ctx.db.prepare('SELECT COALESCE(SUM(txns),0) AS n FROM txn_counts').get() as { n: number }).n;
  return { ...kinds, pqTxns: txns };
}

/** The daily line the spec asks for: requests, bytes, rounds processed, backfill progress and ETA. */
function logDay(ctx: JobContext, u: Usage, label: string): void {
  const start = Date.parse(u.day + 'T00:00:00Z');
  const rounds = ctx.db
    .prepare('SELECT job, stream, SUM(rounds) AS r FROM scan_log WHERE ts >= ? AND ts < ? GROUP BY job, stream')
    .all(start, start + 86_400_000) as { job: string; stream: string; r: number }[];
  const p = backfillProgress(ctx.db, ctx.streams, ctx.cfg);
  log.info(label, {
    day: u.day,
    requests: u.requests,
    bytes: fmtBytes(u.bytes),
    wireBytes: fmtBytes(u.wire_bytes),
    liveRequests: u.live_requests,
    backfillRequests: u.backfill_requests,
    errors: u.errors,
    http429: u.throttled,
    rounds: rounds.map((r) => `${r.job}/${r.stream}:${r.r}`).join(',') || '0',
    backfill: `${p.percent.toFixed(1)}%`,
    eta: p.etaHours === null ? 'unknown' : `${p.etaHours.toFixed(1)}h`,
    ...counts(ctx),
  });
}

async function runReporter(ctx: JobContext): Promise<void> {
  while (!ctx.stopping.stopped) {
    await nap(ctx, 3_600_000);
    if (!ctx.stopping.stopped) logDay(ctx, ctx.client.budget.current(), 'hourly');
  }
}

async function exportAndMaybePublish(ctx: JobContext, forcePublish = false): Promise<void> {
  const { dataRound, dir } = await exportAll(ctx.db, ctx.cfg, ctx.streams);
  log.info('exported', { dataRound, dir });
  if (ctx.cfg.publish.enabled || forcePublish) publish(ctx.cfg, dataRound);
}

async function runExporter(ctx: JobContext): Promise<void> {
  await nap(ctx, 120_000); // let the follower settle after a restart
  while (!ctx.stopping.stopped) {
    try {
      await exportAndMaybePublish(ctx);
    } catch (e) {
      log.error('export/publish failed', { error: (e as Error).message });
    }
    await nap(ctx, ctx.cfg.exportEveryMinutes * 60_000);
  }
}

async function run(): Promise<void> {
  const ctx = makeContext();
  ctx.client.budget.onRollover = (ended) => logDay(ctx, ended, 'daily');
  const stop = () => {
    if (ctx.stopping.stopped) return;
    log.info('stopping…');
    ctx.stopping.stopped = true;
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log.info('service starting', { db: ctx.cfg.dbPath, algod: ctx.cfg.algodUrl, indexer: ctx.cfg.indexerUrl, rps: ctx.cfg.requestsPerSecond });
  const jobs = [runFollower(ctx), runBackfiller(ctx), runRefresher(ctx), runReporter(ctx), runExporter(ctx)];
  await Promise.all(jobs);
  ctx.db.close();
  log.info('stopped');
}

function status(): void {
  const ctx = makeContext();
  const b = ctx.client.budget;
  const u = b.current();
  const p = backfillProgress(ctx.db, ctx.streams, ctx.cfg);
  console.log(
    JSON.stringify(
      {
        budget: { ...u, capRequests: b.capRequests, capBytes: b.capBytes, backfillAllowed: b.allows('backfill') },
        indexerRound: Number(getMeta(ctx.db, 'indexer_round') ?? 0),
        backfill: p,
        counts: counts(ctx),
      },
      null,
      2,
    ),
  );
  ctx.db.close();
}

const cmd = process.argv[2] ?? 'run';
if (cmd === 'run') await run();
else if (cmd === 'status') status();
else if (cmd === 'export' || cmd === 'publish') {
  const ctx = makeContext();
  await exportAndMaybePublish(ctx, cmd === 'publish');
  ctx.db.close();
} else if (cmd === 'collections-list') {
  // Read Statto's top 1000 now and rewrite the server's list of collections, instead of waiting for the week.
  const ctx = makeContext();
  const ok = await refreshCollectionList(ctx, true);
  ctx.db.close();
  if (!ok) process.exitCode = 1;
} else if (cmd === 'names') {
  // Check the NFD names of every address the site shows now, instead of waiting for the refresher.
  const ctx = makeContext();
  await refreshNfdNames(ctx, true, Infinity);
  ctx.db.close();
} else if (cmd === 'holders') {
  // Read the largest accounts and the consensus now, instead of waiting for the refresher.
  const ctx = makeContext();
  await refreshHolders(ctx, true);
  ctx.db.close();
} else if (cmd === 'activity') {
  // Look now at when each large account on an ordinary key last signed, instead of waiting for the refresher.
  const ctx = makeContext();
  await refreshActivity(ctx);
  ctx.db.close();
} else if (cmd === 'rebuild') {
  // Read back from the chain the daily history SPQR did not keep (src/jobs/rebuild.ts); OUT keeps a copy of the rows.
  const ctx = makeContext();
  const stop = () => (ctx.stopping.stopped = true);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const rows = await rebuild(ctx);
  if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(rows));
  ctx.db.close();
} else if (cmd === 'load-metrics') {
  // Add rebuilt rows made on another machine (the JSON `rebuild OUT` writes).
  const ctx = makeContext();
  const rows = JSON.parse(readFileSync(process.argv[3]!, 'utf8')) as RebuiltRow[];
  saveRebuilt(ctx.db, rows.filter((r) => /^[a-z]+:rebuilt$/.test(r.metric) && /^\d{4}-\d{2}-\d{2}$/.test(r.day) && Number.isFinite(r.value)));
  log.info('metrics loaded', { rows: rows.length });
  ctx.db.close();
} else if (cmd === 'network') {
  // Read the transactions per day still missing now, instead of waiting for the refresher.
  const ctx = makeContext();
  await refreshNetworkDays(ctx, Infinity);
  ctx.db.close();
} else if (cmd === 'ranges') {
  const ctx = makeContext();
  console.log(JSON.stringify(rangesFile(ctx)));
  ctx.db.close();
} else if (cmd === 'fetch') {
  const [rangesPath, out, mb] = process.argv.slice(3);
  if (!rangesPath || !out) {
    console.error('usage: main.js fetch RANGES.json OUT.jsonl.gz [MB]');
    process.exit(2);
  }
  const ctx = makeContext();
  const stop = () => (ctx.stopping.stopped = true);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const ranges = JSON.parse(readFileSync(rangesPath, 'utf8')) as RangesFile;
  const r = await fetchHandoff(ctx, ranges, out, Number(mb ?? DEFAULT_HANDOFF_MB(ctx.cfg)) * 1e6);
  log.info('handoff: fetched', { ...r, MB: Math.round(r.bytes / 1e6), out });
  ctx.db.close();
} else if (cmd === 'ingest') {
  const file = process.argv[3];
  if (!file) {
    console.error('usage: main.js ingest FILE.jsonl.gz');
    process.exit(2);
  }
  const ctx = makeContext();
  const r = await ingestHandoff(ctx.db, file);
  const p = backfillProgress(ctx.db, ctx.streams, ctx.cfg);
  log.info('handoff: ingested', { ...r, backfill: `${p.percent.toFixed(1)}%`, ...Object.fromEntries(p.streams.map((x) => [x.stream, `${x.percent.toFixed(1)}%`])) });
  ctx.db.close();
} else {
  console.error('usage: main.js run|status|export|publish|names|holders|activity|network|rebuild|load-metrics|ranges|fetch|ingest');
  process.exit(2);
}
