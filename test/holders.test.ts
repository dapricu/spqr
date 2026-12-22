import algosdk from 'algosdk';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { quickVerdict, saveHolders, type IndexerHolder } from '../src/jobs/holders.js';
import { holdersExport } from '../src/export/holders-export.js';

const key = () => algosdk.generateAccount().addr.toString(); // on the curve
const falconKey = (n: number) => algosdk.addressFromPQKey(algosdk.FALCON_1024_SCHEME, new Uint8Array(1793).fill(n)).address.toString(); // off it
const M = 1_000_000_000_000; // 1M ALGO in microALGO
const F = falconKey(1), G = falconKey(2);
const isFalcon = (a: string) => a === F;

describe('the kind of key, from the accounts page alone', () => {
  it('Falcon by its own key or by rekey, ordinary by signature or multisig', () => {
    expect(quickVerdict({ address: F, amount: 1, 'sig-type': 'pqsig' }, isFalcon).status).toBe('falcon');
    // Rekeyed to Falcon: the sig-type still shows the old key's last signature.
    expect(quickVerdict({ address: key(), amount: 1, 'sig-type': 'sig', 'auth-addr': F }, isFalcon).status).toBe('falcon');
    expect(quickVerdict({ address: key(), amount: 1, 'sig-type': 'sig' }, isFalcon).status).toBe('ed25519');
    expect(quickVerdict({ address: key(), amount: 1, 'sig-type': 'msig' }, isFalcon).status).toBe('ed25519');
  });
  it('a Falcon address rekeyed back to an ordinary key is not Falcon', () => {
    expect(quickVerdict({ address: F, amount: 1, 'sig-type': 'sig', 'auth-addr': key() }, isFalcon).status).toBe('ed25519');
  });
  it('never signed, or a post-quantum key not seen yet: left for a closer look', () => {
    expect(quickVerdict({ address: key(), amount: 1 }, isFalcon).status).toBe('unknown');
    expect(quickVerdict({ address: G, amount: 1, 'sig-type': 'pqsig' }, isFalcon).status).toBe('unknown');
  });
});

describe('the list', () => {
  const pool = key(), whale = key(), cold = key();
  const list = (extra: Partial<IndexerHolder> = {}): IndexerHolder[] => [
    { address: whale, amount: 60 * M, 'sig-type': 'sig', status: 'Offline' },
    { address: F, amount: 2 * M, 'sig-type': 'pqsig', status: 'Online' },
    { address: pool, amount: 6 * M, status: 'Online', ...extra },
    { address: cold, amount: 5, 'sig-type': 'sig', status: 'Online' },
  ];

  it("keeps last week's closer look while the key is the same, and drops accounts that left", () => {
    const db = openDb(':memory:');
    const t = Date.parse('2026-12-16T00:00:00Z');
    saveHolders(db, [...list(), { address: key(), amount: 3 * M, 'sig-type': 'sig' }], isFalcon, t);
    db.prepare("UPDATE holders SET status = 'contract', detail = 'application 1', judged_at = ? WHERE address = ?").run(t, pool);
    const status = () => (db.prepare('SELECT status, judged_at FROM holders WHERE address = ?').get(pool) as { status: string; judged_at: number | null });
    saveHolders(db, list(), isFalcon, t + 86_400_000);
    expect(status()).toEqual({ status: 'contract', judged_at: t });
    expect((db.prepare('SELECT COUNT(*) n FROM holders').get() as { n: number }).n).toBe(4);
    // Rekeyed since: the old answer no longer holds.
    saveHolders(db, list({ 'auth-addr': G }), isFalcon, t + 2 * 86_400_000);
    expect(status()).toEqual({ status: 'unknown', judged_at: null });
    // A week later it is looked at again.
    db.prepare("UPDATE holders SET status = 'contract', auth_addr = NULL, judged_at = ? WHERE address = ?").run(t, pool);
    saveHolders(db, list(), isFalcon, t + 8 * 86_400_000);
    expect(status().judged_at).toBe(null);
  });

  it('exports the largest by balance, and the share of consensus in Falcon accounts', () => {
    const db = openDb(':memory:');
    saveHolders(db, list(), isFalcon);
    db.prepare("UPDATE holders SET status = 'contract' WHERE address = ?").run(pool);
    const e = holdersExport(db);
    expect(e.accounts.map((a) => [a.rank, a.address, a.algo, a.share_pct, a.online, a.status])).toEqual([
      [1, whale, 60_000_000, 0.6, false, 'exposed'],
      [2, pool, 6_000_000, 0.06, true, 'check_contract'],
      [3, F, 2_000_000, 0.02, true, 'ready'],
    ]);
    expect(e.consensus!.accounts).toBe(3); // the small one takes part too, though it is not listed
    expect(e.consensus!.falcon_share_pct).toBeCloseTo(25, 5);
    expect(e.consensus!.groups.contract.microalgos).toBe(6 * M);
  });

  it('an empty database exports nothing to show', () => {
    const e = holdersExport(openDb(':memory:'));
    expect(e).toMatchObject({ updated_at: null, consensus: null, accounts: [], top: [] });
  });
});

describe('application accounts', () => {
  it('finds the app whose escrow address it is, inner transactions included', async () => {
    const { ownAppAmong } = await import('../src/jobs/facts.js');
    const pool = algosdk.getApplicationAddress(3079033186).toString();
    const call = { 'tx-type': 'appl', 'application-transaction': { 'application-id': 2714516089 }, 'inner-txns': [{ 'tx-type': 'appl', 'application-transaction': { 'application-id': 3079033186 } }] };
    expect(ownAppAmong(pool, [{ 'tx-type': 'pay' }, call])).toBe(3079033186);
    expect(ownAppAmong(key(), [call])).toBe(null);
  });
});

describe('dormant ALGO', () => {
  it('counts the large accounts on an ordinary key that have not signed for a year or more, or ever', async () => {
    const { holdersExport } = await import('../src/export/holders-export.js');
    const db = openDb(':memory:');
    const put = db.prepare('INSERT INTO holders(address, microalgos, online, sig_type, auth_addr, status, detail) VALUES (?, ?, 0, NULL, NULL, ?, ?)');
    put.run('ACTIVE', 50 * M, 'ed25519', '');
    put.run('SLEEPY', 30 * M, 'ed25519', '');
    put.run('NEVER', 20 * M, 'unknown', '');
    put.run('FALCON', 10 * M, 'falcon', '');
    put.run('SMALL', 1, 'ed25519', ''); // under 1M ALGO: not a large account
    const act = db.prepare('INSERT INTO holder_activity(address, activity, checked_at) VALUES (?, ?, 1)');
    act.run('ACTIVE', 'active');
    act.run('SLEEPY', 'silent_2y');
    expect(holdersExport(db).dormant).toMatchObject({ accounts: 1, microalgos: 30 * M, checked: 2, of: 3 });
    act.run('NEVER', 'never');
    const d = holdersExport(db).dormant!;
    expect(d).toMatchObject({ accounts: 2, microalgos: 50 * M, checked: 3, of: 3, share_pct: 0.5 });
    expect(holdersExport(db).accounts.find((a) => a.address === 'FALCON')!.activity).toBeNull();
  });
});
