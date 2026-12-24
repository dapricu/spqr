import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import algosdk from 'algosdk';
import {
  ZERO_ADDRESS,
  applicationAddress,
  canonicalSalt,
  classifyTxn,
  falconTemplateKey,
  logicSigAddress,
  decodeAddress,
  DetectionError,
  encodeAddress,
  isOffCurveAddress,
  saltedAddress,
  schemeInfo,
  type IndexerTxn,
} from '../src/detect/index.js';

/** Real transactions fetched from the Nodely indexers (see test/fixtures/README.md). */
function fixture(name: string): IndexerTxn {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).transaction;
}

const PQ_FIXTURES = ['mainnet-native', 'mainnet-rekeyed', 'testnet-native', 'testnet-rekeyed'];

describe('address encoding', () => {
  it('round-trips and matches algosdk', () => {
    const t = fixture('mainnet-ed25519');
    const raw = decodeAddress(t.sender);
    expect(encodeAddress(raw)).toBe(t.sender);
    expect(algosdk.encodeAddress(raw)).toBe(t.sender);
    expect(encodeAddress(new Uint8Array(32))).toBe(ZERO_ADDRESS);
  });

  it('rejects a bad checksum', () => {
    const addr = fixture('mainnet-ed25519').sender;
    const bad = addr.slice(0, 57) + (addr.endsWith('A') ? 'B' : 'A');
    expect(() => decodeAddress(bad)).toThrow();
  });

  it('derives application addresses like algosdk', () => {
    for (const id of [1n, 31566704n, 1002541853n]) {
      expect(applicationAddress(id)).toBe(algosdk.getApplicationAddress(id).toString());
    }
  });
});

describe('post-quantum address derivation', () => {
  for (const name of PQ_FIXTURES) {
    it(`${name}: SHA512_256("PQA"||sch||slt||pk) is the authorising address`, () => {
      const t = fixture(name);
      const sig = t.signature!.pqsig!;
      const pk = Buffer.from(sig['public-key'], 'base64');
      const derived = saltedAddress(sig.scheme, sig.salt ?? 0, pk);
      expect(derived).toBe(t['auth-addr'] ?? t.sender);
      // The salt on chain is the canonical one, and algosdk agrees.
      expect(canonicalSalt(sig.scheme, pk)).toEqual({ salt: sig.salt ?? 0, address: derived });
      const sdk = algosdk.addressFromPQKey(new TextEncoder().encode(sig.scheme), pk);
      expect(sdk.address.toString()).toBe(derived);
      expect(sdk.salt).toBe(sig.salt ?? 0);
      // A PQ address can never be an Ed25519 key.
      expect(isOffCurveAddress(derived)).toBe(true);
    });
  }

  it('an Ed25519 sender is a curve point', () => {
    expect(isOffCurveAddress(fixture('mainnet-ed25519').sender)).toBe(false);
  });
});

describe('classifyTxn', () => {
  it('native Falcon account (mainnet)', () => {
    const obs = classifyTxn(fixture('mainnet-native'))!;
    expect(obs).toMatchObject({
      kind: 'native',
      scheme: 'f1',
      family: 'falcon',
      senderIsAuthorizer: true,
      sender: 'PPF57PQNUKYUGNH7SENJFOJFFD7T2QFFCWDKAZ2TCPCURLS6QU7NRFNN7Y',
      authorizer: 'PPF57PQNUKYUGNH7SENJFOJFFD7T2QFFCWDKAZ2TCPCURLS6QU7NRFNN7Y',
      round: 64318882,
    });
  });

  it('account rekeyed to a Falcon key (mainnet)', () => {
    const t = fixture('mainnet-rekeyed');
    const obs = classifyTxn(t)!;
    expect(obs.kind).toBe('rekeyed');
    expect(obs.senderIsAuthorizer).toBe(false);
    expect(obs.authorizer).toBe(t['auth-addr']);
    expect(obs.sender).toBe('3R7QI73DOK37YRUCKHPWTIL6DOMN3PLSQC2EIZ3YW35A5K5NWCXRW7MH24');
    // The rekeyed account itself is an ordinary Ed25519 address.
    expect(isOffCurveAddress(obs.sender)).toBe(false);
  });

  it('testnet native and rekeyed', () => {
    expect(classifyTxn(fixture('testnet-native'))!.kind).toBe('native');
    expect(classifyTxn(fixture('testnet-rekeyed'))!.kind).toBe('rekeyed');
  });

  it('ignores Ed25519, multisig and plain LogicSig transactions', () => {
    for (const name of ['mainnet-ed25519', 'mainnet-msig', 'mainnet-lsig']) {
      expect(classifyTxn(fixture(name))).toBeNull();
    }
  });

  it('delegated LogicSig signed by a Falcon key', () => {
    const t = fixture('mainnet-native');
    const delegated: IndexerTxn = {
      ...t,
      signature: { logicsig: { logic: 'BoEBQw==', pqsig: t.signature!.pqsig } },
    };
    const obs = classifyTxn(delegated)!;
    expect(obs.kind).toBe('delegated');
    expect(obs.senderIsAuthorizer).toBe(true);
  });

  it('throws when the signature does not authorise the sender', () => {
    const t = fixture('mainnet-native');
    const other = fixture('mainnet-ed25519').sender;
    expect(() => classifyTxn({ ...t, sender: other })).toThrow(DetectionError);
    expect(() => classifyTxn({ ...t, signature: { pqsig: { ...t.signature!.pqsig!, salt: 4 } } })).toThrow(DetectionError);
  });

  it('records a rekey carried by the transaction', () => {
    const t = fixture('mainnet-native');
    const to = fixture('mainnet-ed25519').sender;
    expect(classifyTxn({ ...t, 'rekey-to': to })!.rekeyTo).toBe(to);
  });
});

// Produced by `node scripts/testnet-accounts.ts run` with your own Testnet keys.
const OWN = existsSync(new URL('./fixtures/own-testnet-rekeyed.json', import.meta.url));
describe.skipIf(!OWN)('own Testnet accounts', () => {
  it('detects the native Falcon payment, the rekey and the rekeyed signature', () => {
    const native = classifyTxn(fixture('own-testnet-native'))!;
    expect(native.kind).toBe('native');
    const rekey = fixture('own-testnet-rekey');
    expect(classifyTxn(rekey)).toBeNull(); // the rekey itself is Ed25519-signed
    expect(rekey['rekey-to']).toBe(native.authorizer);
    const rekeyed = classifyTxn(fixture('own-testnet-rekeyed'))!;
    expect(rekeyed).toMatchObject({ kind: 'rekeyed', sender: rekey.sender, authorizer: native.authorizer });
  });
});

describe('Falcon LogicSig template (pre-v5 era)', () => {
  for (const name of ['mainnet-falcon-lsig', 'testnet-falcon-lsig']) {
    it(`${name}: recognised exactly, address = SHA512_256("Program" || program)`, () => {
      const t = fixture(name);
      const program = Buffer.from(t.signature!.logicsig!.logic!, 'base64');
      expect(falconTemplateKey(program)).toHaveLength(1793);
      const addr = logicSigAddress(program);
      expect(addr).toBe(new algosdk.LogicSigAccount(program).address().toString());
      expect(addr).toBe(t.sender);
      expect(isOffCurveAddress(addr)).toBe(true); // the template's counter guarantees it
      expect(classifyTxn(t)).toMatchObject({ kind: 'lsig', scheme: 'lsig-f1', family: 'falcon', authorizer: t.sender, senderIsAuthorizer: true });
    });
  }

  it('the first mainnet Falcon transaction: 25 Sep 2025, round 54,015,837', () => {
    const t = fixture('mainnet-falcon-lsig');
    expect(t['confirmed-round']).toBe(54015837);
    expect(new Date(t['round-time']! * 1000).toISOString().slice(0, 10)).toBe('2025-09-25');
  });

  it('rejects other programs and altered templates', () => {
    expect(classifyTxn(fixture('mainnet-lsig'))).toBeNull();
    const program = Buffer.from(fixture('mainnet-falcon-lsig').signature!.logicsig!.logic!, 'base64');
    const noVerify = Buffer.from(program);
    noVerify[noVerify.length - 1] = 0x00;
    expect(falconTemplateKey(noVerify)).toBeNull();
    const otherOp = Buffer.from(program);
    otherOp[5] = 0x32; // not "txn TxID"
    expect(falconTemplateKey(otherOp)).toBeNull();
    expect(falconTemplateKey(program.subarray(0, program.length - 1))).toBeNull();
    // A delegated LogicSig (signed by the sender's own key) is not a template account.
    const t = fixture('mainnet-falcon-lsig');
    expect(classifyTxn({ ...t, signature: { logicsig: { ...t.signature!.logicsig!, signature: 'AAAA' } } })).toBeNull();
  });

  it('a template program for another sender is inconsistent', () => {
    const t = fixture('mainnet-falcon-lsig');
    expect(() => classifyTxn({ ...t, sender: fixture('mainnet-ed25519').sender })).toThrow(DetectionError);
  });
});

describe('schemes', () => {
  it('Falcon and ML-DSA are post-quantum; ECDSA, salted Ed25519 and LogicSigs are not', () => {
    expect(schemeInfo('f1')).toMatchObject({ family: 'falcon', postQuantum: true });
    expect(schemeInfo('f5')).toMatchObject({ family: 'falcon', postQuantum: true });
    expect(schemeInfo('m6')).toMatchObject({ family: 'ml-dsa', postQuantum: true });
    for (const id of ['ed', 'k1', 'r1']) expect(schemeInfo(id).postQuantum).toBe(false);
    expect(schemeInfo('ls').family).toBe('logicsig');
    expect(schemeInfo('zz').family).toBe('unknown');
  });
});
