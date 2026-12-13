/**
 * ASA admin roles (refresher, daily) and holder counts (weekly).
 * The list: Pact's verified tokens (src/sources/pact.ts), plus config/assets.json, which also names and groups the
 * best-known ones and may declare their contracts.
 *   algod   GET /v2/assets/{id}                          roles, name, unit
 *   indexer GET /v2/assets/{id}/balances                 holders (paged, capped)
 * and src/jobs/facts.ts for who controls each role.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMeta, setMeta } from '../db.js';
import { HttpError } from '../net/client.js';
import { pactTokens } from '../sources/pact.js';
import { assetStatus, type AssetStatus, type Role, type RoleStatus } from '../roles.js';
import type { DB } from '../db.js';
import { utcDay } from '../log.js';
import { log } from '../log.js';
import type { JobContext } from './context.js';
import { judgeRoles, newFactsContext, type AssetParamsLite } from './facts.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Holder counts per refresher tick (every 5 minutes): about 4 hours for a first pass over 450 tokens. */
const HOLDERS_PER_TICK = 8;

export interface AssetConfigEntry {
  id: number;
  label: string;
  category: string;
  holders?: number;
  contracts?: Record<string, number>;
  /** 'pact' or 'curated' (only in config/assets.json). */
  source?: string;
}

export interface AssetsConfig {
  holders_max_pages?: number;
  assets: AssetConfigEntry[];
}

export function loadAssetsConfig(dir: string): AssetsConfig {
  try {
    return JSON.parse(readFileSync(join(dir, 'assets.json'), 'utf8')) as AssetsConfig;
  } catch {
    return { assets: [] };
  }
}

/** Pact's verified tokens, with the config's names and groups where it has them, then the config's own extras. */
export function mergeUniverse(pact: { id: number; name: string; unit: string }[], curated: AssetConfigEntry[]): AssetConfigEntry[] {
  const byId = new Map(curated.map((a) => [a.id, a]));
  const pactIds = new Set(pact.map((p) => p.id));
  return [
    ...pact.map((p) => {
      const c = byId.get(p.id);
      return c ? { ...c, source: 'pact' } : { id: p.id, label: p.name || p.unit || `ASA ${p.id}`, category: '', source: 'pact' };
    }),
    ...curated.filter((c) => !pactIds.has(c.id)).map((c) => ({ ...c, source: 'curated' })),
  ];
}

interface AlgodAsset {
  index: number;
  params: AssetParamsLite & { name?: string; 'unit-name'?: string; decimals: number };
}

/** Daily: every tracked asset's roles and their statuses. */
export async function refreshAssets(ctx: JobContext, force = false): Promise<void> {
  const conf = loadAssetsConfig(ctx.cfg.configDir);
  const last = Number(getMeta(ctx.db, 'assets_updated_at') ?? 0);
  if (!force && Date.now() - last < DAY) {
    await refreshHolders(ctx, conf);
    return;
  }
  const universe = mergeUniverse(await pactTokens(ctx.db, ctx.cfg.pactApi), conf.assets);
  if (!universe.length) return;
  const declared = Object.assign({}, ...conf.assets.map((a) => a.contracts ?? {})) as Record<string, number>;
  const fc = newFactsContext(ctx, declared);
  const kept: number[] = [];
  let checked = 0;
  for (const entry of universe) {
    if (ctx.stopping.stopped) return;
    let a: AlgodAsset;
    try {
      a = await ctx.client.get<AlgodAsset>('algod', `/v2/assets/${entry.id}`, {}, 'live');
    } catch (e) {
      // Destroyed since Pact listed it: it leaves the table.
      if (!(e instanceof HttpError && e.status === 404)) log.warn('assets: lookup failed', { id: entry.id, error: (e as Error).message });
      if (!(e instanceof HttpError && e.status === 404)) kept.push(entry.id);
      continue;
    }
    kept.push(entry.id);
    const p = a.params;
    const roles = await judgeRoles(ctx, fc, p);
    const round = Number(getMeta(ctx.db, 'indexer_round') ?? 0);
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO assets(asset_id, label, category, name, unit, decimals, role_manager, role_reserve, role_freeze, role_clawback, updated_at, data_round, source)
           VALUES (@id, @label, @category, @name, @unit, @decimals, @manager, @reserve, @freeze, @clawback, @now, @round, @source)
           ON CONFLICT(asset_id) DO UPDATE SET label=excluded.label, category=excluded.category, name=excluded.name, unit=excluded.unit,
             decimals=excluded.decimals, role_manager=excluded.role_manager, role_reserve=excluded.role_reserve,
             role_freeze=excluded.role_freeze, role_clawback=excluded.role_clawback, updated_at=excluded.updated_at,
             data_round=excluded.data_round, source=excluded.source`,
        )
        .run({
          id: entry.id,
          label: entry.label,
          category: entry.category,
          name: p.name ?? null,
          unit: p['unit-name'] ?? null,
          decimals: p.decimals,
          manager: p.manager ?? null,
          reserve: p.reserve ?? null,
          freeze: p.freeze ?? null,
          clawback: p.clawback ?? null,
          now: Date.now(),
          round,
          source: entry.source ?? null,
        });
      const ins = ctx.db.prepare(
        'INSERT INTO role_status(asset_id, role, address, status, detail) VALUES (?, ?, ?, ?, ?) ON CONFLICT(asset_id, role) DO UPDATE SET address=excluded.address, status=excluded.status, detail=excluded.detail',
      );
      for (const [role, v] of Object.entries(roles)) ins.run(entry.id, role, v.address, v.status, v.detail);
      const statuses = Object.fromEntries(Object.entries(roles).map(([r, v]) => [r, v.status])) as Record<Role, RoleStatus>;
      recordAssetStatus(ctx.db, entry.id, assetStatus(statuses), statuses, round);
      if (entry.holders !== undefined) {
        ctx.db.prepare('UPDATE assets SET holders = ?, holders_capped = 0, holders_updated_at = ? WHERE asset_id = ?').run(entry.holders, Date.now(), entry.id);
      }
    })();
    if (++checked % 50 === 0) log.info('assets: progress', { checked, of: universe.length });
  }
  // Drop assets no longer tracked (left Pact's list, removed from the config, or destroyed).
  if (kept.length) {
    const placeholders = kept.map(() => '?').join(',');
    ctx.db.prepare(`DELETE FROM role_status WHERE asset_id NOT IN (${placeholders})`).run(...kept);
    ctx.db.prepare(`DELETE FROM assets WHERE asset_id NOT IN (${placeholders})`).run(...kept);
  }
  setMeta(ctx.db, 'assets_updated_at', Date.now());
  log.info('assets: roles refreshed', { assets: checked, addressesChecked: fc.facts.size, contracts: fc.verdicts.size });
  await refreshHolders(ctx, conf);
}

/** Weekly: holders with a non-zero balance (capped pages, shown as "≥"); a few assets per tick. */
async function refreshHolders(ctx: JobContext, conf: AssetsConfig): Promise<void> {
  const maxPages = conf.holders_max_pages ?? 50;
  const fixed = new Set(conf.assets.filter((a) => a.holders !== undefined).map((a) => a.id));
  // Haystack already counts holders for the tokens it knows (src/sources/haystack.ts): no need to page through them.
  for (const r of ctx.db.prepare('SELECT asset_id, data FROM asset_market WHERE updated_at > ?').all(Date.now() - WEEK) as { asset_id: number; data: string }[]) {
    if ((JSON.parse(r.data) as { holders: number | null }).holders !== null) fixed.add(r.asset_id);
  }
  const due = ctx.db
    .prepare('SELECT asset_id FROM assets WHERE holders_updated_at IS NULL OR holders_updated_at < ? ORDER BY holders_updated_at IS NOT NULL, holders_updated_at LIMIT ?')
    .all(Date.now() - WEEK, HOLDERS_PER_TICK + fixed.size) as { asset_id: number }[];
  let done = 0;
  for (const { asset_id } of due) {
    if (fixed.has(asset_id)) continue;
    if (done++ >= HOLDERS_PER_TICK || ctx.stopping.stopped) return;
    let count = 0;
    let pages = 0;
    let next: string | undefined;
    do {
      const page = await ctx.client.get<{ balances: unknown[]; 'next-token'?: string }>(
        'indexer',
        `/v2/assets/${asset_id}/balances`,
        { 'currency-greater-than': 0, limit: 1000, next },
        'live',
      );
      count += page.balances?.length ?? 0;
      pages++;
      next = page.balances?.length ? page['next-token'] : undefined;
    } while (next && pages < maxPages && !ctx.stopping.stopped);
    const capped = next ? 1 : 0;
    ctx.db.prepare('UPDATE assets SET holders = ?, holders_capped = ?, holders_updated_at = ? WHERE asset_id = ?').run(count, capped, Date.now(), asset_id);
    if (pages > 5) log.info('assets: holders counted', { asset: asset_id, holders: count, capped: !!capped, pages });
  }
}

/** Append to asset_history when the overall status differs from the last one recorded. */
export function recordAssetStatus(
  db: DB,
  assetId: number,
  status: AssetStatus,
  roles: Record<Role, RoleStatus>,
  round: number | null,
  day: string = utcDay(),
): boolean {
  const last = db.prepare('SELECT status FROM asset_history WHERE asset_id = ? ORDER BY day DESC, rowid DESC LIMIT 1').get(assetId) as
    | { status: string }
    | undefined;
  if (last?.status === status) return false;
  db.prepare('INSERT OR REPLACE INTO asset_history(asset_id, day, round, status, roles, initial) VALUES (?, ?, ?, ?, ?, ?)').run(
    assetId,
    day,
    round,
    status,
    JSON.stringify(roles),
    last ? 0 : 1,
  );
  return true;
}
