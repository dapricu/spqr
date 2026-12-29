/**
 * The list of NFT collections, kept by the server from Statto (owner, 2026-12-29: "autorizo al servidor"), once a
 * week: Statto's top 1000 by all-time volume, plus Lumi Rogue Ankhs, with the creator wallets Statto lists for each
 * (owner's rule of 2026-12-15: a collection that falls out of the top 1000 is removed from SPQR).
 *
 * Statto has no public REST API; its agent feed (https://www.statto.xyz/mcp, JSON-RPC, no key) is what its connector
 * uses. Per run: 10 search_collections calls (100 each, by all-time volume) and one get_collection per new entrant
 * (and for the Ankhs if they are outside the top). The result goes to var/collections.json next to the database,
 * which wins over config/collections.json whenever its `read` day is later (loadCollectionsConfig). The server then
 * checks new entrants at once and drops the removed ones on its next collections pass (src/jobs/collections.ts).
 *
 * A short or failed reading changes nothing: the list is only written from a complete top 1000.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getMeta, setMeta } from '../db.js';
import { isValidAddress } from '../detect/index.js';
import { log, utcDay } from '../log.js';
import type { JobContext } from '../jobs/context.js';
import type { CollectionConfigEntry, CollectionsConfig } from '../jobs/collections.js';

export const STATTO_FEED = 'https://www.statto.xyz/mcp';
export const TOP = 1000;
/** Lumi Rogue Ankhs (owner, 2026-12-13). */
export const ALWAYS_KEEP: ReadonlySet<number> = new Set([20052]);
const WEEK = 7 * 86_400_000;
const RETRY_AFTER = 6 * 3_600_000;

export interface RankRow {
  statto_id: number;
  name: string;
  creator: string | null;
  size: number | null;
  volume_algo: number;
}
export interface NewInfo {
  standard: string | null;
  wallets: string[];
  name?: string;
  creator?: string | null;
  size?: number | null;
  volume_algo?: number;
}

/** Collection names as SPQR shows them: no emoji (pictographs, their joiners and variation selectors). */
export function cleanName(s: string): string {
  return s.replace(/[\p{Extended_Pictographic}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu, '').replace(/\s+/g, ' ').trim() || s.trim();
}

/** Call one tool of Statto's agent feed. */
export async function stattoTool<T>(name: string, args: Record<string, unknown>, fetchFn: typeof fetch = fetch): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(STATTO_FEED, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'SPQR (spqr.lumirogue.com)' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Statto ${name}: HTTP ${res.status}`);
      const j = (await res.json()) as { result?: { structuredContent?: T; content?: { type: string; text: string }[]; isError?: boolean }; error?: { message: string } };
      if (j.error) throw new Error(`Statto ${name}: ${j.error.message}`);
      if (!j.result || j.result.isError) throw new Error(`Statto ${name}: ${j.result?.content?.[0]?.text ?? 'no result'}`);
      return j.result.structuredContent ?? (JSON.parse(j.result.content?.[0]?.text ?? 'null') as T);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Statto's top `n` collections by all-time volume, in rank order. Throws unless all `n` came back. */
export async function readStattoTop(n = TOP, fetchFn: typeof fetch = fetch): Promise<RankRow[]> {
  const rows: RankRow[] = [];
  const seen = new Set<number>();
  for (let offset = 0; offset < n; offset += 100) {
    const page = await stattoTool<{ collections: { id: number; name: string; creator: string | null; size: number | null; volume_algo: number | null }[] }>(
      'search_collections', { period: 'all', sort: 'volume', limit: 100, offset }, fetchFn);
    if (!page.collections?.length) break;
    for (const c of page.collections) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      rows.push({ statto_id: c.id, name: cleanName(c.name ?? ''), creator: c.creator ? cleanName(c.creator) : null, size: c.size ?? null, volume_algo: Math.round(c.volume_algo ?? 0) });
    }
  }
  if (rows.length < n) throw new Error(`Statto returned ${rows.length} collections, fewer than the top ${n}: list left as it was`);
  return rows.slice(0, n);
}

/**
 * The new list (tools/collections_update.py's rules): the top stays, refreshed; new entrants come with their wallets
 * (one without any is left out until Statto lists them); the rest go, except the ones always kept.
 */
export function mergeCollections(conf: CollectionsConfig, top: RankRow[], info: Map<number, NewInfo>, read: string) {
  const have = new Map(conf.collections.map((c) => [c.statto_id, c]));
  const out: CollectionConfigEntry[] = [];
  const added: number[] = [];
  const skipped: number[] = [];
  for (const r of top) {
    const old = have.get(r.statto_id);
    if (old) {
      out.push({ ...old, name: r.name || old.name, ...(r.creator ? { creator: r.creator } : {}), ...(r.size !== null ? { size: r.size } : {}), volume_algo: r.volume_algo });
      continue;
    }
    const n = info.get(r.statto_id);
    const wallets = (n?.wallets ?? []).filter(isValidAddress);
    if (!wallets.length) {
      skipped.push(r.statto_id);
      continue;
    }
    out.push({
      statto_id: r.statto_id, name: r.name, ...(r.creator ? { creator: r.creator } : {}), ...(n?.standard ? { standard: n.standard } : {}),
      ...(r.size !== null ? { size: r.size } : {}), volume_algo: r.volume_algo, url: `https://www.statto.xyz/collections/${r.statto_id}`, wallets,
    });
    added.push(r.statto_id);
  }
  const inTop = new Set(top.map((r) => r.statto_id));
  for (const id of ALWAYS_KEEP) {
    const old = have.get(id);
    if (inTop.has(id) || !old) continue;
    const n = info.get(id);
    out.push({ ...old, ...(n?.volume_algo !== undefined ? { volume_algo: n.volume_algo } : {}), ...(n?.size ? { size: n.size } : {}) });
  }
  const removed = [...have.keys()].filter((id) => !out.some((c) => c.statto_id === id)).sort((a, b) => a - b);
  out.sort((a, b) => (b.volume_algo ?? 0) - (a.volume_algo ?? 0));
  const next: CollectionsConfig = {
    ...conf,
    source: `Statto (statto.xyz): the top ${TOP} collections by all-time volume, and Lumi Rogue Ankhs`,
    read,
    collections: out,
  };
  return { conf: next, added, removed, skipped };
}

/** Where the server keeps the list it reads itself: next to the database (var/, writable on the server). */
export const serverListPath = (dbPath: string) => join(dirname(dbPath), 'collections.json');

/** Read Statto and rewrite the list, once a week (or now, with force). Returns whether the list was written. */
export async function refreshCollectionList(ctx: Pick<JobContext, 'db' | 'cfg' | 'stopping'>, force = false, fetchFn: typeof fetch = fetch): Promise<boolean> {
  const now = Date.now();
  const last = Number(getMeta(ctx.db, 'collections_list_read_at') ?? 0);
  const tried = Number(getMeta(ctx.db, 'collections_list_tried_at') ?? 0);
  if (!force && (now - last < WEEK || now - tried < RETRY_AFTER)) return false;
  setMeta(ctx.db, 'collections_list_tried_at', now);
  try {
    const { loadCollectionsConfig } = await import('../jobs/collections.js');
    const conf = loadCollectionsConfig(ctx.cfg.configDir, dirname(ctx.cfg.dbPath));
    const top = await readStattoTop(TOP, fetchFn);
    const have = new Set(conf.collections.map((c) => c.statto_id));
    const info = new Map<number, NewInfo>();
    const ask = [...top.filter((r) => !have.has(r.statto_id)).map((r) => r.statto_id), ...[...ALWAYS_KEEP].filter((id) => !top.some((r) => r.statto_id === id))];
    for (const id of ask) {
      if (ctx.stopping.stopped) return false;
      const c = await stattoTool<{ standard: string | null; creator_wallets?: string[]; size?: number | null; volume_algo?: { all?: number } }>('get_collection', { collection_id: id }, fetchFn);
      info.set(id, { standard: c.standard ?? null, wallets: c.creator_wallets ?? [], size: c.size ?? null, volume_algo: Math.round(c.volume_algo?.all ?? 0) });
    }
    const r = mergeCollections(conf, top, info, utcDay(now));
    const path = serverListPath(ctx.cfg.dbPath);
    writeFileSync(`${path}.tmp`, JSON.stringify(r.conf, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
    setMeta(ctx.db, 'collections_list_read_at', now);
    log.info('statto: collection list refreshed', { collections: r.conf.collections.length, added: r.added.length, removed: r.removed.length, skipped: r.skipped.length, asked: ask.length });
    return true;
  } catch (e) {
    log.warn('statto: collection list not refreshed, trying again later', { error: (e as Error).message });
    return false;
  }
}

/** The later of two lists by their `read` day (the server's own reading, or the one shipped in config/). */
export function laterList(a: CollectionsConfig | null, b: CollectionsConfig | null): CollectionsConfig | null {
  if (!a) return b;
  if (!b) return a;
  return (b.read ?? '') > (a.read ?? '') ? b : a;
}

export function readListFile(path: string): CollectionsConfig | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as CollectionsConfig;
  } catch {
    return null;
  }
}
