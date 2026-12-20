import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { pruneCollections, recordCollectionStatus } from '../src/jobs/collections.js';

describe('collections list', () => {
  it('removes a collection that left the list, with its history, and keeps the rest', () => {
    const db = openDb(':memory:');
    const add = db.prepare("INSERT INTO collections(statto_id, name, status, data, updated_at) VALUES (?, ?, 'unknown', '{}', 0)");
    // More ids than SQLite's old limit of 999 bound parameters.
    const keep = Array.from({ length: 1200 }, (_, i) => i + 1);
    for (const id of [1, 2, 1200, 5000]) {
      add.run(id, `C${id}`);
      recordCollectionStatus(db, id, 'unknown', '2026-12-15');
    }
    expect(pruneCollections(db, keep)).toBe(1);
    const ids = (t: string) => (db.prepare(`SELECT statto_id FROM ${t} ORDER BY statto_id`).all() as { statto_id: number }[]).map((r) => r.statto_id);
    expect(ids('collections')).toEqual([1, 2, 1200]);
    expect(ids('collection_history')).toEqual([1, 2, 1200]);
  });
});
