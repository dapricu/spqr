import { describe, expect, it } from 'vitest';
import { assetStatus, roleStatus, type AddressFacts } from '../src/roles.js';

const base = (p: Partial<AddressFacts>): AddressFacts => ({ address: 'A', exists: true, isFalcon: false, offCurve: false, ...p });

describe('role status', () => {
  it('empty when the role is not set', () => {
    expect(roleStatus(null, undefined).status).toBe('empty');
  });
  it('Falcon key, or rekeyed to one', () => {
    expect(roleStatus('A', base({ isFalcon: true, sigType: 'pqsig', offCurve: true })).status).toBe('falcon');
    expect(roleStatus('A', base({ authAddr: 'F', sigType: 'pqsig', auth: base({ address: 'F', isFalcon: true }) })).status).toBe('falcon');
  });
  it('Ed25519 key or multisig, directly or via rekey', () => {
    expect(roleStatus('A', base({ sigType: 'sig' })).status).toBe('ed25519');
    expect(roleStatus('A', base({ sigType: 'msig' })).detail).toMatch(/multisig/);
    expect(roleStatus('A', base({ authAddr: 'B', sigType: 'msig' })).status).toBe('ed25519');
    expect(roleStatus('A', base({ authAddr: 'B', auth: base({ address: 'B', sigType: 'sig' }) })).status).toBe('ed25519');
  });
  it('contract only when proven', () => {
    expect(roleStatus('A', base({ appId: 123 })).status).toBe('contract');
    expect(roleStatus('A', base({ sigType: 'lsig' })).status).toBe('contract');
    expect(roleStatus('A', base({ offCurve: true })).status).toBe('unknown');
    expect(roleStatus('A', base({})).status).toBe('unknown');
    expect(roleStatus('A', base({ exists: false })).detail).toMatch(/never signed/);
  });
  it('rekeyed to a key that never signed: not on Falcon when that address is on the Ed25519 curve', () => {
    const onCurve = roleStatus('A', base({ authAddr: 'K', auth: base({ address: 'K', exists: false }) }));
    expect(onCurve.status).toBe('ed25519');
    expect(onCurve.detail).toMatch(/never signed.*a post-quantum key never is, so it is not on one/);
    // Off the curve it could be an unused Falcon key: still unknown.
    expect(roleStatus('A', base({ authAddr: 'K', auth: base({ address: 'K', exists: false, offCurve: true }) })).status).toBe('unknown');
    // An address that never signed for itself may be an application account: still unknown.
    expect(roleStatus('A', base({})).status).toBe('unknown');
  });
});

describe('asset status', () => {
  it('follows the spec categories', () => {
    expect(assetStatus({ manager: 'falcon', reserve: 'empty', freeze: 'empty', clawback: 'falcon' })).toBe('ready');
    expect(assetStatus({ manager: 'empty', reserve: 'empty', freeze: 'empty', clawback: 'empty' })).toBe('ready');
    expect(assetStatus({ manager: 'falcon', reserve: 'ed25519', freeze: 'empty', clawback: 'empty' })).toBe('partial');
    expect(assetStatus({ manager: 'ed25519', reserve: 'empty', freeze: 'ed25519', clawback: 'contract' })).toBe('exposed');
    expect(assetStatus({ manager: 'contract', reserve: 'contract', freeze: 'empty', clawback: 'empty' })).toBe('check_contract');
    expect(assetStatus({ manager: 'unknown', reserve: 'contract', freeze: 'empty', clawback: 'empty' })).toBe('unknown');
  });
});
