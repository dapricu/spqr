import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTimeseries, buildWeekly, dayRange, exportAll, weekStart, DATA_FILES } from '../src/export/exporter.js';
import { ingestPage, openDb, setMeta } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import type { IndexerTxn } from '../src/detect/index.js';

const fixture = (name: string): IndexerTxn =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).transaction;

describe('dates', () => {
  it('weeks start on Monday UTC', () => {
    expect(weekStart('2026-12-12')).toBe('2026-12-07'); // Saturday
    expect(weekStart('2026-12-07')).toBe('2026-12-07'); // Monday
    expect(weekStart('2026-12-13')).toBe('2026-12-07'); // Sunday
  });
  it('day ranges are inclusive', () => {
    expect(dayRange('2026-08-30', '2026-09-02')).toEqual(['2026-08-30', '2026-08-31', '2026-09-01', '2026-09-02']);
  });
});

describe('concentration', () => {
  it('counts senders and the share of the top 10', async () => {
    const { concentration } = await import('../src/export/exporter.js');
    const db = openDb(':memory:');
    const ins = db.prepare("INSERT INTO txn_counts(day, sender, kind, txns) VALUES (?, ?, 'native', ?)");
    ins.run('2026-12-10', 'BOT', 900);
    for (let i = 0; i < 20; i++) ins.run('2026-12-11', `USER${i}`, 5);
    const c = concentration(db, '2026-12-07', '2026-12-13');
    expect(c.senders).toBe(21);
    expect(c.top_sender_share_pct).toBe(90);
    expect(c.top10_share_pct).toBe(94.5); // 900 + 9×5 of 1000
    expect(concentration(db, '2026-01-01', '2026-01-02')).toEqual({ senders: 0, top10_share_pct: null, top_sender_share_pct: null });
  });
});

describe('exports', () => {
  function seeded() {
    const db = openDb(':memory:');
    ingestPage(db, ['mainnet-native', 'mainnet-rekeyed'].map(fixture));
    return db;
  }

  it('timeseries is cumulative from the activation day', () => {
    const t = buildTimeseries(seeded(), '2026-12-12');
    expect(t.days[0]!.day).toBe('2026-08-22');
    expect(t.days[0]).toMatchObject({ native: 1, rekeyed: 0, pq_txns: { native: 1 } });
    const last = t.days[t.days.length - 1]!;
    expect(last).toMatchObject({ day: '2026-12-12', native: 1, rekeyed: 1 });
    expect(t.first_rekeyed_day).not.toBeNull();
  });

  it('weekly has 12 Monday-based weeks, last one incomplete', () => {
    const w = buildWeekly(seeded(), '2026-12-12');
    expect(w).toHaveLength(12);
    expect(w[11]).toMatchObject({ week_start: '2026-12-07', complete: false });
    expect(w[0]!.week_start).toBe('2026-09-21');
  });

  it('writes every data file with generated_at and data_round', () => {
    const db = seeded();
    setMeta(db, 'follower_cursor_pqsig', 67_817_000);
    setMeta(db, 'follower_start_pqsig', 67_816_000);
    setMeta(db, 'supply_total_microalgos', 10_000_000_000_000_000);
    const out = mkdtempSync(join(tmpdir(), 'aqr-'));
    const cfg = { ...loadConfig(), outDir: out };
    exportAll(db, cfg, ['pqsig'], Date.parse('2026-12-12T12:00:00Z'));
    for (const f of DATA_FILES) {
      const j = JSON.parse(readFileSync(join(out, f), 'utf8'));
      if (f === 'wallets.json' || f === 'roadmap.json') continue; // hand-maintained, copied as-is
      expect(j).toMatchObject({ data_round: 67_817_000, partial: true });
      expect(typeof j.generated_at).toBe('string');
    }
    const s = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    expect(s.accounts).toMatchObject({ falcon_total: 2, native: 1, rekeyed: 1 });
    expect(s.pq_txns.total).toBe(2);
    expect(s.backfill.percent).toBe(0);
  });
});
