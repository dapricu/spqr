/**
 * Version 2 ("hybrid") multisigs, as go-algorand #6861 designs them: weighted members of any scheme. SPQR counts one
 * as post-quantum only if its classical members cannot reach the threshold on their own (owner, 2026-12-24).
 * Synthetic transactions: random keys with the canonical salt; the indexer's v2 field names are guesses.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canonicalSalt,
  classifyTxn,
  decodeAddress,
  DetectionError,
  encodeAddress,
  isOffCurveAddress,
  multisigV2Address,
  multisigVerdict,
  sha512_256,
  type IndexerTxn,
} from '../src/detect/index.js';
import { ingestPage, openDb } from '../src/db.js';
import { buildTypeSplit } from '../src/export/exporter.js';

interface Member {
  scheme: string;
  pk: Buffer;
  salt: number;
  address: string;
  extraWeight: number;
}
const member = (scheme: string, extraWeight = 0): Member => {
  const pk = randomBytes(scheme === 'k1' || scheme === 'r1' ? 33 : 64);
  return { scheme, pk, extraWeight, ...canonicalSalt(scheme, pk) };
};

/** The lowest salt that puts the multisig's address off the Ed25519 curve, as algokit's `multisig salted new` does. */
function policyAddress(threshold: number, members: Member[]): { salt: number; address: string } {
  for (let salt = 0; salt < 256; salt++) {
    const address = multisigV2Address(salt, threshold, members);
    if (isOffCurveAddress(address)) return { salt, address };
  }
  throw new Error('no salt');
}

/** A payment from (or for) a version 2 multisig, signed by the members at `signers`. */
function msigTxn(threshold: number, members: Member[], signers: number[], opts: { sender?: string; delegated?: boolean } = {}): IndexerTxn {
  const { salt, address } = policyAddress(threshold, members);
  const msig = {
    version: 2,
    threshold,
    ...(salt ? { salt } : {}),
    subsignature: members.map((m, i) => ({
      'public-key': Buffer.from(decodeAddress(m.address)).toString('base64'),
      ...(m.extraWeight ? { 'extra-weight': m.extraWeight } : {}),
      ...(signers.includes(i) ? { pqsig: { scheme: m.scheme, 'public-key': m.pk.toString('base64'), ...(m.salt ? { salt: m.salt } : {}), signature: 'AA==' } } : {}),
    })),
  };
  const sender = opts.sender ?? address;
  return {
    id: `TX${randomBytes(4).toString('hex')}`,
    sender,
    'confirmed-round': 80_000_000,
    'round-time': Date.parse('2027-02-01T10:00:00Z') / 1000,
    ...(sender !== address ? { 'auth-addr': address } : {}),
    signature: opts.delegated ? { logicsig: { logic: 'AQ==', 'logic-multisig-signature': msig } } : { multisig: msig },
  };
}

describe('the rule', () => {
  const m = (weight: number, kind: 'pq' | 'classical' | 'unknown') => ({ weight, kind });
  it('post-quantum only when the classical members, unknown ones included, stay short of the threshold', () => {
    expect(multisigVerdict(2, [m(1, 'pq'), m(1, 'classical')])).toBe('ready'); // 2-of-2 hybrid
    expect(multisigVerdict(1, [m(1, 'pq'), m(1, 'classical')])).toBe('exposed'); // 1-of-2: the classical key signs alone
    expect(multisigVerdict(2, [m(1, 'pq'), m(1, 'pq'), m(1, 'unknown')])).toBe('ready'); // the third cannot sign alone
    expect(multisigVerdict(2, [m(1, 'pq'), m(1, 'unknown'), m(1, 'unknown')])).toBe('undecided');
    expect(multisigVerdict(3, [m(2, 'classical'), m(1, 'pq')])).toBe('ready'); // weights count
    expect(multisigVerdict(2, [m(2, 'classical'), m(1, 'pq')])).toBe('exposed');
    expect(multisigVerdict(5, [m(1, 'pq'), m(1, 'pq')])).toBe('unusable');
  });
});

describe('the address', () => {
  it('is SHA-512/256("MultisigAddr" || 2 || salt || threshold[8] || (extra weight[8] || key) ...)', () => {
    const a = member('m6');
    const b = member('k1', 2);
    const be = (n: number) => {
      const x = Buffer.alloc(8);
      x.writeBigUInt64BE(BigInt(n));
      return x;
    };
    const expected = encodeAddress(
      sha512_256(Buffer.from('MultisigAddr'), Uint8Array.of(2, 7), be(3), be(0), decodeAddress(a.address), be(2), decodeAddress(b.address)),
    );
    expect(multisigV2Address(7, 3, [a, b])).toBe(expected);
    expect(multisigV2Address(8, 3, [a, b])).not.toBe(expected);
  });
});

describe('version 2 multisig transactions', () => {
  it('a hybrid 2-of-2 (ML-DSA + ECDSA) is post-quantum; its ML-DSA member is recorded as a key', () => {
    const members = [member('m6'), member('k1')];
    const o = classifyTxn(msigTxn(2, members, [0, 1]))!;
    expect(o).toMatchObject({ scheme: 'msig-v2', family: 'multisig', kind: 'native', senderIsAuthorizer: true });
    expect(o.members).toEqual([{ address: members[0]!.address, scheme: 'm6' }]);
  });

  it('a 1-of-2 that a classical key can sign alone is not', () => {
    expect(classifyTxn(msigTxn(1, [member('f5'), member('r1')], [0]))).toBeNull(); // the r1 member, unseen, could sign alone
    expect(classifyTxn(msigTxn(1, [member('f5'), member('r1')], [1]))).toBeNull();
  });

  it('a 2-of-3 signed by two post-quantum members is ready, whatever the third is', () => {
    const o = classifyTxn(msigTxn(2, [member('f1'), member('m4'), member('ed')], [0, 1]))!;
    expect(o.family).toBe('multisig');
    expect(o.members!.map((m) => m.scheme).sort()).toEqual(['f1', 'm4']);
  });

  it('an account rekeyed to one, and a LogicSig it delegates', () => {
    const members = [member('m8'), member('m8')];
    const other = 'B'.repeat(58);
    expect(classifyTxn(msigTxn(2, members, [0, 1], { sender: other }))).toMatchObject({ kind: 'rekeyed', senderIsAuthorizer: false });
    expect(classifyTxn(msigTxn(2, members, [0, 1], { delegated: true }))).toMatchObject({ kind: 'delegated', family: 'multisig' });
  });

  it('version 1 multisigs are not touched', () => {
    const t: IndexerTxn = { id: 'V1', sender: 'A'.repeat(58), 'confirmed-round': 1, signature: { multisig: { version: 1, threshold: 1, subsignature: [{ 'public-key': 'AA==' }] } } };
    expect(classifyTxn(t)).toBeNull();
  });

  it('an inconsistent one is refused, as with any signature', () => {
    const members = [member('m6'), member('f1')];
    const t = msigTxn(2, members, [0, 1]);
    t.signature!.multisig!.subsignature![1]!.pqsig!['public-key'] = randomBytes(64).toString('base64'); // not the member's key
    expect(() => classifyTxn(t)).toThrow(DetectionError);
    const u = msigTxn(2, members, [0, 1]);
    u.signature!.multisig!.threshold = 1; // another policy, so another address
    expect(() => classifyTxn(u)).toThrow(DetectionError);
  });

  it('counts apart, as Multisig, and makes accounts rekeyed to it count too', () => {
    const db = openDb(':memory:');
    const members = [member('m6'), member('k1')];
    const t = msigTxn(2, members, [0, 1]);
    ingestPage(db, [t, msigTxn(1, [member('f5'), member('r1')], [0])]);
    const split = buildTypeSplit(db, { from: '2027-01-26', to: '2027-02-01' });
    expect(split.multisig).toMatchObject({ accounts: 1, txns: 1 });
    expect(split.falcon).toMatchObject({ accounts: 0, txns: 0 });
    const auth = db.prepare('SELECT address, scheme FROM authorizers ORDER BY scheme').all();
    expect(auth).toEqual([
      { address: members[0]!.address, scheme: 'm6' },
      { address: t.sender, scheme: 'msig-v2' },
    ]);
  });
});
