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

  it('writes every data file with generated_at and data_round', async () => {
    const db = seeded();
    setMeta(db, 'follower_cursor_pqsig', 67_817_000);
    setMeta(db, 'follower_start_pqsig', 67_816_000);
    const out = mkdtempSync(join(tmpdir(), 'aqr-'));
    const cfg = { ...loadConfig(), outDir: out };
    await exportAll(db, cfg, ['pqsig'], Date.parse('2026-12-12T12:00:00Z'));
    for (const f of DATA_FILES) {
      const j = JSON.parse(readFileSync(join(out, f), 'utf8'));
      if (f === 'wallets.json' || f === 'roadmap.json') continue; // hand-maintained, copied as-is
      expect(j).toMatchObject({ data_round: 67_817_000, partial: true });
      expect(typeof j.generated_at).toBe('string');
    }
    const s = JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8'));
    expect(s.accounts).toMatchObject({ falcon_total: 2, native: 1, rekeyed: 1 });
    expect(s.pq_txns.total).toBe(2);
    expect(s.algo.total_supply_microalgos).toBe(10_000_000_000_000_000); // 10 billion ALGO
    expect(s.backfill.percent).toBe(0);
  });
});

describe('new Falcon accounts per day', () => {
  it('counts each day and lists the largest first, rekeyed_pending as rekeyed, reverted left out', async () => {
    const { buildNewAccounts } = await import('../src/export/exporter.js');
    const db = openDb(':memory:');
    const ins = db.prepare('INSERT INTO accounts(address, kind, first_round, first_day, state_round, microalgos) VALUES (?, ?, 1, ?, 1, ?)');
    ins.run('SMALL', 'native', '2026-12-14', 5_000_000);
    ins.run('WHALE', 'rekeyed_pending', '2026-12-14', 900_000_000_000);
    ins.run('NOBAL', 'native', '2026-12-14', null);
    ins.run('GONE', 'reverted', '2026-12-14', 1_000_000_000_000);
    ins.run('OLD', 'native', '2026-12-01', 7);
    ins.run('TODAY', 'logicsig', '2026-12-15', 1);
    const days = buildNewAccounts(db, '2026-12-15', 3);
    expect(days.map((d) => [d.day, d.count])).toEqual([['2026-12-13', 0], ['2026-12-14', 3], ['2026-12-15', 1]]);
    expect(days[1]!.top.map((t) => [t.address, t.kind])).toEqual([['WHALE', 'rekeyed'], ['SMALL', 'native'], ['NOBAL', 'native']]);
  });
});

describe('the weekly change', () => {
  it('never starts from a day whose snapshot was incomplete', async () => {
    const { buildSummary } = await import('../src/export/exporter.js');
    const db = openDb(':memory:');
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-12', 19);
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-15', 60);
    db.prepare("INSERT INTO accounts(address, kind, first_round, state_round, microalgos) VALUES ('A', 'native', 1, 1, 70)").run();
    const delta = (iso: string) => buildSummary(db, undefined, undefined, 0, Date.parse(iso)).algo.week_delta_microalgos;
    expect(delta('2026-12-19T12:00:00Z')).toBeNull(); // only 12 Dec is a week back
    expect(delta('2026-12-22T12:00:00Z')).toBe(10);
  });
});

describe('new exports', () => {
  it('CSV quotes only what needs quoting', async () => {
    const { toCsv } = await import('../src/export/exporter.js');
    expect(toCsv(['a', 'b'], [[1, 'x,y'], [null, 'say "hi"']])).toBe('a,b\r\n1,"x,y"\r\n,"say ""hi"""\r\n');
  });

  it('SPQR index history and ALGO concentration', async () => {
    const { buildIndexHistory, algoConcentration } = await import('../src/export/exporter.js');
    const db = openDb(':memory:');
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-15', 1e14);
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-16', 2e14);
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-14', 5); // the history was not complete yet: skipped
    expect(buildIndexHistory(db)).toEqual([
      { day: '2026-12-15', share_pct: 1, protected_microalgos: 1e14 },
      { day: '2026-12-16', share_pct: 2, protected_microalgos: 2e14 },
    ]);
    const ins = db.prepare("INSERT INTO accounts(address, kind, first_round, state_round, microalgos) VALUES (?, ?, 1, 1, ?)");
    ins.run('WHALE', 'native', 800);
    for (let i = 0; i < 20; i++) ins.run(`A${i}`, 'rekeyed', 10);
    ins.run('GONE', 'reverted', 100_000); // not protected
    expect(algoConcentration(db)).toEqual({ accounts_with_balance: 21, top_account_share_pct: 80, top10_share_pct: 89 });
  });

  it('records ASA status changes and exports since/history/recent changes', async () => {
    const { recordAssetStatus } = await import('../src/jobs/assets.js');
    const { assetsExport } = await import('../src/export/assets-export.js');
    const db = openDb(':memory:');
    db.prepare("INSERT INTO assets(asset_id, label, category) VALUES (7, 'Seven', 'defi')").run();
    for (const role of ['manager', 'reserve', 'freeze', 'clawback']) {
      db.prepare('INSERT INTO role_status(asset_id, role, address, status) VALUES (7, ?, NULL, ?)').run(role, 'empty');
    }
    const ed = { manager: 'ed25519', reserve: 'empty', freeze: 'empty', clawback: 'empty' } as const;
    const ok = { manager: 'empty', reserve: 'empty', freeze: 'empty', clawback: 'empty' } as const;
    expect(recordAssetStatus(db, 7, 'exposed', ed, 1, '2026-12-01')).toBe(true);
    expect(recordAssetStatus(db, 7, 'exposed', ed, 2, '2026-12-02')).toBe(false); // unchanged
    expect(recordAssetStatus(db, 7, 'ready', ok, 3, '2026-12-05')).toBe(true);
    const out = assetsExport(db);
    expect(out.assets[0]).toMatchObject({ status: 'ready', status_since: '2026-12-05', status_since_is_first_check: false });
    expect(out.assets[0]!.history).toEqual([
      { day: '2026-12-01', status: 'exposed', initial: true },
      { day: '2026-12-05', status: 'ready', initial: false },
    ]);
    expect(out.recent_changes).toEqual([{ asset_id: 7, label: 'Seven', day: '2026-12-05', from: 'exposed', to: 'ready' }]);
  });

  it('renders the social card as a 1200×630 PNG and escapes text', async () => {
    const { ogPng, ogSvg } = await import('../src/export/og.js');
    const f = { sharePct: 0.05, protectedAlgo: 5e6, falconAccounts: 900, pqTxns: 330_000, assetsReady: 1, assetsTracked: 30, dataRound: 1, day: '<12 Dec>', partial: true };
    expect(ogSvg(f)).toContain('&lt;12 Dec&gt;');
    const png = await ogPng(f);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(630);
  }, 20_000);
});

describe('the share page', () => {
  it('carries the day\'s card for link previews and keeps 30 days', async () => {
    const { writeSharePage } = await import('../src/export/exporter.js');
    const { readdirSync } = await import('node:fs');
    const out = mkdtempSync(join(tmpdir(), 'aqr-share-'));
    writeSharePage(out, 'https://spqr.lumirogue.com', '2026-11-01', new Uint8Array([1]), 0.5, new Date('2026-11-01T08:00:00Z'));
    writeSharePage(out, 'https://spqr.lumirogue.com', '2026-12-23', new Uint8Array([1, 2]), 0.6187, new Date('2026-12-23T08:00:00Z'));
    const html = readFileSync(join(out, 'share', '2026-12-23.html'), 'utf8');
    expect(html).toContain('<meta property="og:image" content="https://spqr.lumirogue.com/data/share/2026-12-23.png">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain('SPQR, 23 Dec 2026: 0.62% of all ALGO on post-quantum keys');
    expect(html).toContain('url=https://spqr.lumirogue.com/');
    expect(readdirSync(join(out, 'share')).sort()).toEqual(['2026-12-23.html', '2026-12-23.png']); // 1 Nov is over 30 days old
  });
});
