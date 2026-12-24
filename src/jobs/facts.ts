/**
 * Who controls an address, read on-chain (shared by the ASA and NFT-collection checks):
 *   indexer GET /v2/accounts/{addr}?exclude=all          sig-type, auth-addr
 *   indexer GET /v2/accounts/{addr}/transactions         prove an application account; the authoriser's signature
 * plus, for contracts, src/contracts.ts. One FactsContext per refresh run caches every address and contract.
 */
import { pqKeyLookup } from '../db.js';
import { applicationAddress, classifyTxn, isOffCurveAddress, pqFamily, ZERO_ADDRESS, type IndexerTxn } from '../detect/index.js';
import { HttpError } from '../net/client.js';
import { contractVerdictFor, loadContractReviews, type ContractReview } from '../contracts.js';
import { ROLES, roleStatus, type AddressFacts, type Role, type RoleVerdict } from '../roles.js';
import type { JobContext } from './context.js';

export interface FactsContext {
  isFalcon: (address: string) => boolean;
  /** Addresses proven (or declared in config, then verified) to be application accounts. */
  declared: Record<string, number>;
  reviews: ContractReview[];
  facts: Map<string, AddressFacts>;
  verdicts: Map<string, RoleVerdict | undefined>;
}

export function newFactsContext(ctx: JobContext, declared: Record<string, number> = {}): FactsContext {
  return { isFalcon: pqKeyLookup(ctx.db), declared, reviews: loadContractReviews(ctx.cfg.configDir), facts: new Map(), verdicts: new Map() };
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

interface IndexerSigned {
  sender: string;
  'confirmed-round': number;
  'auth-addr'?: string;
  signature?: { sig?: string; multisig?: unknown; logicsig?: unknown; pqsig?: unknown };
}

/**
 * Facts about an address. `withContracts`: also judge the contract behind an application or LogicSig account
 * (src/contracts.ts); the keys a contract involves are judged without it, so checks never recurse.
 */
export async function accountFacts(ctx: JobContext, fc: FactsContext, address: string, depth = 0, withContracts = true): Promise<AddressFacts> {
  const cacheKey = `${withContracts ? 'c' : 'p'}:${depth}:${address}`;
  const hit = fc.facts.get(cacheKey);
  if (hit) return hit;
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
    isFalcon: fc.isFalcon(address),
    offCurve: isOffCurveAddress(address),
    appId: null,
  };
  // Prove an application account: from config (checked) or from recent app calls.
  const declared = fc.declared[address];
  if (declared !== undefined && applicationAddress(declared) === address) facts.appId = declared;
  if (!facts.appId && !facts.sigType && !facts.authAddr && facts.exists) facts.appId = await findOwnApp(ctx, address);
  if (facts.authAddr && depth === 0) {
    facts.auth = await accountFacts(ctx, fc, facts.authAddr, 1, withContracts);
    // The authoriser (often a multisig) may never send anything itself: read the
    // signature on the account's own latest transaction authorised by it.
    if (!facts.sigType) facts.sigType = await lastSigTypeVia(ctx, address, facts.authAddr);
    // A post-quantum signature from a key SPQR has not seen yet (history still filling in): prove it from the signature.
    if (facts.sigType === 'pqsig' && !facts.auth.isFalcon && (await falconBySignature(ctx, address, facts.authAddr))) facts.auth.isFalcon = true;
  } else if (!facts.authAddr && facts.sigType === 'pqsig' && !facts.isFalcon) {
    facts.isFalcon = await falconBySignature(ctx, address, address);
  }
  if (withContracts && !facts.isFalcon && !facts.authAddr) {
    if (facts.appId) facts.contract = await contractOnce(ctx, fc, `app:${facts.appId}`, { appId: facts.appId });
    else if (facts.sigType === 'lsig') facts.contract = await contractOnce(ctx, fc, `lsig:${address}`, { lsig: address });
  }
  fc.facts.set(cacheKey, facts);
  return facts;
}

async function contractOnce(ctx: JobContext, fc: FactsContext, key: string, target: { appId: number } | { lsig: string }): Promise<RoleVerdict | undefined> {
  if (fc.verdicts.has(key)) return fc.verdicts.get(key);
  const v = await contractVerdictFor(ctx, target, (a) => judgeKey(ctx, fc, a), fc.reviews);
  fc.verdicts.set(key, v);
  return v;
}

/** The status of a key, without judging contracts (used for the keys a contract involves). */
export async function judgeKey(ctx: JobContext, fc: FactsContext, address: string): Promise<RoleVerdict> {
  return roleStatus(address, await accountFacts(ctx, fc, address, 0, false));
}

/** The status of an address that holds a role or mints a collection, contracts included. */
export async function judgeAddress(ctx: JobContext, fc: FactsContext, address: string | null | undefined): Promise<RoleVerdict & { address: string | null }> {
  const addr = address && address !== ZERO_ADDRESS ? address : null;
  if (!addr) return { address: null, ...roleStatus(null, undefined) };
  return { address: addr, ...roleStatus(addr, await accountFacts(ctx, fc, addr)) };
}

export interface AssetParamsLite {
  url?: string;
  manager?: string;
  reserve?: string;
  freeze?: string;
  clawback?: string;
}

/** The four admin roles of an asset. ARC-19: the reserve holds the metadata's address (a hash), not a key. */
export async function judgeRoles(ctx: JobContext, fc: FactsContext, p: AssetParamsLite): Promise<Record<Role, RoleVerdict & { address: string | null }>> {
  const out = {} as Record<Role, RoleVerdict & { address: string | null }>;
  for (const role of ROLES) {
    const addr = p[role] && p[role] !== ZERO_ADDRESS ? p[role]! : null;
    if (role === 'reserve' && addr && p.url?.startsWith('template-ipfs://')) {
      out[role] = { address: addr, status: 'pointer', detail: 'ARC-19: this address encodes where the metadata is, it is not a key' };
      continue;
    }
    out[role] = await judgeAddress(ctx, fc, addr);
  }
  return out;
}

/**
 * Whether `address`'s latest transaction signed by `authorizer` carries a post-quantum (Falcon or ML-DSA) signature whose key derives
 * `authorizer` (the scanner's own check, src/detect/classify.ts).
 */
async function falconBySignature(ctx: JobContext, address: string, authorizer: string): Promise<boolean> {
  try {
    const page = await ctx.client.get<{ transactions: IndexerTxn[] }>('indexer', `/v2/accounts/${address}/transactions`, { limit: 20 }, 'live');
    const mine = (page.transactions ?? [])
      .filter((t) => t.sender === address && (t['auth-addr'] || t.sender) === authorizer && t.signature?.pqsig)
      .sort((a, b) => b['confirmed-round'] - a['confirmed-round'])[0];
    if (!mine) return false;
    const o = classifyTxn(mine);
    return !!o && pqFamily(o.family) !== null && o.authorizer === authorizer; // Falcon or ML-DSA
  } catch {
    return false;
  }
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

/**
 * Look through the address's latest transactions for an app whose escrow address it is; then through its latest
 * application calls only, since a staking pool's latest movements can be nothing but payments.
 */
async function findOwnApp(ctx: JobContext, address: string): Promise<number | null> {
  for (const type of [undefined, 'appl']) {
    try {
      const page = await ctx.client.get<{ transactions: IndexerTxnLite[] }>('indexer', `/v2/accounts/${address}/transactions`, { limit: 25, 'tx-type': type }, 'live');
      const id = ownAppAmong(address, page.transactions ?? []);
      if (id) return id;
      if ((page.transactions?.length ?? 0) < 25) return null; // that was all of them
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
    }
  }
  return null;
}

/** The app named in these transactions (inner ones included) whose escrow address is `address`. */
export function ownAppAmong(address: string, txns: IndexerTxnLite[]): number | null {
  const ids = new Set<number>();
  const walk = (t: IndexerTxnLite) => {
    const id = t['application-transaction']?.['application-id'] || t['created-application-index'];
    if (id) ids.add(id);
    t['inner-txns']?.forEach(walk);
  };
  txns.forEach(walk);
  for (const id of ids) if (applicationAddress(id) === address) return id;
  return null;
}
