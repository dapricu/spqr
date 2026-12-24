import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { activeByDay, buildHistory, dense, lastDays, METRICS, points, recordMetrics, statusCounts } from '../src/metrics.js';

describe('time windows', () => {
  it('the last N days are N whole UTC days, today left out', () => {
    expect(lastDays(Date.parse('2026-12-16T09:00:00Z'), 7)).toEqual({ from: '2026-12-09', to: '2026-12-15' });
  });
});

describe('history', () => {
  it('is stored as a first day and one value a day, gaps as null', () => {
    const d = dense([['2026-12-10', 1.23456], ['2026-12-12', 3]], 2);
    expect(d).toEqual({ from: '2026-12-10', values: [1.23, null, 3] });
    expect(points(d)).toEqual([['2026-12-10', 1.23], ['2026-12-12', 3]]);
  });
  it('counts the items with a status on each day, from their changes', () => {
    const changes = [
      { id: 1, day: '2026-12-12', status: 'exposed' },
      { id: 2, day: '2026-12-12', status: 'ready' },
      { id: 1, day: '2026-12-14', status: 'ready' },
      { id: 2, day: '2026-12-15', status: 'exposed' },
    ];
    expect(statusCounts(changes, 'ready', '2026-12-16')).toEqual([['2026-12-12', 1], ['2026-12-13', 1], ['2026-12-14', 2], ['2026-12-15', 1], ['2026-12-16', 1]]);
  });
  it('counts the accounts that signed in the 30 days up to each day', () => {
    const rows = [{ day: '2026-11-01', sender: 'A' }, { day: '2026-11-20', sender: 'A' }, { day: '2026-11-20', sender: 'B' }, { day: '2026-12-01', sender: 'C' }];
    const p = new Map(activeByDay(rows, '2026-11-25', '2026-12-21'));
    expect(p.get('2026-11-25')).toBe(2); // A and B
    expect(p.get('2026-12-01')).toBe(3);
    expect(p.get('2026-12-19')).toBe(3); // 20 Nov is the 30th day back
    expect(p.get('2026-12-20')).toBe(1); // only C
  });
  it('gives every figure its name, unit and definition, and keeps the stored ones', () => {
    const db = openDb(':memory:');
    recordMetrics(db, '2026-12-16', { large: 0.4, value: null });
    const h = buildHistory(db, Date.parse('2026-12-16T12:00:00Z'), '2026-12-14');
    expect(Object.keys(h)).toEqual(Object.keys(METRICS));
    expect(h.large).toMatchObject({ label: 'Large holders on post-quantum keys', unit: 'pct', from: '2026-12-16', values: [0.4] });
    expect(h.value).toMatchObject({ from: null, values: [] });
    expect(h.accounts).toMatchObject({ from: '2026-12-14', values: [0, 0, 0] });
  });
});
