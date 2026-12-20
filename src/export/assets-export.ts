/** assets.json: tracked ASAs (Pact's verified tokens and the config's) with role statuses and an overall status. */
import type { DB } from '../db.js';
import { assetStatus, ROLES, type Role, type RoleStatus } from '../roles.js';
import { countedCap, credibleCap, loadMarket } from '../sources/haystack.js';

interface AssetRow {
  asset_id: number;
  label: string;
  category: string;
  name: string | null;
  unit: string | null;
  holders: number | null;
  holders_capped: number;
  updated_at: number | null;
  source: string | null;
}

/** `order`: asset ids in curated (config) order; others follow by id. */
export function assetsExport(db: DB, order: number[] = []) {
  const rank = (id: number) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length + id : i;
  };
  const rows = (db.prepare('SELECT * FROM assets').all() as AssetRow[]).sort((a, b) => rank(a.asset_id) - rank(b.asset_id));
  const market = loadMarket(db);
  const roleRows = db.prepare('SELECT asset_id, role, address, status, detail FROM role_status').all() as {
    asset_id: number;
    role: Role;
    address: string | null;
    status: RoleStatus;
    detail: string | null;
  }[];
  const histRows = db.prepare('SELECT asset_id, day, status, initial FROM asset_history ORDER BY asset_id, day, rowid').all() as {
    asset_id: number;
    day: string;
    status: string;
    initial: number;
  }[];
  const assets = rows.map((a) => {
    const roles = Object.fromEntries(
      ROLES.map((r) => {
        const x = roleRows.find((rr) => rr.asset_id === a.asset_id && rr.role === r);
        return [r, { status: x?.status ?? 'unknown', address: x?.address ?? null, detail: x?.detail ?? null }];
      }),
    ) as Record<Role, { status: RoleStatus; address: string | null; detail: string | null }>;
    const status = assetStatus(Object.fromEntries(ROLES.map((r) => [r, roles[r].status])) as Record<Role, RoleStatus>);
    const history = histRows.filter((h) => h.asset_id === a.asset_id);
    const current = history.filter((h) => h.status === status).at(-1);
    return {
      id: a.asset_id,
      label: a.label,
      name: a.name,
      unit: a.unit,
      category: a.category,
      source: a.source ?? 'curated',
      holders: market.get(a.asset_id)?.holders ?? a.holders,
      holders_capped: market.get(a.asset_id)?.holders != null ? false : !!a.holders_capped,
      market: market.has(a.asset_id) ? { ...market.get(a.asset_id)!, cap: credibleCap(market.get(a.asset_id)) } : null,
      roles,
      status,
      /** Day the current status was first recorded; null before the first daily check. */
      status_since: current ? current.day : null,
      /** Whether status_since is the day monitoring began rather than a real change. */
      status_since_is_first_check: current ? !!current.initial : null,
      history: history.slice(-10).map((h) => ({ day: h.day, status: h.status, initial: !!h.initial })),
    };
  });
  const updated = rows.reduce((m, a) => Math.max(m, a.updated_at ?? 0), 0);
  const label = new Map(rows.map((r) => [r.asset_id, r.label]));
  const recent = histRows
    .filter((h) => !h.initial && label.has(h.asset_id))
    .sort((x, y) => (x.day < y.day ? 1 : x.day > y.day ? -1 : 0))
    .slice(0, 10)
    .map((h) => {
      const prev = histRows.filter((p) => p.asset_id === h.asset_id && p.day < h.day).at(-1);
      return { asset_id: h.asset_id, label: label.get(h.asset_id)!, day: h.day, from: prev?.status ?? null, to: h.status };
    });
  return {
    assets,
    recent_changes: recent,
    updated_at: updated ? new Date(updated).toISOString() : null,
    totals: {
      tracked: assets.length,
      ready: assets.filter((a) => a.status === 'ready').length,
      // The same count as the table's Exposed and Partial filters (and as the collections').
      exposed: assets.filter((a) => a.status === 'exposed' || a.status === 'partial').length,
      check_contract: assets.filter((a) => a.status === 'check_contract').length,
      from_pact: assets.filter((a) => a.source === 'pact').length,
      /** Market cap in USD (Haystack; thin or flagged prices left out), by status. */
      value_usd: (() => {
        const sum = (f: (a: (typeof assets)[number]) => boolean) => Math.round(assets.filter(f).reduce((n, a) => n + countedCap(a.market ?? undefined), 0));
        return {
          tracked: sum(() => true),
          ready: sum((a) => a.status === 'ready'),
          exposed: sum((a) => a.status === 'exposed' || a.status === 'partial'),
        };
      })(),
    },
  };
}
