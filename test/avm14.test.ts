/**
 * AVM 14 (FNet from Dec 2026, mainnet from the January 2027 release): accounts may sign with Falcon-512, ML-DSA,
 * ECDSA (secp256k1/r1) or salted Ed25519. SPQR counts Falcon and ML-DSA, apart, and never the classical ones.
 * The transactions here are synthetic: random keys, with the canonical salt the network would use.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalSalt, isPqScheme, type IndexerTxn } from '../src/detect/index.js';
import { classifyPage, ingestPage, openDb } from '../src/db.js';
import { buildTypeSplit } from '../src/export/exporter.js';

const T0 = Date.parse('2027-01-20T12:00:00Z') / 1000;

/** A transaction a fresh native account of `scheme` signed itself. */
function signedBy(scheme: string, i: number, round = 70_000_000 + i): IndexerTxn {
  const pk = randomBytes(64);
  const { salt, address } = canonicalSalt(scheme, pk);
  return {
    id: `TX${scheme}${i}`,
    sender: address,
    'confirmed-round': round,
    'round-time': T0 + i,
    'tx-type': 'pay',
    signature: { pqsig: { 'public-key': pk.toString('base64'), scheme, ...(salt ? { salt } : {}), signature: 'AA==' } },
  };
}

describe('AVM 14 signature schemes', () => {
  it('a page keeps Falcon and ML-DSA signatures and drops ECDSA, salted Ed25519 and salted LogicSigs', () => {
    const page = classifyPage(['f1', 'f5', 'm4', 'm6', 'm8', 'k1', 'r1', 'ed', 'ls'].map((s, i) => signedBy(s, i)));
    expect(page.seen).toBe(9);
    expect(page.obs.map((o) => o.scheme)).toEqual(['f1', 'f5', 'm4', 'm6', 'm8']);
    expect(page.obs.map((o) => o.family)).toEqual(['falcon', 'falcon', 'ml-dsa', 'ml-dsa', 'ml-dsa']);
    for (const s of ['k1', 'r1', 'ed', 'ls', 'zz']) expect(isPqScheme(s)).toBe(false);
  });

  it('counts accounts, ALGO and transactions by type, and nothing classical', () => {
    const db = openDb(':memory:');
    const txns = [
      ...['f1', 'f1', 'f5'].map((s, i) => signedBy(s, i)),
      ...['m4', 'm8'].map((s, i) => signedBy(s, 10 + i)),
      ...['k1', 'r1', 'ed'].map((s, i) => signedBy(s, 20 + i)),
    ];
    const r = ingestPage(db, txns);
    expect(r).toMatchObject({ seen: 8, newTxns: 5, newAccounts: 5 });
    // Balances: the Falcon accounts hold 1 ALGO each, the ML-DSA ones 5.
    db.prepare("UPDATE accounts SET microalgos = 1000000 WHERE auth_pq_addr IN (SELECT address FROM authorizers WHERE scheme LIKE 'f%')").run();
    db.prepare("UPDATE accounts SET microalgos = 5000000 WHERE auth_pq_addr IN (SELECT address FROM authorizers WHERE scheme LIKE 'm%')").run();
    const split = buildTypeSplit(db, { from: '2027-01-14', to: '2027-01-20' });
    expect(split.falcon).toEqual({ accounts: 3, microalgos: 3_000_000, txns: 3, last_7_days_txns: 3 });
    expect(split['ml-dsa']).toEqual({ accounts: 2, microalgos: 10_000_000, txns: 2, last_7_days_txns: 2 });
    // The classical signers left no trace: no counts, no authorisers, no accounts.
    expect((db.prepare('SELECT COALESCE(SUM(txns),0) AS n FROM txn_counts').get() as { n: number }).n).toBe(5);
    expect((db.prepare("SELECT COUNT(*) AS n FROM authorizers WHERE scheme IN ('k1','r1','ed')").get() as { n: number }).n).toBe(0);
    expect((db.prepare('SELECT COUNT(*) AS n FROM accounts').get() as { n: number }).n).toBe(5);
  });

  it('each account keeps one transaction that proves it, for post_quantum_accounts.csv', () => {
    const db = openDb(':memory:');
    const first = signedBy('f1', 1);
    const later = { ...first, id: 'TXLATER', 'confirmed-round': first['confirmed-round'] + 5 };
    ingestPage(db, [first]);
    ingestPage(db, [later]);
    expect(db.prepare('SELECT evidence_txid AS t, evidence_round AS r FROM accounts').get()).toEqual({ t: first.id, r: first['confirmed-round'] });
  });

  it('an account rekeyed to an ML-DSA key counts as ML-DSA', () => {
    const db = openDb(':memory:');
    const key = signedBy('m6', 1);
    ingestPage(db, [key]);
    const rekeyed: IndexerTxn = { ...signedBy('m6', 2), id: 'TXR', sender: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' };
    rekeyed.signature = key.signature;
    rekeyed['auth-addr'] = key.sender;
    ingestPage(db, [rekeyed]);
    const split = buildTypeSplit(db, { from: '2027-01-14', to: '2027-01-20' });
    expect(split['ml-dsa']).toMatchObject({ accounts: 2, txns: 2 });
    expect(split.falcon).toMatchObject({ accounts: 0, txns: 0 });
  });

  it('transactions counted before the split are all Falcon', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'spqr-avm14-')), 'db.sqlite');
    let db = openDb(path);
    db.prepare("INSERT INTO txn_counts(day, sender, kind, txns) VALUES ('2026-12-01', 'A', 'native', 4), ('2026-12-01', 'B', 'rekeyed', 2), ('2026-12-02', 'A', 'native', 1)").run();
    db.close();
    db = openDb(path); // the migration fills the split from the old counts
    expect(db.prepare('SELECT day, family, txns FROM txn_family_counts ORDER BY day').all()).toEqual([
      { day: '2026-12-01', family: 'falcon', txns: 6 },
      { day: '2026-12-02', family: 'falcon', txns: 1 },
    ]);
    db.close();
    db = openDb(path); // and only once
    expect((db.prepare('SELECT SUM(txns) AS n FROM txn_family_counts').get() as { n: number }).n).toBe(7);
    db.close();
  });
});
