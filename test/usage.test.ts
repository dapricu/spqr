import { describe, expect, it } from 'vitest';
import { openDb, type DB } from '../src/db.js';
import { buildSummary, buildWeekly } from '../src/export/exporter.js';
import { firstTimeSenders, networkDaily, networkShare, usageExport } from '../src/export/usage-export.js';
import { weekStart } from '../src/export/exporter.js';
import { lastBlockBefore, missingDays, refreshNetworkDays } from '../src/jobs/network.js';
import type { JobContext } from '../src/jobs/context.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const at = (iso: string) => Date.parse(iso) / 1000;

function txns(db: DB, rows: [string, string, string, number][]) {
  const ins = db.prepare('INSERT INTO txn_counts(day, sender, kind, txns) VALUES (?, ?, ?, ?)');
  for (const r of rows) ins.run(...r);
}
function counters(db: DB, rows: [string, number][]) {
  const ins = db.prepare('INSERT INTO network_days(day, last_round, counter) VALUES (?, 1, ?)');
  for (const r of rows) ins.run(...r);
}

describe('the last block of a day', () => {
  // A chain with a block every 3 seconds from 23:00, and 10 transactions in each.
  const start = at('2026-12-10T23:00:00Z');
  const header = async (round: number) => ({ round, ts: start + round * 3, counter: round * 10 });
  it('is the one just before midnight, never the one at it', async () => {
    expect((await lastBlockBefore(at('2026-12-11T00:00:00Z'), 0, 3000, header)).round).toBe(1199); // 1200 is 00:00:00
  });
  it('is the lower end when both ends are neighbours', async () => {
    expect((await lastBlockBefore(at('2026-12-11T00:00:00Z'), 1199, 1200, header)).round).toBe(1199);
  });
  it('is read for the days the follower has passed, and stored once', async () => {
    const db = openDb(':memory:');
    db.prepare('INSERT INTO round_times(round, ts) VALUES (?, ?)').run(0, start);
    db.prepare('INSERT INTO round_times(round, ts) VALUES (?, ?)').run(3000, start + 9000);
    let asked = 0;
    const ctx = {
      db,
      stopping: { stopped: false },
      client: { get: async (_s: string, path: string) => { asked++; const h = await header(Number(path.split('/').pop())); return { block: { ts: h.ts, tc: h.counter } }; } },
    } as unknown as JobContext;
    expect(await refreshNetworkDays(ctx, Infinity)).toBe(1); // only 10 Dec has both ends known
    expect(db.prepare('SELECT * FROM network_days').all()).toEqual([{ day: '2026-12-10', last_round: 1199, counter: 11990 }]);
    expect(asked).toBeLessThan(15);
  });
});

describe('days still to read', () => {
  it('whole days only, newest first, from the day before native Falcon', () => {
    const db = openDb(':memory:');
    counters(db, [['2026-12-15', 100]]);
    const d = missingDays(db, NOW);
    expect(d[0]).toBe('2026-12-14');
    expect(d[d.length - 1]).toBe('2026-08-21');
    expect(d).not.toContain('2026-12-16');
  });
});

describe('share of the network', () => {
  it('counts only days with both ends, and splits by kind', () => {
    const db = openDb(':memory:');
    counters(db, [['2026-12-07', 1000], ['2026-12-08', 2000], ['2026-12-10', 9000], ['2026-12-11', 10000]]);
    txns(db, [['2026-12-08', 'A', 'native', 30], ['2026-12-08', 'B', 'rekeyed', 20], ['2026-12-10', 'A', 'native', 500], ['2026-12-11', 'C', 'lsig', 10]]);
    expect(networkDaily(db).map((d) => [d.day, d.txns, d.pq])).toEqual([['2026-12-08', 1000, 50], ['2026-12-11', 1000, 10]]);
    const s = networkShare(db, '2026-12-07', '2026-12-13')!;
    expect(s).toMatchObject({ days: 2, txns: 2000, share_pct: 3 });
    expect(s.native_pct + s.rekeyed_pct + s.logicsig_pct).toBeCloseTo(s.share_pct);
    expect(networkShare(db, '2026-01-01', '2026-01-31')).toBeNull();
  });
  it('a past week waits for its seven days; the summary waits for its thirty', () => {
    const db = openDb(':memory:');
    const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);
    counters(db, Array.from({ length: 9 }, (_, i) => [day(9 - i), 1000 * (i + 1)] as [string, number])); // 7 to 15 Dec
    txns(db, [[day(1), 'A', 'native', 80], ['2026-12-16', 'A', 'native', 999]]);
    const w = buildWeekly(db, '2026-12-16');
    expect(w[10]!.network).toBeNull(); // 7 to 13 Dec: the 7th has no day before it
    expect(w[11]!.network).toMatchObject({ days: 2, share_pct: 4 }); // the 14th and 15th; today is left out
    const s = buildSummary(db, undefined, undefined, 0, NOW);
    expect(s.pq_txns.network_7_days).toMatchObject({ days: 7, txns: 7000 });
    expect(s.pq_txns.network_30_days).toBeNull();
  });
});

describe('accounts in use', () => {
  it('tells newcomers from the accounts that stayed', () => {
    const db = openDb(':memory:');
    const acc = db.prepare('INSERT INTO accounts(address, kind, first_round, first_day, state_round) VALUES (?, ?, 1, ?, 1)');
    acc.run('OLD_IN', 'native', '2026-09-01');
    acc.run('OLD_OUT', 'native', '2026-09-01');
    acc.run('MOVED_IN', 'rekeyed', '2026-09-01');
    acc.run('MOVED_NEVER', 'rekeyed_pending', '2026-09-01');
    acc.run('NEW', 'native', '2026-12-10');
    acc.run('LEFT', 'reverted', '2026-09-01');
    txns(db, [['2026-09-01', 'OLD_IN', 'native', 1], ['2026-12-12', 'OLD_IN', 'native', 1], ['2026-12-13', 'OLD_IN', 'native', 4], ['2026-09-01', 'OLD_OUT', 'native', 1],
      ['2026-12-11', 'MOVED_IN', 'rekeyed', 2], ['2026-12-10', 'NEW', 'native', 1], ['2026-12-10', 'LEFT', 'rekeyed', 1]]);
    expect(usageExport(db, NOW)).toEqual({
      window_days: 30, accounts: 5, active: 3,
      earlier: { all: { accounts: 4, still_signing: 2 }, moved: { accounts: 2, still_signing: 1 }, created: { accounts: 2, still_signing: 1 } },
    });
  });
  it('a sender is new only in the week of its first signature', () => {
    const db = openDb(':memory:');
    txns(db, [['2026-12-02', 'A', 'native', 1], ['2026-12-08', 'A', 'native', 1], ['2026-12-09', 'B', 'native', 1], ['2026-12-09', 'B', 'rekeyed', 1], ['2026-12-15', 'B', 'native', 1]]);
    expect([...firstTimeSenders(db, '2026-11-30', weekStart)]).toEqual([['2026-11-30', 1], ['2026-12-07', 1]]);
    const w = buildWeekly(db, '2026-12-16');
    expect(w.slice(-3).map((x) => [x.senders, x.first_time_senders])).toEqual([[1, 1], [2, 1], [1, 0]]);
  });
});
