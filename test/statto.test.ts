/** The weekly list of NFT collections from Statto's agent feed (src/sources/statto.ts), with a fake feed. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getMeta, openDb } from '../src/db.js';
import { loadCollectionsConfig } from '../src/jobs/collections.js';
import { cleanName, mergeCollections, readStattoTop, refreshCollectionList, type RankRow } from '../src/sources/statto.js';

const WALLET = 'LUMIWYDNAGSXEDVIGQTATT3UAJY2Y3YCWVFGLKPXCJTFPGTO5RUKIGIMBM'; // a valid address

/** A fake of Statto's feed: `n` collections ranked by volume, and get_collection for any id. */
function feed(n: number, calls: { name: string; args: Record<string, unknown> }[] = []): typeof fetch {
  return (async (_url: unknown, init?: { body?: string }) => {
    const { params } = JSON.parse(init!.body!) as { params: { name: string; arguments: Record<string, number> } };
    calls.push({ name: params.name, args: params.arguments });
    let out: unknown;
    if (params.name === 'search_collections') {
      const { offset, limit } = params.arguments as { offset: number; limit: number };
      out = { collections: Array.from({ length: Math.max(0, Math.min(limit, n - offset)) }, (_, i) => ({ id: offset + i + 1, name: `C${offset + i + 1} \u{1F680}`, creator: 'Maker', size: 100, volume_algo: 1e6 - (offset + i) + 0.4 })) };
    } else out = { standard: 'arc69', creator_wallets: [WALLET], size: 1001, volume_algo: { all: 9525.2 } };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: out, content: [{ type: 'text', text: JSON.stringify(out) }] } }), { status: 200 });
  }) as typeof fetch;
}

describe('Statto collection list', () => {
  it('names lose their emoji', () => {
    expect(cleanName('Alchemon \u{1F525}\u{FE0F}')).toBe('Alchemon');
    expect(cleanName('\u{1F680}')).toBe('\u{1F680}'); // nothing left: keep what there was
  });

  it('reads the top in pages of 100 and refuses a short answer', async () => {
    const top = await readStattoTop(1000, feed(1200));
    expect(top).toHaveLength(1000);
    expect(top[0]).toEqual({ statto_id: 1, name: 'C1', creator: 'Maker', size: 100, volume_algo: 1000000 });
    await expect(readStattoTop(1000, feed(950))).rejects.toThrow(/fewer than the top 1000/);
  });

  it('keeps the top, adds new entrants with their wallets, drops the rest but the Ankhs', () => {
    const conf = { read: '2026-12-15', collections: [
      { statto_id: 1, name: 'Old name', wallets: [WALLET], volume_algo: 5 },
      { statto_id: 7, name: 'Fell out', wallets: [WALLET], volume_algo: 4 },
      { statto_id: 20052, name: 'Lumi Rogue Ankhs', wallets: [WALLET], volume_algo: 9456 },
    ] };
    const top: RankRow[] = [
      { statto_id: 1, name: 'New name', creator: 'Maker', size: 10, volume_algo: 900 },
      { statto_id: 2, name: 'Newcomer', creator: null, size: null, volume_algo: 800 },
      { statto_id: 3, name: 'No wallets yet', creator: null, size: null, volume_algo: 700 },
    ];
    const info = new Map([[2, { standard: 'arc3', wallets: [WALLET, 'not an address'] }], [3, { standard: null, wallets: [] }], [20052, { standard: 'arc69', wallets: [WALLET], volume_algo: 9525 }]]);
    const r = mergeCollections(conf, top, info, '2026-12-29');
    expect(r.conf.collections.map((c) => [c.statto_id, c.name, c.volume_algo])).toEqual([[20052, 'Lumi Rogue Ankhs', 9525], [1, 'New name', 900], [2, 'Newcomer', 800]]);
    expect(r.conf.collections.find((c) => c.statto_id === 2)!.wallets).toEqual([WALLET]);
    expect(r).toMatchObject({ added: [2], removed: [7], skipped: [3] });
    expect(r.conf.read).toBe('2026-12-29');
  });

  it('writes the server list, which wins over the shipped one while it is later', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spqr-statto-'));
    const configDir = join(dir, 'config');
    const varDir = join(dir, 'var');
    for (const d of [configDir, varDir]) (await import('node:fs')).mkdirSync(d);
    writeFileSync(join(configDir, 'collections.json'), JSON.stringify({ read: '2026-12-15', collections: [{ statto_id: 20052, name: 'Lumi Rogue Ankhs', wallets: [WALLET], volume_algo: 9456 }] }));
    const db = openDb(':memory:');
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const ctx = { db, cfg: { configDir, dbPath: join(varDir, 'aqr.sqlite') }, stopping: { stopped: false } } as never;
    expect(await refreshCollectionList(ctx, false, feed(1000, calls))).toBe(true);
    expect(calls.filter((c) => c.name === 'search_collections')).toHaveLength(10);
    expect(calls.filter((c) => c.name === 'get_collection')).toHaveLength(1001); // 1000 new, and the Ankhs outside the top
    const list = loadCollectionsConfig(configDir, varDir);
    expect(list.collections).toHaveLength(1001);
    expect(list.collections.find((c) => c.statto_id === 20052)!.volume_algo).toBe(9525);
    expect(getMeta(db, 'collections_list_read_at')).toBeTruthy();
    // A week has not passed: nothing is read again.
    expect(await refreshCollectionList(ctx, false, feed(1000, calls))).toBe(false);
    // The shipped list wins again once it is later.
    writeFileSync(join(configDir, 'collections.json'), JSON.stringify({ read: '2099-01-01', collections: [] }));
    expect(loadCollectionsConfig(configDir, varDir).collections).toHaveLength(0);
  });
});

