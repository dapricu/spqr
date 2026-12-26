/** A new or changed review by hand (config/contracts.json) makes the verdicts that rest on a contract be judged again. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getMeta, openDb, setMeta } from '../src/db.js';
import { applyReviewChanges, REVIEWS_META } from '../src/jobs/reviews.js';

const review = (status: string) => ({ reviews: [{ hash: 'ab'.repeat(32), status, detail: 'a pool', reviewed: '2026-12-26' }] });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'spqr-reviews-'));
  writeFileSync(join(dir, 'contracts.json'), JSON.stringify(review('contract')));
  const db = openDb(':memory:');
  const holder = db.prepare('INSERT INTO holders(address, microalgos, online, sig_type, auth_addr, status, detail, judged_at) VALUES (?, ?, 0, NULL, NULL, ?, ?, ?)');
  holder.run('POOL', 5e12, 'contract', 'application 1: awaiting review', 1000);
  holder.run('KEY', 2e12, 'ed25519', 'Ed25519 key', null);
  const col = db.prepare('INSERT INTO collections(statto_id, name, status, data, updated_at, data_round) VALUES (?, ?, ?, ?, ?, 1)');
  col.run(1, 'With a contract', 'check_contract', JSON.stringify({ wallets: [{ status: 'contract' }] }), 5000);
  col.run(2, 'Plain', 'exposed', JSON.stringify({ wallets: [{ status: 'ed25519' }] }), 5000);
  for (const k of ['holders_updated_at', 'assets_updated_at', 'collections_updated_at']) setMeta(db, k, 9_000);
  return { db, dir, ctx: { db, cfg: { configDir: dir } } as never };
}

describe('reviews by hand', () => {
  it('a change sends the contract verdicts back to be judged, once', () => {
    const { db, ctx, dir } = setup();
    expect(applyReviewChanges(ctx)).toBe(true); // first run: no fingerprint yet
    expect(db.prepare('SELECT address, judged_at FROM holders ORDER BY address').all()).toEqual([
      { address: 'KEY', judged_at: null },
      { address: 'POOL', judged_at: null },
    ]);
    expect(db.prepare('SELECT statto_id, updated_at FROM collections ORDER BY statto_id').all()).toEqual([
      { statto_id: 1, updated_at: 0 },
      { statto_id: 2, updated_at: 5000 },
    ]);
    for (const k of ['holders_updated_at', 'assets_updated_at', 'collections_updated_at']) expect(getMeta(db, k)).toBe('0');
    // Nothing changed: nothing is dropped again.
    db.prepare('UPDATE holders SET judged_at = 2000').run();
    expect(applyReviewChanges(ctx)).toBe(false);
    expect((db.prepare("SELECT judged_at FROM holders WHERE address = 'POOL'").get() as { judged_at: number }).judged_at).toBe(2000);
    // An edited review counts as a change.
    writeFileSync(join(dir, 'contracts.json'), JSON.stringify(review('ed25519')));
    expect(applyReviewChanges(ctx)).toBe(true);
    expect(getMeta(db, REVIEWS_META)).toMatch(/^[0-9a-f]{64}$/);
  });
});
