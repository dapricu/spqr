/**
 * The ASA list: Pact's verified tokens (https://api.pact.fi/api/assets?is_verified=true), liquidity tokens and ALGO
 * left out. Read once a day; if Pact cannot be reached, the last list read is kept. Pact is not Nodely, so these
 * requests do not count against the Nodely budget.
 */
import { getMeta, setMeta, type DB } from '../db.js';
import { httpGet } from '../net/http.js';
import { log } from '../log.js';

const DAY = 86_400_000;
const PAGE = 1000;

export interface PactToken {
  id: number;
  name: string;
  unit: string;
}

interface PactAsset {
  on_chain_id: string;
  name: string | null;
  unit_name: string | null;
  is_verified: boolean;
  is_liquidity_token: boolean;
}

/** Pure: Pact's asset records → the tokens SPQR tracks. */
export function pactTokensFrom(results: PactAsset[]): PactToken[] {
  const seen = new Set<number>();
  const out: PactToken[] = [];
  for (const a of results) {
    const id = Number(a.on_chain_id);
    if (!a.is_verified || a.is_liquidity_token || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: (a.name ?? '').trim(), unit: (a.unit_name ?? '').trim() });
  }
  return out;
}

async function fetchPactTokens(api: string): Promise<PactToken[]> {
  const all: PactAsset[] = [];
  for (let offset = 0, page = 0; page < 50; page++) {
    const res = await httpGet(`${api}/assets?is_verified=true&limit=${PAGE}&offset=${offset}`);
    if (res.status !== 200) throw new Error(`Pact API answered ${res.status}`);
    const d = JSON.parse(res.body.toString('utf8')) as { count: number; results: PactAsset[] };
    all.push(...d.results);
    offset += d.results.length;
    if (!d.results.length || offset >= d.count) break;
  }
  return pactTokensFrom(all);
}

/** Pact's verified tokens: read at most once a day, else the copy kept in the database. */
export async function pactTokens(db: DB, api: string): Promise<PactToken[]> {
  if (api === 'off') return [];
  const cached = getMeta(db, 'pact_tokens');
  const at = Number(getMeta(db, 'pact_tokens_at') ?? 0);
  if (cached && Date.now() - at < DAY) return JSON.parse(cached) as PactToken[];
  try {
    const tokens = await fetchPactTokens(api);
    // A near-empty answer is a fault on their side, not 400 tokens leaving at once.
    const before = cached ? (JSON.parse(cached) as PactToken[]).length : 0;
    if (tokens.length < Math.max(10, before / 2)) throw new Error(`only ${tokens.length} tokens (was ${before})`);
    setMeta(db, 'pact_tokens', JSON.stringify(tokens));
    setMeta(db, 'pact_tokens_at', Date.now());
    log.info('pact: verified tokens read', { tokens: tokens.length });
    return tokens;
  } catch (e) {
    log.warn('pact: token list not read, keeping the last one', { error: (e as Error).message, kept: cached ? 'yes' : 'none' });
    return cached ? (JSON.parse(cached) as PactToken[]) : [];
  }
}
