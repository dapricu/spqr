/**
 * ASA admin roles (refresher, daily) and holder counts (weekly, spare budget).
 *   algod   GET /v2/assets/{id}                          roles, name, unit
 *   indexer GET /v2/accounts/{addr}?exclude=all          sig-type, auth-addr
 *   indexer GET /v2/accounts/{addr}/transactions         prove an application account
 *   indexer GET /v2/assets/{id}/balances                 holders (paged, capped)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { falconLookup, getMeta, setMeta } from '../db.js';
import { applicationAddress, isOffCurveAddress, ZERO_ADDRESS } from '../detect/index.js';
import { HttpError } from '../net/client.js';
import { assetStatus, ROLES, roleStatus, type AddressFacts, type AssetStatus, type Role, type RoleStatus } from '../roles.js';
import type { DB } from '../db.js';
import { utcDay } from '../log.js';
import { log } from '../log.js';
import type { JobContext } from './context.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;

export interface AssetConfigEntry {
  id: number;
  label: string;
  category: string;
  holders?: number;
  contracts?: Record<string, number>;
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

interface AlgodAsset {
  index: number;
  params: { name?: string; 'unit-name'?: string; decimals: number; manager?: string; reserve?: string; freeze?: string; clawback?: string };
}

interface IndexerAccount {
  address: string;
  'sig-type'?: string;
  'auth-addr'?: string;
}

interface IndexerTxnLite {
  'tx-type'?: string;
  'application-transaction'?: { 'application-id'?: number };
  'created-application-index'?: number;
  'inner-txns'?: IndexerTxnLite[];
}

async function accountFacts(ctx: JobContext, address: string, isFalcon: (a: string) => boolean, contracts: Record<string, number>, depth = 0): Promise<AddressFacts> {
  let acct: IndexerAccount | undefined;
  try {
    acct = (await ctx.client.get<{ account: IndexerAccount }>('indexer', `/v2/accounts/${address}`, { exclude: 'all' }, 'live')).account;
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  }
  const facts: AddressFacts = {
    address,
    exists: !!acct,
    sigType: acct?.['sig-type'] ?? null,
    authAddr: acct?.['auth-addr'] ?? null,
    isFalcon: isFalcon(address),
    offCurve: isOffCurveAddress(address),
    appId: null,
  };
  // Prove an application account: from config (checked) or from recent app calls.
  const declared = contracts[address];
  if (declared !== undefined && applicationAddress(declared) === address) facts.appId = declared;
  if (!facts.appId && !facts.sigType && !facts.authAddr && facts.exists) facts.appId = await findOwnApp(ctx, address);
  if (facts.authAddr && depth === 0) {
    facts.auth = await accountFacts(ctx, facts.authAddr, isFalcon, contracts, 1);
    // The authoriser (often a multisig) may never send anything itself: read the
    // signature on the account's own latest transaction authorised by it.
    if (!facts.sigType) facts.sigType = await lastSigTypeVia(ctx, address, facts.authAddr);
  }
  return facts;
}

interface IndexerSigned {
  sender: string;
  'confirmed-round': number;
  'auth-addr'?: string;
  signature?: { sig?: string; multisig?: unknown; logicsig?: unknown; pqsig?: unknown };
}

/** Signature type of the latest transaction `address` sent with `authAddr` as authoriser. */
async function lastSigTypeVia(ctx: JobContext, address: string, authAddr: string): Promise<string | null> {
  try {
    const page = await ctx.client.get<{ transactions: IndexerSigned[] }>('indexer', `/v2/accounts/${address}/transactions`, { limit: 50 }, 'live');
    const mine = (page.transactions ?? [])
      .filter((t) => t.sender === address && t['auth-addr'] === authAddr && t.signature)
      .sort((a, b) => b['confirmed-round'] - a['confirmed-round'])[0];
    const s = mine?.signature;
    if (!s) return null;
    return s.pqsig ? 'pqsig' : s.multisig ? 'msig' : s.logicsig ? 'lsig' : s.sig ? 'sig' : null;
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return null;
  }
}

/** Look through the address's latest transactions for an app whose escrow address it is. */
async function findOwnApp(ctx: JobContext, address: string): Promise<number | null> {
  try {
    const page = await ctx.client.get<{ transactions: IndexerTxnLite[] }>('indexer', `/v2/accounts/${address}/transactions`, { limit: 25 }, 'live');
    const ids = new Set<number>();
    const walk = (t: IndexerTxnLite) => {
      const id = t['application-transaction']?.['application-id'] || t['created-application-index'];
      if (id) ids.add(id);
      t['inner-txns']?.forEach(walk);
    };
    page.transactions?.forEach(walk);
    for (const id of ids) if (applicationAddress(id) === address) return id;
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
  }
  return null;
}

/** Daily: every curated asset's roles and their statuses. */
export async function refreshAssets(ctx: JobContext, force = false): Promise<void> {
  const conf = loadAssetsConfig(ctx.cfg.configDir);
  if (!conf.assets.length) return;
  const last = Number(getMeta(ctx.db, 'assets_updated_at') ?? 0);
  if (!force && Date.now() - last < DAY) {
    await refreshHolders(ctx, conf);
    return;
  }
  const isFalcon = falconLookup(ctx.db);
  const factsCache = new Map<string, AddressFacts>();
  const ids = conf.assets.map((a) => a.id);
  for (const entry of conf.assets) {
    if (ctx.stopping.stopped) return;
    let a: AlgodAsset;
    try {
      a = await ctx.client.get<AlgodAsset>('algod', `/v2/assets/${entry.id}`, {}, 'live');
    } catch (e) {
      log.warn('assets: lookup failed', { id: entry.id, error: (e as Error).message });
      continue;
    }
    const p = a.params;
    const verdicts: { role: string; addr: string | null; status: string; detail: string }[] = [];
    for (const role of ROLES) {
      const addr = p[role] && p[role] !== ZERO_ADDRESS ? p[role]! : null;
      let facts: AddressFacts | undefined;
      if (addr) {
        facts = factsCache.get(addr) ?? (await accountFacts(ctx, addr, isFalcon, entry.contracts ?? {}));
        factsCache.set(addr, facts);
      }
      verdicts.push({ role, addr, ...roleStatus(addr, facts) });
    }
    const round = Number(getMeta(ctx.db, 'indexer_round') ?? 0);
    ctx.db.transaction(() => {
      ctx.db
        .prepare(
          `INSERT INTO assets(asset_id, label, category, name, unit, decimals, role_manager, role_reserve, role_freeze, role_clawback, updated_at, data_round)
           VALUES (@id, @label, @category, @name, @unit, @decimals, @manager, @reserve, @freeze, @clawback, @now, @round)
           ON CONFLICT(asset_id) DO UPDATE SET label=excluded.label, category=excluded.category, name=excluded.name, unit=excluded.unit,
             decimals=excluded.decimals, role_manager=excluded.role_manager, role_reserve=excluded.role_reserve,
             role_freeze=excluded.role_freeze, role_clawback=excluded.role_clawback, updated_at=excluded.updated_at, data_round=excluded.data_round`,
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
        });
      const ins = ctx.db.prepare(
        'INSERT INTO role_status(asset_id, role, address, status, detail) VALUES (?, ?, ?, ?, ?) ON CONFLICT(asset_id, role) DO UPDATE SET address=excluded.address, status=excluded.status, detail=excluded.detail',
      );
      for (const v of verdicts) ins.run(entry.id, v.role, v.addr, v.status, v.detail);
      const roles = Object.fromEntries(verdicts.map((v) => [v.role, v.status])) as Record<Role, RoleStatus>;
      recordAssetStatus(ctx.db, entry.id, assetStatus(roles), roles, round);
      if (entry.holders !== undefined) {
        ctx.db.prepare('UPDATE assets SET holders = ?, holders_capped = 0, holders_updated_at = ? WHERE asset_id = ?').run(entry.holders, Date.now(), entry.id);
      }
    })();
  }
  // Drop assets removed from the config.
  const placeholders = ids.map(() => '?').join(',');
  ctx.db.prepare(`DELETE FROM role_status WHERE asset_id NOT IN (${placeholders})`).run(...ids);
  ctx.db.prepare(`DELETE FROM assets WHERE asset_id NOT IN (${placeholders})`).run(...ids);
  setMeta(ctx.db, 'assets_updated_at', Date.now());
  log.info('assets: roles refreshed', { assets: conf.assets.length, addressesChecked: factsCache.size });
  await refreshHolders(ctx, conf);
}

/** Weekly, from spare budget: holders with a non-zero balance (capped pages, shown as "≥"). */
async function refreshHolders(ctx: JobContext, conf: AssetsConfig): Promise<void> {
  const maxPages = conf.holders_max_pages ?? 50;
  const due = ctx.db
    .prepare('SELECT asset_id FROM assets WHERE holders_updated_at IS NULL OR holders_updated_at < ? ORDER BY holders_updated_at IS NOT NULL, holders_updated_at LIMIT 1')
    .all(Date.now() - WEEK) as { asset_id: number }[];
  for (const { asset_id } of due) {
    const entry = conf.assets.find((a) => a.id === asset_id);
    if (!entry || entry.holders !== undefined) continue;
    if (!ctx.client.budget.allows('backfill')) return;
    let count = 0;
    let pages = 0;
    let next: string | undefined;
    do {
      const page = await ctx.client.get<{ balances: unknown[]; 'next-token'?: string }>(
        'indexer',
        `/v2/assets/${asset_id}/balances`,
        { 'currency-greater-than': 0, limit: 1000, next },
        'backfill',
      );
      count += page.balances?.length ?? 0;
      pages++;
      next = page.balances?.length ? page['next-token'] : undefined;
    } while (next && pages < maxPages && !ctx.stopping.stopped);
    const capped = next ? 1 : 0;
    ctx.db.prepare('UPDATE assets SET holders = ?, holders_capped = ?, holders_updated_at = ? WHERE asset_id = ?').run(count, capped, Date.now(), asset_id);
    log.info('assets: holders counted', { asset: asset_id, holders: count, capped: !!capped, pages });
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
