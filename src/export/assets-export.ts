/** assets.json: curated ASAs with role statuses and an overall status. */
import type { DB } from '../db.js';
import { assetStatus, ROLES, type Role, type RoleStatus } from '../roles.js';

interface AssetRow {
  asset_id: number;
  label: string;
  category: string;
  name: string | null;
  unit: string | null;
  holders: number | null;
  holders_capped: number;
  updated_at: number | null;
}

/** `order`: asset ids in curated (config) order; others follow by id. */
export function assetsExport(db: DB, order: number[] = []) {
  const rank = (id: number) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length + id : i;
  };
  const rows = (db.prepare('SELECT * FROM assets').all() as AssetRow[]).sort((a, b) => rank(a.asset_id) - rank(b.asset_id));
  const roleRows = db.prepare('SELECT asset_id, role, address, status, detail FROM role_status').all() as {
    asset_id: number;
    role: Role;
    address: string | null;
    status: RoleStatus;
    detail: string | null;
  }[];
  const assets = rows.map((a) => {
    const roles = Object.fromEntries(
      ROLES.map((r) => {
        const x = roleRows.find((rr) => rr.asset_id === a.asset_id && rr.role === r);
        return [r, { status: x?.status ?? 'unknown', address: x?.address ?? null, detail: x?.detail ?? null }];
      }),
    ) as Record<Role, { status: RoleStatus; address: string | null; detail: string | null }>;
    const status = assetStatus(Object.fromEntries(ROLES.map((r) => [r, roles[r].status])) as Record<Role, RoleStatus>);
    return {
      id: a.asset_id,
      label: a.label,
      name: a.name,
      unit: a.unit,
      category: a.category,
      holders: a.holders,
      holders_capped: !!a.holders_capped,
      roles,
      status,
    };
  });
  const updated = rows.reduce((m, a) => Math.max(m, a.updated_at ?? 0), 0);
  return {
    assets,
    updated_at: updated ? new Date(updated).toISOString() : null,
    totals: {
      tracked: assets.length,
      ready: assets.filter((a) => a.status === 'ready').length,
      exposed: assets.filter((a) => a.roles.manager.status === 'ed25519' || a.roles.clawback.status === 'ed25519').length,
    },
  };
}
