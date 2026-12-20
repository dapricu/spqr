import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { buildHistory } from '../src/metrics.js';
import { balanceDelta, endOfDayBalances, inWindow, keyregOnline, onlineByDay, saveRebuilt, statusOn, type IdxTxn } from '../src/jobs/rebuild.js';

const A = 'ACCOUNT';
const pay = (sender: string, receiver: string, amount: number, extra: Partial<IdxTxn> = {}): IdxTxn => ({
  sender, fee: 1000, 'tx-type': 'pay', 'payment-transaction': { amount, receiver }, ...extra,
});

describe('a past balance', () => {
  it('counts what a transaction moved, fees and inner transactions included', () => {
    expect(balanceDelta(pay(A, 'B', 5_000), A)).toBe(-6_000);
    expect(balanceDelta(pay('B', A, 5_000), A)).toBe(5_000);
    expect(balanceDelta(pay(A, A, 5_000), A)).toBe(-1_000); // to itself: only the fee
    // Closing out: the rest goes to the close-to address.
    const close = pay(A, 'B', 1_000, { 'closing-amount': 9_000, 'payment-transaction': { amount: 1_000, receiver: 'B', 'close-remainder-to': 'C' } });
    expect(balanceDelta(close, A)).toBe(-11_000);
    expect(balanceDelta(close, 'C')).toBe(9_000);
    // An app call that pays the account from inside: the payout counts, the app's fee is not the account's.
    const call: IdxTxn = { sender: 'D', fee: 2000, 'tx-type': 'appl', 'inner-txns': [pay('APP', A, 700, { fee: 0 })] };
    expect(balanceDelta(call, A)).toBe(700);
    expect(balanceDelta({ sender: A, fee: 2_000_000, 'tx-type': 'keyreg' }, A)).toBe(-2_000_000);
  });
  it('walks back from today to the end of each day', () => {
    // +50 on the 2nd, -15 on the 3rd, +7 today (the 4th, not in the list).
    const byDay = new Map([['2026-12-02', 50], ['2026-12-03', -15], ['2026-12-04', 7]]);
    expect(endOfDayBalances(142, byDay, ['2026-12-01', '2026-12-02', '2026-12-03'])).toEqual([100, 150, 135]);
  });
  it('knows when an account was online', () => {
    const reg = (on: boolean): IdxTxn => ({ sender: A, fee: 1000, 'tx-type': 'keyreg', 'keyreg-transaction': on ? { 'vote-participation-key': 'k' } : {} });
    expect(keyregOnline(reg(true), A)).toBe(true);
    expect(keyregOnline(reg(false), A)).toBe(false);
    expect(keyregOnline(pay(A, 'B', 1), A)).toBe(null);
    const ms = (d: string) => Date.parse(`${d}T10:00:00Z`);
    expect(onlineByDay(false, [{ ms: ms('2026-12-02'), on: true }, { ms: ms('2026-12-04'), on: false }], ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'])).toEqual([false, true, true, false]);
  });
  it('a key is Falcon only inside its window', () => {
    const w = { from: '2026-11-10', until: '2026-12-01' };
    expect([inWindow(w, '2026-11-09'), inWindow(w, '2026-11-10'), inWindow(w, '2026-12-01')]).toEqual([false, true, false]);
    expect(statusOn('falcon', { from: '2026-11-10', until: null }, '2026-11-01')).toBe('ed25519');
    expect(statusOn('ed25519', w, '2026-11-20')).toBe('falcon'); // went back to an ordinary key later
    expect(statusOn('empty', undefined, '2026-01-01')).toBe('empty');
    expect(statusOn('falcon', undefined, '2026-08-01')).toBe('ed25519'); // before native Falcon
  });
});

describe('the history with rebuilt days', () => {
  it('puts them before the days SPQR recorded, and says so', () => {
    const db = openDb(':memory:');
    saveRebuilt(db, [{ day: '2026-12-13', metric: 'algo:rebuilt', value: 50e6 }, { day: '2026-12-14', metric: 'algo:rebuilt', value: 55e6 }, { day: '2026-12-15', metric: 'algo:rebuilt', value: 58e6 }]);
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-15', 60e12);
    db.prepare('INSERT INTO daily_snapshot(day, protected_microalgos) VALUES (?, ?)').run('2026-12-16', 61e12);
    const h = buildHistory(db, Date.parse('2026-12-16T12:00:00Z'), '2026-12-13');
    // The rebuilt 15 Dec (end of the day) wins over the one recorded during it; the recorded days follow.
    expect(h.algo).toMatchObject({ from: '2026-12-13', values: [50e6, 55e6, 58e6, 61e6] });
    expect(h.algo.def).toContain('Days before 16 Dec 2026 are rebuilt from the chain');
    expect(h.index.values[3]).toBeCloseTo(0.61);
  });
});
