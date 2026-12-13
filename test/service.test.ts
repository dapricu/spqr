import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coveredCount, gaps, mergeRanges } from '../src/ranges.js';
import { addRange, getAccount, getRanges, ingestPage, openDb } from '../src/db.js';
import { Budget, BudgetSpentError, RateLimiter } from '../src/net/budget.js';
import { NodelyClient, QueryTimeoutError } from '../src/net/client.js';
import type { IndexerTxn } from '../src/detect/index.js';

const fixture = (name: string): IndexerTxn =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).transaction;

describe('ranges', () => {
  it('merges adjacent and overlapping ranges', () => {
    expect(mergeRanges([{ start: 10, end: 20 }, { start: 1, end: 5 }, { start: 6, end: 9 }, { start: 15, end: 30 }])).toEqual([{ start: 1, end: 30 }]);
    expect(mergeRanges([{ start: 1, end: 2 }, { start: 4, end: 5 }])).toHaveLength(2);
  });

  it('finds gaps oldest first and counts coverage', () => {
    const covered = [{ start: 100, end: 199 }, { start: 300, end: 399 }];
    expect(gaps(covered, 1, 500)).toEqual([{ start: 1, end: 99 }, { start: 200, end: 299 }, { start: 400, end: 500 }]);
    expect(gaps(covered, 150, 350)).toEqual([{ start: 200, end: 299 }]);
    expect(gaps(covered, 100, 199)).toEqual([]);
    expect(coveredCount(covered, 150, 350)).toBe(50 + 51);
  });

  it('persists merged ranges in SQLite', () => {
    const db = openDb(':memory:');
    addRange(db, 'pqsig', 10, 19);
    addRange(db, 'pqsig', 20, 29);
    addRange(db, 'pqsig', 40, 49);
    expect(getRanges(db, 'pqsig')).toEqual([{ start: 10, end: 29 }, { start: 40, end: 49 }]);
    expect(getRanges(db, 'lsig')).toEqual([]);
  });
});

describe('backfiller windows', () => {
  it('takes the oldest gap, Falcon signatures before LogicSigs, sized by the stream window', async () => {
    const { nextWindow } = await import('../src/jobs/backfiller.js');
    const { setMeta } = await import('../src/db.js');
    const { loadConfig } = await import('../src/config.js');
    const db = openDb(':memory:');
    const ctx = { cfg: { ...loadConfig(), startRound: 1000, lsigStartRound: 1000 }, db, client: null as never, streams: ['pqsig', 'lsig'] as const, stopping: { stopped: false } };
    const c = ctx as unknown as Parameters<typeof nextWindow>[0];
    expect(nextWindow(c)).toBeNull(); // follower not started yet
    setMeta(db, 'follower_start_pqsig', 100_000);
    setMeta(db, 'follower_start_lsig', 100_000);
    expect(nextWindow(c)).toEqual({ stream: 'pqsig', start: 1000, end: 20_999 });
    addRange(db, 'pqsig', 1000, 50_000);
    setMeta(db, 'backfill_window_pqsig', 1_000_000);
    expect(nextWindow(c)).toEqual({ stream: 'pqsig', start: 50_001, end: 99_999 });
    addRange(db, 'pqsig', 50_001, 99_999);
    expect(nextWindow(c)).toEqual({ stream: 'lsig', start: 1000, end: 2999 });
  });
});

describe('backfill progress', () => {
  const cfg = (bytesPerDay: number) => ({ startRound: 1, lsigStartRound: 1, bytesPerDay, safetyShare: 0.9 });

  it('ETA is limited by the daily byte budget, not only the scan rate', async () => {
    const { backfillProgress } = await import('../src/progress.js');
    const { setMeta, logScan } = await import('../src/db.js');
    const db = openDb(':memory:');
    setMeta(db, 'follower_start_pqsig', 1_000_001); // target: rounds 1..1,000,000
    addRange(db, 'pqsig', 1, 100_000);
    logScan(db, 'pqsig', 'backfill', 100_000, 200_000_000); // 2 kB per round, just now
    const fast = backfillProgress(db, ['pqsig'], cfg(1e15));
    expect(fast.percent).toBeCloseTo(10);
    // 900k rounds × 2 kB = 1.8 GB left; at 0.9 GB/day for backfill that is 2 days.
    const p = backfillProgress(db, ['pqsig'], cfg(1e9));
    expect(p.etaHours).toBeCloseTo(48, 0);
    expect(p.etaHours!).toBeGreaterThan(fast.etaHours!);
  });

  it('streams fill in order: the LogicSig ETA includes the time left on pqsig', async () => {
    const { backfillProgress } = await import('../src/progress.js');
    const { setMeta, logScan } = await import('../src/db.js');
    const db = openDb(':memory:');
    setMeta(db, 'follower_start_pqsig', 1_000_001);
    setMeta(db, 'follower_start_lsig', 1_000_001);
    addRange(db, 'pqsig', 1, 100_000);
    logScan(db, 'pqsig', 'backfill', 100_000, 200_000_000);
    const p = backfillProgress(db, ['pqsig', 'lsig'], cfg(1e9));
    const [pq, ls] = p.streams;
    expect(pq!.stream).toBe('pqsig');
    expect(ls!.etaHours!).toBeGreaterThan(pq!.etaHours!);
    expect(p.complete).toBe(false);
  });
});

describe('ingestion', () => {
  it('counts post-quantum transactions per day and derives account kinds', () => {
    const db = openDb(':memory:');
    const page = ['mainnet-native', 'mainnet-rekeyed', 'mainnet-ed25519', 'mainnet-lsig', 'mainnet-falcon-lsig'].map(fixture);
    expect(ingestPage(db, page)).toMatchObject({ seen: 5, newTxns: 3, newAccounts: 3 });
    expect(getAccount(db, 'PPF57PQNUKYUGNH7SENJFOJFFD7T2QFFCWDKAZ2TCPCURLS6QU7NRFNN7Y')).toMatchObject({ kind: 'native', firstRound: 64318882 });
    const rek = fixture('mainnet-rekeyed');
    expect(getAccount(db, rek.sender)).toMatchObject({ kind: 'rekeyed', authPqAddr: rek['auth-addr'] });
    expect(getAccount(db, fixture('mainnet-falcon-lsig').sender)).toMatchObject({ kind: 'logicsig', firstRound: 54015837 });
    const rows = db.prepare('SELECT day, kind, txns FROM txn_counts ORDER BY day').all();
    expect(rows).toContainEqual({ day: '2025-09-25', kind: 'lsig', txns: 1 });
    expect(rows).toContainEqual({ day: '2026-08-22', kind: 'native', txns: 1 });
    const auths = db.prepare('SELECT scheme FROM authorizers ORDER BY scheme').all();
    expect(auths).toEqual([{ scheme: 'f1' }, { scheme: 'f1' }, { scheme: 'lsig-f1' }]);
  });

  it('a window that fails halfway commits nothing, so it is never counted twice', async () => {
    const { scanWindow } = await import('../src/jobs/scan.js');
    const db = openDb(':memory:');
    let calls = 0;
    const flaky = {
      budget: { current: () => ({ bytes: 0 }) },
      async get() {
        calls++;
        if (calls === 1) return { 'current-round': 1, 'next-token': 'x', transactions: [fixture('mainnet-native')] };
        throw new Error('network down');
      },
    };
    let committed = false;
    await expect(scanWindow(flaky as never, db, 'pqsig', 64318800, 64318900, 'backfill', 'backfill', () => (committed = true))).rejects.toThrow();
    expect(committed).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM txn_counts').get()).toEqual({ n: 0 });
    expect(getRanges(db, 'pqsig')).toEqual([]);

    const ok = {
      budget: { current: () => ({ bytes: 0 }) },
      async get() {
        return { 'current-round': 1, transactions: [fixture('mainnet-native')] };
      },
    };
    await scanWindow(ok as never, db, 'pqsig', 64318800, 64318900, 'backfill', 'backfill', () => (committed = true));
    expect(committed).toBe(true);
    expect(db.prepare('SELECT SUM(txns) AS n FROM txn_counts').get()).toEqual({ n: 1 });
    expect(getRanges(db, 'pqsig')).toEqual([{ start: 64318800, end: 64318900 }]);
  });

  it('migrates a v0.1 database (one row per transaction) to daily counts', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const path = join(mkdtempSync(join(tmpdir(), 'aqr-')), 'old.sqlite');
    const old = new Database(path);
    old.exec(`CREATE TABLE pq_txns (txid TEXT PRIMARY KEY, round INTEGER, day TEXT, sender TEXT, authorizer TEXT, scheme TEXT, kind TEXT);
      INSERT INTO pq_txns VALUES ('a',1,'2026-12-01','S','S','f1','native'),('b',2,'2026-12-01','S','S','f1','native'),('c',3,'2026-12-02','T','X','f1','rekeyed');
      CREATE TABLE accounts (address TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('native','rekeyed','rekeyed_pending','reverted')), auth_pq_addr TEXT, first_round INTEGER NOT NULL, first_day TEXT, last_pq_round INTEGER, state_round INTEGER NOT NULL, microalgos INTEGER, balance_updated_at INTEGER, balance_round INTEGER);
      INSERT INTO accounts VALUES ('S','native','S',1,'2026-12-01',2,2,NULL,NULL,NULL);`);
    old.close();
    const db = openDb(path);
    expect(db.prepare('SELECT day, sender, kind, txns FROM txn_counts ORDER BY day').all()).toEqual([
      { day: '2026-12-01', sender: 'S', kind: 'native', txns: 2 },
      { day: '2026-12-02', sender: 'T', kind: 'rekeyed', txns: 1 },
    ]);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pq_txns'").get()).toBeUndefined();
    db.prepare("INSERT INTO accounts(address, kind, first_round, state_round) VALUES ('L', 'logicsig', 1, 1)").run(); // new CHECK accepts it
    expect(getAccount(db, 'S')).toMatchObject({ kind: 'native' });
  });
});

describe('budget', () => {
  const limits = { requestsPerDay: 1000, bytesPerDay: 1_000_000, safetyShare: 0.9 };

  it('stops every job at 90% of a limit and rolls over at 00:00 UTC', () => {
    let now = Date.parse('2026-12-12T12:00:00Z');
    const db = openDb(':memory:');
    const b = new Budget(db, limits, () => now);
    const ended: string[] = [];
    b.onRollover = (u) => ended.push(u.day);
    for (let i = 0; i < 899; i++) b.record('live', 10, 5);
    expect(b.allows('live')).toBe(true);
    b.record('live', 10, 5);
    expect(b.allows('live')).toBe(false); // 900 = 90% of 1000 requests
    now = Date.parse('2026-12-13T00:00:01Z');
    expect(b.allows('live')).toBe(true);
    expect(ended).toEqual(['2026-12-12']);
    expect(b.current()).toMatchObject({ day: '2026-12-13', requests: 0 });
  });

  it('keeps a reserve for live work; backfill only spends what is left', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const db = openDb(':memory:');
    const b = new Budget(db, limits, () => now);
    expect(b.allows('backfill')).toBe(true);
    // Live used 300 kB in 12 h → projects another 300 kB, plus a 5% floor.
    b.record('live', 300_000, 100_000);
    expect(b.allows('live')).toBe(true);
    expect(b.allows('backfill')).toBe(true); // 300k + 300k + 45k < 900k
    b.record('backfill', 260_000, 100_000);
    expect(b.allows('backfill')).toBe(false); // 560k + 345k ≥ 900k
    expect(b.allows('live')).toBe(true);
    // Projected total now exceeds the cap even with backfill paused: the follower slows down.
    expect(b.liveOverProjected()).toBe(true);
  });

  it('does not slow the follower while the projection fits', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const b = new Budget(openDb(':memory:'), limits, () => now);
    b.record('live', 300_000, 100_000);
    expect(b.liveOverProjected()).toBe(false);
  });

  it('throws instead of waiting for the next day when failFast is set (hand-off runs)', async () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const b = new Budget(openDb(':memory:'), limits, () => now);
    b.record('backfill', 900_000, 300_000);
    b.failFast = true;
    await expect(b.waitFor('backfill')).rejects.toBeInstanceOf(BudgetSpentError);
    await expect(b.waitFor('live')).rejects.toBeInstanceOf(BudgetSpentError);
  });

  it('records usage in SQLite so a restart keeps counting', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const db = openDb(':memory:');
    new Budget(db, limits, () => now).record('backfill', 1234, 600);
    const again = new Budget(db, limits, () => now);
    expect(again.current()).toMatchObject({ requests: 1, bytes: 1234, wire_bytes: 600, backfill_requests: 1 });
  });

  it('rate limiter spaces requests', async () => {
    const rl = new RateLimiter(20);
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) await rl.acquire();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
  });
});

describe('NodelyClient', () => {
  let server: Server;
  let base = '';
  const hits: Record<string, number> = {};

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? '';
      hits[path] = (hits[path] ?? 0) + 1;
      if (path.startsWith('/throttled') && hits[path] === 1) {
        res.writeHead(429, { 'retry-after': '0' });
        return res.end('slow down');
      }
      if (path.startsWith('/flaky') && hits[path]! < 3) {
        res.writeHead(503);
        return res.end('unavailable');
      }
      if (path.startsWith('/timeout')) {
        res.writeHead(500);
        return res.end('{"message":"ERROR: canceling statement due to statement timeout (SQLSTATE 57014)"}');
      }
      if (path.startsWith('/missing')) {
        res.writeHead(404);
        return res.end('{"message":"no"}');
      }
      const body = gzipSync(JSON.stringify({ ok: true, pad: 'x'.repeat(5000) }));
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });
  afterAll(() => server.close());

  function client() {
    const db = openDb(':memory:');
    const budget = new Budget(db, { requestsPerDay: 1000, bytesPerDay: 1e9, safetyShare: 0.9 });
    return new NodelyClient({ algodUrl: base, indexerUrl: base, maxAttempts: 4 }, new RateLimiter(100), budget);
  }

  it('decompresses gzip and counts wire and body bytes', async () => {
    const c = client();
    await expect(c.get('indexer', '/ok', {}, 'live')).resolves.toMatchObject({ ok: true });
    const u = c.budget.current();
    expect(u.requests).toBe(1);
    expect(u.bytes).toBeGreaterThan(5000);
    expect(u.wire_bytes).toBeLessThan(u.bytes);
  });

  it('honours HTTP 429 and retries', async () => {
    const c = client();
    await expect(c.get('indexer', '/throttled', {}, 'live')).resolves.toMatchObject({ ok: true });
    expect(c.budget.current()).toMatchObject({ requests: 2, throttled: 1 });
  });

  it('retries 5xx with backoff', async () => {
    const c = client();
    await expect(c.get('algod', '/flaky', {}, 'backfill')).resolves.toMatchObject({ ok: true });
    expect(c.budget.current()).toMatchObject({ requests: 3, errors: 2, backfill_requests: 3 });
  }, 15_000);

  it('turns an indexer statement timeout into QueryTimeoutError, and 404 into an error without retry', async () => {
    const c = client();
    await expect(c.get('indexer', '/timeout', {}, 'backfill')).rejects.toBeInstanceOf(QueryTimeoutError);
    await expect(c.get('indexer', '/missing', {}, 'live')).rejects.toThrow(/HTTP 404/);
    expect(c.budget.current().requests).toBe(2);
  });
});

describe('budget byte counting', () => {
  it('counts decompressed bytes by default, wire bytes when asked', () => {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const limits = { requestsPerDay: 1000, bytesPerDay: 1_000_000, safetyShare: 0.9 };
    const body = new Budget(openDb(':memory:'), limits, () => now);
    body.record('backfill', 3000, 1000);
    expect(body.current()).toMatchObject({ bytes: 3000, wire_bytes: 1000, backfill_bytes: 3000 });
    const wire = new Budget(openDb(':memory:'), { ...limits, countWireBytes: true }, () => now);
    wire.record('backfill', 3000, 1000);
    expect(wire.current()).toMatchObject({ bytes: 1000, wire_bytes: 1000, backfill_bytes: 1000 });
  });
});
