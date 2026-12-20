/**
 * NFD names (nf.domains) for the addresses the site shows: token roles, the Falcon keys behind them, the creator
 * wallets of the NFT collections, their sample NFTs' roles and the largest ALGO accounts. With a name, a reader sees who holds a key
 * ("tinyman.algo") instead of "ABC123…XYZ9".
 *
 *   GET {nfdApi}/nfd/v2/address?address=A&address=B…&limit=1&view=tiny     up to 20 addresses a request
 *
 * Only a name the address has verified is kept (the address is among the NFD's verified Algorand addresses,
 * caAlgo): anyone can point an NFD at an address, only its owner can verify it. Names are checked once a week;
 * new addresses on the next refresher pass. One request a second, a few dozen a day.
 */
import type { DB } from '../db.js';
import { httpGet } from '../net/http.js';
import { log, sleep } from '../log.js';
import type { JobContext } from '../jobs/context.js';
import { LARGE_MIN } from '../jobs/holders.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const NO_NAME_RECHECK = 2 * DAY;
const BATCH = 20;
/** Addresses (re)checked per refresher pass; a full first pass of ~2,000 takes a few passes. */
const PER_PASS = 400;
const ADDRESS = /^[A-Z2-7]{58}$/;

interface NfdTiny {
  name?: string;
  caAlgo?: string[];
}

/** The verified name of each address in one NFD answer. */
export function verifiedNames(answer: Record<string, NfdTiny[] | undefined>, asked: string[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const a of asked) {
    const hit = (answer[a] ?? []).find((n) => n.name && (n.caAlgo ?? []).includes(a));
    out.set(a, hit?.name ?? null);
  }
  return out;
}

/** Every address the export shows: tokens' roles, collections' wallets and sample NFTs, and the largest accounts. */
export function shownAddresses(db: DB): string[] {
  const set = new Set<string>();
  const add = (a: unknown) => typeof a === 'string' && ADDRESS.test(a) && set.add(a);
  for (const r of db.prepare('SELECT address, detail FROM role_status WHERE address IS NOT NULL').all() as { address: string; detail: string | null }[]) {
    add(r.address);
    for (const m of (r.detail ?? '').matchAll(/\b[A-Z2-7]{58}\b/g)) add(m[0]);
  }
  for (const r of db.prepare('SELECT data FROM collections').all() as { data: string }[]) {
    const d = JSON.parse(r.data) as { wallets?: { address?: string; detail?: string | null }[]; samples?: { roles?: Record<string, { address?: string | null }> }[] };
    for (const w of d.wallets ?? []) {
      add(w.address);
      for (const m of (w.detail ?? '').matchAll(/\b[A-Z2-7]{58}\b/g)) add(m[0]);
    }
    for (const s of d.samples ?? []) for (const role of Object.values(s.roles ?? {})) add(role?.address);
  }
  for (const r of db.prepare('SELECT address, detail FROM holders WHERE microalgos >= ?').all(LARGE_MIN) as { address: string; detail: string }[]) {
    add(r.address);
    for (const m of r.detail.matchAll(/\b[A-Z2-7]{58}\b/g)) add(m[0]);
  }
  return [...set].sort();
}

export async function refreshNfdNames(ctx: JobContext, force = false, limit = PER_PASS): Promise<void> {
  const api = ctx.cfg.nfdApi;
  if (api === 'off') return;
  const rows = ctx.db.prepare('SELECT address, name, checked_at, misses FROM nfd_names').all() as { address: string; name: string | null; checked_at: number; misses: number }[];
  const checked = new Map(rows.map((r) => [r.address, r.checked_at]));
  const known = new Map(rows.map((r) => [r.address, r.name]));
  const misses = new Map(rows.map((r) => [r.address, r.misses]));
  const now = Date.now();
  // A name is rechecked weekly; "no name" every two days, since NFD has been seen to leave names out of an answer
  // for a few minutes (2026-12-13: 272 names, then 323 for the same addresses).
  const maxAge = (a: string) => (known.get(a) ? WEEK : NO_NAME_RECHECK);
  const due = shownAddresses(ctx.db)
    .filter((a) => force || !checked.has(a) || now - checked.get(a)! > maxAge(a))
    .sort((x, y) => (checked.get(x) ?? 0) - (checked.get(y) ?? 0))
    .slice(0, limit);
  if (!due.length) return;
  const put = ctx.db.prepare(
    'INSERT INTO nfd_names(address, name, checked_at, misses) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET name=excluded.name, checked_at=excluded.checked_at, misses=excluded.misses',
  );
  let named = 0;
  for (let i = 0; i < due.length; i += BATCH) {
    if (ctx.stopping.stopped) return;
    const batch = due.slice(i, i + BATCH);
    try {
      const res = await httpGet(`${api}/nfd/v2/address?${batch.map((a) => `address=${a}`).join('&')}&limit=1&view=tiny`, 30_000);
      if (res.status === 429) {
        log.warn('nfd: rate limited, will go on later', { done: i, of: due.length });
        return;
      }
      // 404: none of these addresses has an NFD.
      const answer = res.status === 404 ? {} : res.status === 200 ? (JSON.parse(res.body.toString('utf8')) as Record<string, NfdTiny[]>) : null;
      if (!answer) throw new Error(`NFD answered ${res.status}`);
      const names = verifiedNames(answer, batch);
      const t = Date.now();
      ctx.db.transaction(() => {
        for (const [a, n] of names) {
          const before = known.get(a);
          if (!n && before && (misses.get(a) ?? 0) < 1) {
            // A known name missing from one answer: keep it, and ask again tomorrow; a second miss drops it.
            put.run(a, before, t - WEEK + DAY, 1);
            named++;
            continue;
          }
          put.run(a, n, t, 0);
          if (n) named++;
        }
      })();
    } catch (e) {
      log.warn('nfd: lookup failed, will retry later', { error: (e as Error).message });
      return;
    }
    await sleep(1000);
  }
  log.info('nfd: names checked', { checked: due.length, named });
}

/** address → verified NFD name, for the addresses that have one. */
export function loadNfdNames(db: DB): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of db.prepare('SELECT address, name FROM nfd_names WHERE name IS NOT NULL ORDER BY address').all() as { address: string; name: string }[]) out[r.address] = r.name;
  return out;
}
