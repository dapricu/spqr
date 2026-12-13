/** collections.json: NFT collections (from Statto) with their creator wallets, sample NFTs' roles and an overall status. */
import type { DB } from '../db.js';
import { ROLES, type AssetStatus, type Role, type RoleStatus } from '../roles.js';
import { collectionStatus, type CollectionData, type CollectionsConfig } from '../jobs/collections.js';

export function collectionsExport(db: DB, conf: CollectionsConfig) {
  const rows = db.prepare('SELECT statto_id, name, status, data, updated_at FROM collections').all() as {
    statto_id: number;
    name: string;
    status: AssetStatus;
    data: string;
    updated_at: number;
  }[];
  const hist = db.prepare('SELECT statto_id, day, status, initial FROM collection_history ORDER BY statto_id, day, rowid').all() as {
    statto_id: number;
    day: string;
    status: string;
    initial: number;
  }[];
  const byId = new Map(rows.map((r) => [r.statto_id, r]));
  const collections = conf.collections
    .filter((c) => byId.has(c.statto_id))
    .map((c) => {
      const r = byId.get(c.statto_id)!;
      const d = JSON.parse(r.data) as CollectionData;
      const status = collectionStatus(d);
      const current = hist.filter((h) => h.statto_id === c.statto_id && h.status === status).at(-1);
      // One status per role across the sample NFTs: the same everywhere, or "mixed".
      const roles = Object.fromEntries(
        ROLES.map((role) => {
          const s = [...new Set(d.samples.map((x) => x.roles[role].status))];
          return [role, s.length === 0 ? null : s.length === 1 ? s[0] : 'mixed'];
        }),
      ) as Record<Role, RoleStatus | 'mixed' | null>;
      return {
        statto_id: c.statto_id,
        name: c.name,
        creator: c.creator ?? null,
        standard: c.standard ?? null,
        size: c.size ?? null,
        volume_algo: c.volume_algo ?? null,
        url: c.url ?? `https://www.statto.xyz/collections/${c.statto_id}`,
        status,
        status_since: current ? current.day : null,
        status_since_is_first_check: current ? !!current.initial : null,
        wallets_falcon: d.wallets.filter((w) => w.status === 'falcon').length,
        wallets: d.wallets,
        roles,
        samples: d.samples,
      };
    });
  const updated = rows.reduce((m, r) => Math.max(m, r.updated_at), 0);
  return {
    source: conf.source ?? null,
    read: conf.read ?? null,
    collections,
    updated_at: updated ? new Date(updated).toISOString() : null,
    totals: {
      tracked: collections.length,
      ready: collections.filter((c) => c.status === 'ready').length,
      exposed: collections.filter((c) => c.status === 'exposed' || c.status === 'partial').length,
    },
  };
}
