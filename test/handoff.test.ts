import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { getRanges, openDb, type ClassifiedPage } from '../src/db.js';
import { ingestHandoff, missingNewestFirst, type HandoffWindow } from '../src/jobs/handoff.js';
import { commitWindow, cutPages, fetchWindow } from '../src/jobs/scan.js';
import { BudgetSpentError } from '../src/net/budget.js';
import type { NodelyClient } from '../src/net/client.js';
import type { IndexerTxn, PqObservation } from '../src/detect/index.js';

const SENDER = 'A'.repeat(58);
const obs = (round: number, i: number): PqObservation => ({
  txid: `T${round}-${i}`,
  round,
  time: 1_790_000_000 + round,
  sender: SENDER,
  authorizer: SENDER,
  scheme: 'f1',
  family: 'falcon',
  kind: 'native',
  senderIsAuthorizer: true,
  rekeyTo: null,
});
const page = (rounds: number[]): ClassifiedPage => ({ obs: rounds.map(obs), times: [[rounds[0]!, 1_790_000_000 + rounds[0]!]], seen: rounds.length });
const total = (db: ReturnType<typeof openDb>) => (db.prepare('SELECT COALESCE(SUM(txns),0) AS n FROM txn_counts').get() as { n: number }).n;

describe('history hand-off', () => {
  it('missing history is listed newest first and stops before live following', () => {
    expect(missingNewestFirst({ start: 100, followerStart: 1000, ranges: [{ start: 100, end: 199 }, { start: 500, end: 599 }] })).toEqual([
      { start: 600, end: 999 },
      { start: 200, end: 499 },
    ]);
    expect(missingNewestFirst({ start: 100, followerStart: null, ranges: [] })).toEqual([]);
  });

  it('a window that reaches the database twice is counted once, overlaps included', () => {
    const db = openDb(':memory:');
    commitWindow(db, 'pqsig', 100, 199, [page([110, 150, 190])], 'backfill', 0);
    expect(total(db)).toBe(3);
    commitWindow(db, 'pqsig', 100, 199, [page([110, 150, 190])], 'handoff', 0);
    expect(total(db)).toBe(3);
    // Overlapping window: only rounds 200-299 are new.
    commitWindow(db, 'pqsig', 150, 299, [page([150, 190, 250, 290])], 'handoff', 0);
    expect(total(db)).toBe(5);
    expect(getRanges(db, 'pqsig')).toEqual([{ start: 100, end: 299 }]);
  });

  it('ingests a gzipped hand-off file, and the same file again adds nothing', async () => {
    const db = openDb(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'aqr-handoff-'));
    const file = join(dir, 'h.jsonl.gz');
    const windows: HandoffWindow[] = [
      { stream: 'lsig', min: 1000, max: 1999, pages: [page([1500])] },
      { stream: 'pqsig', min: 2000, max: 2999, pages: [page([2100, 2200])] },
    ];
    writeFileSync(file, gzipSync(windows.map((w) => JSON.stringify(w)).join('\n') + '\n'));
    expect(await ingestHandoff(db, file)).toMatchObject({ windows: 2, rounds: 2000, newTxns: 3 });
    expect(await ingestHandoff(db, file)).toMatchObject({ windows: 2, newTxns: 0 });
    expect(total(db)).toBe(3);
  });
});

describe('dense windows are taken in pieces', () => {
  const base = JSON.parse(readFileSync(new URL('./fixtures/mainnet-native.json', import.meta.url), 'utf8')).transaction as IndexerTxn;
  const txn = (round: number, i: number): IndexerTxn => ({ ...base, id: `X${round}-${i}`, 'confirmed-round': round });
  // Pages of 3 transactions in round order: round 10 spills over from page 1 to page 2.
  const pages = [
    [txn(8, 0), txn(10, 0), txn(10, 1)],
    [txn(10, 2), txn(12, 0), txn(13, 0)],
    [txn(15, 0), txn(18, 0), txn(19, 0)],
  ];
  const stub = (failAt: number | null) => {
    let calls = 0;
    return {
      budget: { current: () => ({ bytes: calls * 1000 }) },
      get: async () => {
        if (failAt !== null && calls === failAt) throw new BudgetSpentError('backfill');
        const p = pages[calls++];
        return { 'current-round': 99, transactions: p ?? [], 'next-token': p ? `t${calls}` : undefined };
      },
    } as unknown as NodelyClient;
  };
  const rounds = (f: { classified: ClassifiedPage[] }) => f.classified.flatMap((p) => p.obs.map((o) => o.round));

  it('keeps only whole rounds', () => {
    expect(cutPages([page([8, 10]), page([10, 12])], 9).flatMap((p) => p.obs.map((o) => o.round))).toEqual([8]);
  });

  it('a page limit ends the window at the last complete round', async () => {
    const f = await fetchWindow(stub(null), 'pqsig', 1, 50, 'backfill', { maxPages: 2 });
    expect(f).toMatchObject({ max: 12, cut: 'pages' });
    expect(rounds(f)).toEqual([8, 10, 10, 10, 12]);
  });

  it('a spent budget keeps the complete rounds when asked, and throws otherwise', async () => {
    const f = await fetchWindow(stub(2), 'pqsig', 1, 50, 'backfill', { keepPartial: true });
    expect(f).toMatchObject({ max: 12, cut: 'budget' });
    expect(rounds(f)).toEqual([8, 10, 10, 10, 12]);
    await expect(fetchWindow(stub(2), 'pqsig', 1, 50, 'backfill')).rejects.toBeInstanceOf(BudgetSpentError);
    // Nothing complete yet: still an error.
    await expect(fetchWindow(stub(0), 'pqsig', 1, 50, 'backfill', { keepPartial: true })).rejects.toBeInstanceOf(BudgetSpentError);
  });

  it('a window that ends normally covers all of it', async () => {
    const f = await fetchWindow(stub(null), 'pqsig', 1, 50, 'backfill', { maxPages: 10 });
    expect(f.max).toBe(50);
    expect(f.cut).toBeUndefined();
    expect(rounds(f)).toHaveLength(9);
  });
});
