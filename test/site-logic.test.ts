import { describe, expect, it } from 'vitest';
import { pageNumbers, pointsOf, readState, shareOfPeak, smooth, writeState } from '../site/src/logic.js';

describe('the site', () => {
  it('averages a daily series over the last 7 days, shorter at the start', () => {
    const pts = [1, 2, 3, 4, 5, 6, 7, 8].map((v, i) => ({ day: `d${i}`, value: v }));
    expect(smooth(pts).map((p) => p.value)).toEqual([1, 1.5, 2, 2.5, 3, 3.5, 4, 5]);
  });
  it('reads a stored series back, skipping days without a value', () => {
    expect(pointsOf({ from: '2026-12-30', values: [1, null, 3] })).toEqual([{ day: '2026-12-30', value: 1 }, { day: '2027-01-01', value: 3 }]);
    expect(pointsOf({ from: null, values: [] })).toEqual([]);
  });
  it('shows the first, last and neighbouring pages, with gaps', () => {
    expect(pageNumbers(0, 1)).toEqual([0]);
    expect(pageNumbers(0, 18)).toEqual([0, 1, null, 17]);
    expect(pageNumbers(9, 18)).toEqual([0, null, 8, 9, 10, null, 17]);
    expect(pageNumbers(17, 18)).toEqual([0, null, 16, 17]);
  });
  it('compares figures in different units as a share of their own peak', () => {
    expect(shareOfPeak([5, 10, 2.5])).toEqual([50, 100, 25]);
    expect(shareOfPeak([0, 0])).toEqual([0, 0]);
  });
  it('writes a shareable link and reads it back, ignoring what it does not know', () => {
    const known = (k: string) => ['accounts', 'active', 'network'].includes(k);
    const q = writeState({ figures: ['accounts', 'network'], days: 90, view: 'separate', smooth: false });
    expect(q).toBe('?f=accounts,network&d=90&v=sep&s=0');
    expect(readState(q, known)).toEqual({ figures: ['accounts', 'network'], days: 90, view: 'separate', smooth: false });
    expect(readState('?f=accounts,evil,accounts&d=45&trend=nope', known)).toEqual({ figures: ['accounts'] });
    expect(readState('?trend=active&d=30', known)).toEqual({ trend: 'active', days: 30 });
  });
});
