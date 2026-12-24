import { describe, expect, it } from 'vitest';
import { applyAuth, applyObservation, pendingAccount, type PqObservation } from '../src/detect/index.js';

const FALCON_A = 'FALCON_A';
const FALCON_B = 'FALCON_B';
const ED = 'ED25519_ACCOUNT';
const OTHER = 'SOME_ED25519_KEY';
const known = new Set([FALCON_A, FALCON_B]);
const isFalcon = (a: string) => known.has(a);

function obs(p: Partial<PqObservation>): PqObservation {
  return {
    txid: 'T',
    round: 100,
    time: null,
    sender: FALCON_A,
    authorizer: FALCON_A,
    scheme: 'f1',
    family: 'falcon',
    kind: 'native',
    senderIsAuthorizer: true,
    rekeyTo: null,
    ...p,
  };
}

describe('account state', () => {
  it('a native signature makes a native account', () => {
    expect(applyObservation(undefined, obs({}), isFalcon)).toMatchObject({ kind: 'native', authPqAddr: FALCON_A, firstRound: 100 });
  });

  it('a rekeyed signature makes a rekeyed account', () => {
    const s = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon);
    expect(s).toMatchObject({ address: ED, kind: 'rekeyed', authPqAddr: FALCON_A });
  });

  it('rekeying away to a non-Falcon key reverts it', () => {
    const s = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false, rekeyTo: OTHER }), isFalcon);
    expect(s).toMatchObject({ kind: 'reverted', authPqAddr: null });
  });

  it('rekeying back to its own Ed25519 key reverts it', () => {
    const s = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false, rekeyTo: ED }), isFalcon);
    expect(s!.kind).toBe('reverted');
  });

  it('a native account rekeyed to another Falcon key is pending until that key signs', () => {
    let s = applyObservation(undefined, obs({ rekeyTo: FALCON_B }), isFalcon)!;
    expect(s).toMatchObject({ kind: 'rekeyed_pending', authPqAddr: FALCON_B });
    s = applyObservation(s, obs({ round: 200, authorizer: FALCON_B, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    expect(s).toMatchObject({ kind: 'rekeyed', authPqAddr: FALCON_B, lastPqRound: 200 });
  });

  it('older observations (backfill) do not override newer state', () => {
    let s = applyObservation(undefined, obs({ sender: ED, round: 500, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    s = applyAuth(s, OTHER, isFalcon, 600); // refresher: now rekeyed to a classical key
    expect(s.kind).toBe('reverted');
    s = applyObservation(s, obs({ sender: ED, round: 50, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    expect(s).toMatchObject({ kind: 'reverted', firstRound: 50, lastPqRound: 500 });
  });

  it('refresher: auth-addr decides the current kind', () => {
    const base = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    expect(applyAuth(base, FALCON_A, isFalcon, 200).kind).toBe('rekeyed');
    expect(applyAuth(base, FALCON_B, isFalcon, 200).kind).toBe('rekeyed_pending');
    expect(applyAuth(base, null, isFalcon, 200).kind).toBe('reverted');
    const native = applyObservation(undefined, obs({}), isFalcon)!;
    expect(applyAuth(native, null, isFalcon, 200).kind).toBe('native');
    expect(applyAuth(native, OTHER, isFalcon, 200).kind).toBe('reverted');
    expect(applyAuth(native, null, isFalcon, 50)).toBe(native); // stale read ignored
  });

  it('a reverted account can come back', () => {
    let s = pendingAccount(ED, FALCON_A, 10);
    s = applyAuth(s, null, isFalcon, 20);
    expect(s.kind).toBe('reverted');
    s = applyObservation(s, obs({ sender: ED, round: 30, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    expect(s.kind).toBe('rekeyed');
  });

  it('an authoriser that might still be a Falcon key leaves the state undecided', () => {
    const base = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false }), isFalcon)!;
    const maybe = (a: string) => a === 'OFF_CURVE_UNKNOWN';
    expect(applyAuth(base, 'OFF_CURVE_UNKNOWN', isFalcon, 200, maybe)).toBe(base);
    expect(applyAuth(base, OTHER, isFalcon, 200, maybe).kind).toBe('reverted'); // on-curve: an Ed25519 key
    const viaTxn = applyObservation(undefined, obs({ sender: ED, kind: 'rekeyed', senderIsAuthorizer: false, rekeyTo: 'OFF_CURVE_UNKNOWN' }), isFalcon, maybe);
    expect(viaTxn!.kind).toBe('rekeyed');
  });

  it('a Falcon LogicSig template account stays a LogicSig account', () => {
    const s = applyObservation(undefined, obs({ kind: 'lsig', scheme: 'lsig-f1' }), isFalcon)!;
    expect(s.kind).toBe('logicsig');
    expect(applyAuth(s, null, isFalcon, 200).kind).toBe('logicsig');
    expect(applyAuth(s, OTHER, isFalcon, 200).kind).toBe('reverted');
  });

  it('ML-DSA keys count like Falcon (AVM 14); classical salted keys do not', () => {
    expect(applyObservation(undefined, obs({ scheme: 'm6', family: 'ml-dsa' }), isFalcon)).toMatchObject({ kind: 'native', authPqAddr: FALCON_A });
    for (const scheme of ['k1', 'r1', 'ed']) expect(applyObservation(undefined, obs({ scheme, family: 'classical' }), isFalcon)).toBeUndefined();
    expect(applyObservation(undefined, obs({ scheme: 'ls', family: 'logicsig' }), isFalcon)).toBeUndefined();
  });
});
