/**
 * NFT collections (refresher, daily). The list and each collection's creator wallets come from Statto
 * (config/collections.json, read with Statto's connector); the rest is read on-chain:
 *   indexer GET /v2/assets?creator={wallet}&limit=1      one NFT minted by each creator wallet, with its roles
 * and src/jobs/facts.ts for who controls each wallet and role.
 *
 * Why both: whoever holds a creator wallet's key can mint NFTs that marketplaces list as part of the collection;
 * whoever holds the manager can rewrite ARC-19/ARC-69 metadata, and a clawback can take NFTs back.
 */
import { dirname, join } from 'node:path';
import { laterList, readListFile } from '../sources/statto.js';
import { getMeta, setMeta, type DB } from '../db.js';
import { overallStatus, ROLES, type AssetStatus, type Role, type RoleStatus, type RoleVerdict } from '../roles.js';
import { utcDay, log } from '../log.js';
import type { JobContext } from './context.js';
import { judgeAddress, judgeRoles, newFactsContext, type AssetParamsLite } from './facts.js';

const DAY = 86_400_000;
/** Each collection is checked once a week (keys and roles change rarely), a seventh of the list each day. */
const RECHECK = 7 * DAY;
/** Creator wallets sampled per collection (each costs a few requests). */
const MAX_WALLETS = 8;

export interface CollectionConfigEntry {
  statto_id: number;
  name: string;
  creator?: string;
  standard?: string;
  size?: number;
  volume_algo?: number;
  url?: string;
  wallets: string[];
}

export interface CollectionsConfig {
  source?: string;
  read?: string;
  collections: CollectionConfigEntry[];
}

/**
 * The list of collections: the one shipped in config/, or the one the server reads from Statto each week
 * (var/collections.json, src/sources/statto.ts), whichever was read later.
 */
export function loadCollectionsConfig(dir: string, serverDir?: string): CollectionsConfig {
  const shipped = readListFile(join(dir, 'collections.json'));
  const own = serverDir ? readListFile(join(serverDir, 'collections.json')) : null;
  return laterList(shipped, own) ?? { collections: [] };
}

type Judged = RoleVerdict & { address: string | null };

export interface CollectionData {
  wallets: Judged[];
  samples: { asset_id: number; name: string | null; unit: string | null; arc19: boolean; roles: Record<Role, Judged> }[];
}

interface IndexerAsset {
  index: number;
  params: AssetParamsLite & { name?: string; 'unit-name'?: string };
}

/** Every key and role that matters for a collection, in one overall status. */
export function collectionStatus(d: CollectionData): AssetStatus {
  const s: RoleStatus[] = [...d.wallets.map((w) => w.status), ...d.samples.flatMap((x) => ROLES.map((r) => x.roles[r].status))];
  return s.length ? overallStatus(s) : 'unknown';
}

export async function refreshCollections(ctx: JobContext, force = false): Promise<void> {
  const conf = loadCollectionsConfig(ctx.cfg.configDir, dirname(ctx.cfg.dbPath));
  if (!conf.collections.length) return;
  const last = Number(getMeta(ctx.db, 'collections_updated_at') ?? 0);
  // Once a day, or at once when the list gains a collection not checked yet.
  const checked = new Map((ctx.db.prepare('SELECT statto_id, updated_at FROM collections').all() as { statto_id: number; updated_at: number }[]).map((r) => [r.statto_id, r.updated_at]));
  const added = conf.collections.some((c) => !checked.has(c.statto_id));
  if (!force && !added && Date.now() - last < DAY) return;
  // New collections first, then those whose last check is oldest: about a seventh of the list a day, so each is
  // checked weekly however long the list grows (a few requests per creator wallet).
  const perDay = Math.ceil(conf.collections.length / 7);
  const due = conf.collections
    .filter((c) => force || !checked.has(c.statto_id) || Date.now() - checked.get(c.statto_id)! >= RECHECK - DAY / 2)
    .sort((a, b) => (checked.get(a.statto_id) ?? 0) - (checked.get(b.statto_id) ?? 0));
  const todo = force ? due : [...due.filter((c) => !checked.has(c.statto_id)), ...due.filter((c) => checked.has(c.statto_id)).slice(0, perDay)];
  const fc = newFactsContext(ctx);
  for (const c of todo) {
    if (ctx.stopping.stopped) return;
    const data: CollectionData = { wallets: [], samples: [] };
    for (const w of c.wallets.slice(0, MAX_WALLETS)) {
      data.wallets.push(await judgeAddress(ctx, fc, w));
      const page = await ctx.client.get<{ assets?: IndexerAsset[] }>('indexer', '/v2/assets', { creator: w, limit: 1 }, 'live');
      const nft = page.assets?.[0];
      if (!nft) continue;
      data.samples.push({
        asset_id: nft.index,
        name: nft.params.name ?? null,
        unit: nft.params['unit-name'] ?? null,
        arc19: !!nft.params.url?.startsWith('template-ipfs://'),
        roles: await judgeRoles(ctx, fc, nft.params),
      });
    }
    const status = collectionStatus(data);
    const round = Number(getMeta(ctx.db, 'indexer_round') ?? 0);
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO collections(statto_id, name, status, data, updated_at, data_round) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(statto_id) DO UPDATE SET name=excluded.name, status=excluded.status, data=excluded.data, updated_at=excluded.updated_at, data_round=excluded.data_round`,
        )
        .run(c.statto_id, c.name, status, JSON.stringify(data), Date.now(), round);
      recordCollectionStatus(ctx.db, c.statto_id, status);
    })();
  }
  pruneCollections(ctx.db, conf.collections.map((c) => c.statto_id));
  setMeta(ctx.db, 'collections_updated_at', Date.now());
  log.info('collections: refreshed', { checked: todo.length, of: conf.collections.length, addressesChecked: fc.facts.size });
}

/**
 * A collection that left the list (it fell out of Statto's top 1000, owner 2026-12-15) leaves SPQR entirely: its row
 * and its status history (its badge goes in the export, src/export/badges.ts). The ids go as one JSON value, so the
 * list's length never meets SQLite's limit on bound parameters. Returns how many collections were removed.
 */
export function pruneCollections(db: DB, keep: number[]): number {
  const ids = JSON.stringify(keep);
  return db.transaction(() => {
    const gone = db.prepare('DELETE FROM collections WHERE statto_id NOT IN (SELECT value FROM json_each(?))').run(ids).changes;
    db.prepare('DELETE FROM collection_history WHERE statto_id NOT IN (SELECT value FROM json_each(?))').run(ids);
    return gone;
  })();
}

/** Append to collection_history when the overall status differs from the last one recorded. */
export function recordCollectionStatus(db: DB, id: number, status: AssetStatus, day: string = utcDay()): boolean {
  const last = db.prepare('SELECT status FROM collection_history WHERE statto_id = ? ORDER BY day DESC, rowid DESC LIMIT 1').get(id) as { status: string } | undefined;
  if (last?.status === status) return false;
  db.prepare('INSERT OR REPLACE INTO collection_history(statto_id, day, status, initial) VALUES (?, ?, ?, ?)').run(id, day, status, last ? 0 : 1);
  return true;
}
