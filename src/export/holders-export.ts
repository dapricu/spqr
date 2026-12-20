/** holders.json: the largest ALGO accounts and the ALGO in consensus, by who controls them (src/jobs/holders.ts). */
import { TOTAL_ALGO } from '../config.js';
import { getMeta, type DB } from '../db.js';
import { LARGE_MIN } from '../jobs/holders.js';
import { overallStatus, type AssetStatus, type RoleStatus } from '../roles.js';

/** How the figures group the kinds of key. */
export type HolderGroup = 'falcon' | 'ordinary' | 'contract' | 'unknown';

export const groupOf = (s: RoleStatus): HolderGroup =>
  s === 'falcon' ? 'falcon' : s === 'ed25519' || s === 'open' ? 'ordinary' : s === 'contract' || s === 'locked' ? 'contract' : 'unknown';

interface Row { address: string; microalgos: number; online: number; status: RoleStatus; detail: string }

type Groups = Record<HolderGroup, { accounts: number; microalgos: number }>;

function groups(rows: Row[]): Groups {
  const g: Groups = { falcon: { accounts: 0, microalgos: 0 }, ordinary: { accounts: 0, microalgos: 0 }, contract: { accounts: 0, microalgos: 0 }, unknown: { accounts: 0, microalgos: 0 } };
  for (const r of rows) {
    const x = g[groupOf(r.status)];
    x.accounts++;
    x.microalgos += r.microalgos;
  }
  return g;
}

export interface HoldersExport {
  updated_at: string | null;
  large_min_microalgos: number;
  supply_microalgos: number;
  /** The N largest accounts together. */
  top: { n: number; microalgos: number; share_pct: number; falcon_accounts: number }[];
  consensus: { accounts: number; microalgos: number; share_of_supply_pct: number; falcon_share_pct: number; groups: Groups } | null;
  consensus_history: { day: string; falcon_share_pct: number; falcon_accounts: number; accounts: number }[];
  large_groups: Groups;
  accounts: { rank: number; address: string; algo: number; share_pct: number; online: boolean; status: AssetStatus; key: RoleStatus; detail: string }[];
}

export function holdersExport(db: DB): HoldersExport {
  const at = Number(getMeta(db, 'holders_updated_at') ?? 0);
  const rows = db.prepare('SELECT address, microalgos, online, status, detail FROM holders ORDER BY microalgos DESC, address').all() as Row[];
  const share = (m: number) => (100 * m) / TOTAL_ALGO;
  const sum = (rs: Row[]) => rs.reduce((s, r) => s + r.microalgos, 0);
  const large = rows.filter((r) => r.microalgos >= LARGE_MIN);
  const online = rows.filter((r) => r.online);
  const g = groups(online);
  const stake = sum(online);
  return {
    updated_at: at ? new Date(at).toISOString() : null,
    large_min_microalgos: LARGE_MIN,
    supply_microalgos: TOTAL_ALGO,
    top: [10, 100].filter((n) => large.length >= n).map((n) => {
      const t = large.slice(0, n);
      return { n, microalgos: sum(t), share_pct: share(sum(t)), falcon_accounts: t.filter((r) => r.status === 'falcon').length };
    }),
    consensus: online.length ? { accounts: online.length, microalgos: stake, share_of_supply_pct: share(stake), falcon_share_pct: (100 * g.falcon.microalgos) / stake, groups: g } : null,
    consensus_history: (db.prepare('SELECT day, accounts, microalgos, falcon_accounts, falcon_microalgos FROM consensus_snapshot ORDER BY day').all() as { day: string; accounts: number; microalgos: number; falcon_accounts: number; falcon_microalgos: number }[])
      .map((r) => ({ day: r.day, falcon_share_pct: r.microalgos ? (100 * r.falcon_microalgos) / r.microalgos : 0, falcon_accounts: r.falcon_accounts, accounts: r.accounts })),
    large_groups: groups(large),
    accounts: large.map((r, i) => ({
      rank: i + 1, address: r.address, algo: Math.round(r.microalgos / 1e6), share_pct: Math.round(share(r.microalgos) * 1e4) / 1e4, online: !!r.online,
      status: overallStatus([r.status]), key: r.status, detail: r.detail,
    })),
  };
}
