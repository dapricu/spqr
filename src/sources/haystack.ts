/**
 * Market data for the tracked tokens from Haystack's API (https://api.hay.app/api, TxnLab): price, market cap,
 * TVL, 24-hour volume, holders, logo and Pera's verification tier. Read once a day, ten tokens a request (about
 * 45 requests for 450 tokens), with Haystack's public free-tier key unless AQR_HAYSTACK_KEY gives another.
 * Haystack is not Nodely, so none of this counts against the Nodely budget; its holder counts also spare the
 * weekly holder count on Nodely.
 */
import { getMeta, setMeta, type DB } from '../db.js';
import { httpGet } from '../net/http.js';
import { log, sleep } from '../log.js';
import type { JobContext } from '../jobs/context.js';

const DAY = 86_400_000;

export interface MarketData {
  price_usd: number | null;
  /** 0 to 1: how hard the price is to move (Haystack). */
  confidence: number | null;
  market_cap: number | null;
  tvl: number | null;
  volume24h: number | null;
  holders: number | null;
  image: string | null;
  /** Pera's verification tier: trusted, verified or suspicious. */
  pera: string | null;
  /** Haystack's moderation flag or its warning about manipulated trading: then no value is counted. */
  flagged: boolean;
}

interface HayAsset {
  id: number;
  image?: string;
  verified?: string;
  price?: { usdPrice?: number };
  priceConfidence?: number;
  mktData?: { marketCap?: number; tvl?: number; volume24h?: number; holders?: number };
  moderation?: { flagged?: boolean };
  marketSignals?: unknown;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Pure: one Haystack asset record → what SPQR keeps. */
export function marketFrom(a: HayAsset): MarketData {
  return {
    price_usd: num(a.price?.usdPrice),
    confidence: num(a.priceConfidence),
    market_cap: num(a.mktData?.marketCap),
    tvl: num(a.mktData?.tvl),
    volume24h: num(a.mktData?.volume24h),
    holders: num(a.mktData?.holders),
    image: typeof a.image === 'string' && /^https:\/\//.test(a.image) ? a.image : null,
    pera: typeof a.verified === 'string' ? a.verified : null,
    flagged: !!a.moderation?.flagged || !!a.marketSignals,
  };
}

/** At most this many times the token's liquidity: beyond it a cap is a thin pool's price times a huge supply. */
const MAX_CAP_TO_TVL = 500;

/**
 * A market cap SPQR believes, or null: none for flagged assets, prices too thin to trust (confidence below 0.3)
 * or caps out of all proportion to the token's liquidity (some read in the billions on a few hundred dollars).
 */
export function credibleCap(m: MarketData | undefined | null): number | null {
  if (!m || m.flagged || m.market_cap === null || (m.confidence ?? 0) < 0.3) return null;
  if (!m.tvl || m.market_cap > m.tvl * MAX_CAP_TO_TVL) return null;
  return m.market_cap;
}

export const countedCap = (m: MarketData | undefined | null): number => credibleCap(m) ?? 0;

export function loadMarket(db: DB): Map<number, MarketData> {
  const rows = db.prepare('SELECT asset_id, data FROM asset_market').all() as { asset_id: number; data: string }[];
  return new Map(rows.map((r) => [r.asset_id, JSON.parse(r.data) as MarketData]));
}

/** Daily: market data for every tracked token. */
export async function refreshMarket(ctx: JobContext, force = false): Promise<void> {
  const { haystackApi: api, haystackKey: key } = ctx.cfg;
  if (api === 'off') return;
  const last = Number(getMeta(ctx.db, 'market_updated_at') ?? 0);
  if (!force && Date.now() - last < DAY) return;
  const ids = (ctx.db.prepare('SELECT asset_id FROM assets ORDER BY asset_id').all() as { asset_id: number }[]).map((r) => r.asset_id);
  if (!ids.length) return;
  const put = ctx.db.prepare(
    'INSERT INTO asset_market(asset_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(asset_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at',
  );
  let got = 0;
  for (let i = 0; i < ids.length; i += 10) {
    if (ctx.stopping.stopped) return;
    const batch = ids.slice(i, i + 10);
    const url = `${api}/assets?${batch.map((id) => `asset=${id}`).join('&')}`;
    try {
      const res = await httpGet(url, 30_000, { 'x-api-key': key });
      if (res.status === 429) {
        log.warn('haystack: rate limited, will finish tomorrow', { done: got, of: ids.length });
        return;
      }
      if (res.status !== 200) throw new Error(`Haystack answered ${res.status}`);
      const d = JSON.parse(res.body.toString('utf8')) as { assets?: HayAsset[] };
      const now = Date.now();
      ctx.db.transaction(() => {
        for (const a of d.assets ?? []) {
          put.run(Number(a.id), JSON.stringify(marketFrom(a)), now);
          got++;
        }
      })();
    } catch (e) {
      log.warn('haystack: batch failed', { from: batch[0], error: (e as Error).message });
    }
    await sleep(1500);
  }
  setMeta(ctx.db, 'market_updated_at', Date.now());
  log.info('haystack: market data read', { assets: got, of: ids.length });
}
