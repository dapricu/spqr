import { describe, expect, it } from 'vitest';
import { ANYONE, contractVerdict, parseTeal, type ContractFacts } from '../src/contracts.js';
import { encodeAddress, ZERO_ADDRESS } from '../src/detect/index.js';
import { overallStatus, roleStatus, type RoleVerdict } from '../src/roles.js';
import { pactTokensFrom } from '../src/sources/pact.js';
import { mergeUniverse } from '../src/jobs/assets.js';
import { collectionStatus, type CollectionData } from '../src/jobs/collections.js';

const ADDR = encodeAddress(new Uint8Array(32).fill(7));
const ADDR2 = encodeAddress(new Uint8Array(32).fill(9));

describe('parseTeal', () => {
  const teal = [
    '#pragma version 8',
    'intcblock 0 1',
    `bytecblock 0x 0x${'07'.repeat(32)} 0x${'00'.repeat(32)} 0x151f7c75`,
    'txn Sender',
    'global CreatorAddress',
    '==',
    `addr ${ADDR2}`,
    'pushbytes 0x4c5c61ba // method selector',
    `pushbytes 0x${'ab'.repeat(40)}`,
    'ecdsa_pk_recover Secp256k1',
    'ed25519verify_bare',
  ].join('\n');
  const t = parseTeal(teal);
  it('finds 32-byte constants and addr lines as addresses, never the zero address or longer constants', () => {
    expect(t.addresses.sort()).toEqual([ADDR, ADDR2].sort());
    expect(t.addresses).not.toContain(ZERO_ADDRESS);
  });
  it('finds 4-byte constants as method selectors', () => {
    expect(t.selectors.sort()).toEqual(['151f7c75', '4c5c61ba']);
  });
  it('finds signature checks and creator reads', () => {
    expect(t.sigOps.sort()).toEqual(['ecdsa_pk_recover', 'ed25519verify_bare']);
    expect(t.usesCreator).toBe(true);
    expect(parseTeal('ed25519verify_bare').sigOps).toEqual(['ed25519verify_bare']);
  });
});

describe('contract verdict', () => {
  const base: ContractFacts = {
    kind: 'app', key: 'app:5', appId: 5, address: 'APP', hash: 'h1', creator: ADDR, sigOps: [], named: [], usesCreator: false,
    replaceableBy: [], anyone: false, simulated: true,
  };
  const keys: Record<string, RoleVerdict> = {
    [ADDR]: { status: 'ed25519', detail: 'signs with an Ed25519 key' },
    [ADDR2]: { status: 'falcon', detail: 'Falcon key' },
  };
  const of = (a: string) => keys[a] ?? { status: 'unknown', detail: '?' };

  it('an ordinary key that can replace or delete the program controls the role', () => {
    const v = contractVerdict({ ...base, replaceableBy: [{ address: ADDR, how: 'update' }, { address: ADDR, how: 'delete' }] }, of);
    expect(v.status).toBe('ed25519');
    expect(v.detail).toMatch(/replace and delete/);
  });
  it('anyone', () => {
    expect(contractVerdict({ ...base, anyone: true }, of).status).toBe('open');
    expect(ANYONE).toHaveLength(58);
  });
  it('never locked without a review; facts are listed for the reviewer', () => {
    const v = contractVerdict({ ...base, sigOps: ['ecdsa_pk_recover'], named: [ADDR], usesCreator: true }, of);
    expect(v.status).toBe('contract');
    expect(v.detail).toMatch(/ECDSA/);
    expect(v.detail).toMatch(/ordinary key/);
    expect(contractVerdict({ ...base, replaceableBy: [{ address: ADDR2, how: 'update' }] }, of).status).toBe('contract');
  });
  it('a review applies only to the program it reviewed', () => {
    const review = { key: 'app:5', hash: 'h1', status: 'locked' as const, detail: 'immutable, no admin', reviewed: '2026-12-12' };
    expect(contractVerdict(base, of, review).status).toBe('locked');
    expect(contractVerdict({ ...base, hash: 'h2' }, of, review).status).toBe('contract');
  });
  it('deleted applications and delegated LogicSigs', () => {
    expect(contractVerdict({ ...base, deleted: true, hash: null }, of).status).toBe('locked');
    expect(contractVerdict({ ...base, kind: 'lsig', delegatedBy: 'X' }, of).status).toBe('ed25519');
  });
  it('a contract verdict flows into the role', () => {
    const facts = { address: 'A', exists: true, isFalcon: false, offCurve: false, appId: 5, contract: { status: 'locked' as const, detail: 'reviewed' } };
    expect(roleStatus('A', facts)).toEqual({ status: 'locked', detail: 'application 5: reviewed' });
  });
});

describe('overall status with the new role statuses', () => {
  it('locked contracts and ARC-19 pointers do not block Ready', () => {
    expect(overallStatus(['falcon', 'locked', 'pointer', 'empty'])).toBe('ready');
  });
  it('anyone counts as exposed', () => {
    expect(overallStatus(['open', 'empty'])).toBe('exposed');
    expect(overallStatus(['open', 'falcon'])).toBe('partial');
  });
});

describe('Pact tokens', () => {
  it('verified, not liquidity tokens, not ALGO, no repeats', () => {
    const t = pactTokensFrom([
      { on_chain_id: '0', name: 'Algorand', unit_name: 'ALGO', is_verified: true, is_liquidity_token: false },
      { on_chain_id: '31566704', name: 'USDC', unit_name: 'USDC', is_verified: true, is_liquidity_token: false },
      { on_chain_id: '31566704', name: 'USDC', unit_name: 'USDC', is_verified: true, is_liquidity_token: false },
      { on_chain_id: '885102318', name: 'PACT LP', unit_name: 'PLP', is_verified: true, is_liquidity_token: true },
      { on_chain_id: '2751733', name: 'Realio', unit_name: 'RIO', is_verified: false, is_liquidity_token: false },
    ]);
    expect(t).toEqual([{ id: 31566704, name: 'USDC', unit: 'USDC' }]);
  });
  it('the config names and groups Pact tokens and adds its own', () => {
    const u = mergeUniverse(
      [{ id: 1, name: 'One', unit: 'ONE' }, { id: 2, name: '', unit: 'TWO' }],
      [{ id: 1, label: 'Curated one', category: 'defi' }, { id: 9, label: 'Extra', category: 'wrapped' }],
    );
    expect(u).toEqual([
      { id: 1, label: 'Curated one', category: 'defi', source: 'pact' },
      { id: 2, label: 'TWO', category: '', source: 'pact' },
      { id: 9, label: 'Extra', category: 'wrapped', source: 'curated' },
    ]);
  });
});

describe('collection status', () => {
  const j = (status: RoleVerdict['status']) => ({ status, detail: '', address: 'A' });
  const roles = (s: RoleVerdict['status']) => ({ manager: j(s), reserve: j('pointer'), freeze: j('empty'), clawback: j('empty') });
  it('creator wallets and NFT roles together', () => {
    const d: CollectionData = { wallets: [j('falcon')], samples: [{ asset_id: 1, name: 'x', unit: 'x', arc19: true, roles: roles('falcon') }] };
    expect(collectionStatus(d)).toBe('ready');
    expect(collectionStatus({ ...d, wallets: [j('falcon'), j('ed25519')] })).toBe('partial');
    expect(collectionStatus({ wallets: [j('ed25519')], samples: [] })).toBe('exposed');
    expect(collectionStatus({ wallets: [], samples: [] })).toBe('unknown');
  });
});
