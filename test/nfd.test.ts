import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { loadNfdNames, shownAddresses, verifiedNames } from '../src/sources/nfd.js';

const A = 'A'.repeat(58), B = 'B'.repeat(58), C = 'C'.repeat(58), D = 'D'.repeat(58);

describe('NFD names', () => {
  it('keeps a name only when the address itself verified it', () => {
    const names = verifiedNames(
      {
        [A]: [{ name: 'mine.algo', caAlgo: [A] }],
        // Someone pointed a name at B without B verifying it.
        [B]: [{ name: 'claimed.algo', caAlgo: [C] }],
      },
      [A, B, C],
    );
    expect([...names]).toEqual([[A, 'mine.algo'], [B, null], [C, null]]);
  });

  it('lists the addresses the site shows, including those named in the evidence', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO assets(asset_id, label, category) VALUES (1, 'T', 'defi')").run();
    db.prepare("INSERT INTO role_status(asset_id, role, address, status, detail) VALUES (1, 'manager', ?, 'falcon', ?)").run(A, `rekeyed to Falcon key ${B}`);
    db.prepare("INSERT INTO collections(statto_id, name, status, data, updated_at) VALUES (9, 'C', 'ready', ?, 0)").run(
      JSON.stringify({ wallets: [{ address: C, status: 'falcon', detail: null }], samples: [{ roles: { manager: { address: D } } }] }),
    );
    expect(shownAddresses(db)).toEqual([A, B, C, D]);
    db.prepare('INSERT INTO nfd_names(address, name, checked_at) VALUES (?, ?, 0), (?, NULL, 0)').run(A, 'mine.algo', B);
    expect(loadNfdNames(db)).toEqual({ [A]: 'mine.algo' });
  });
});
