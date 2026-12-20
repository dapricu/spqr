/**
 * The Senate (refresher, daily): the largest ALGO accounts, and every account taking part in consensus.
 *
 *   indexer GET /v2/accounts?currency-greater-than=…&exclude=all     accounts with 1M ALGO or more (one page)
 *   indexer GET /v2/accounts?online-only=true&exclude=all            accounts online in consensus (a few pages)
 *
 * One page answers the kind of key for most of them (sig-type, auth-addr) under the rules of src/roles.ts. Those it
 * does not settle (never signed, a LogicSig, an unknown post-quantum key) are looked at one by one, as token roles are
 * (src/jobs/facts.ts), when they hold at least 30,000 ALGO; that answer is kept a week while the account's key is the same.
 *
 * The consensus figure is about the accounts' own keys (who can move the ALGO and go offline). The participation keys
 * that vote on blocks are separate, and not post-quantum on Algorand yet.
 */
import { getMeta, setMeta, type DB } from '../db.js';
import { isOffCurveAddress } from '../detect/index.js';
import { log, utcDay } from '../log.js';
import { roleStatus, type AddressFacts, type RoleStatus, type RoleVerdict } from '../roles.js';
import type { JobContext } from './context.js';
import { judgeAddress, newFactsContext } from './facts.js';

const DAY = 86_400_000;
const WEEK = 7 * DAY;
/** Accounts listed as large, in microALGO (1M ALGO). */
export const LARGE_MIN = 1_000_000_000_000;
/** Below this an unsettled account is left as it is: it barely moves the figures (30,000 ALGO, the staking minimum). */
const DEEP_MIN = 30_000_000_000;

export interface IndexerHolder {
  address: string;
  amount: number;
  status?: string;
  'sig-type'?: string;
  'auth-addr'?: string;
  deleted?: boolean;
}

interface Page {
  accounts?: IndexerHolder[];
  'next-token'?: string;
}

/** What the accounts page alone says about who controls an account, with no further request. */
export function quickVerdict(a: IndexerHolder, isFalcon: (address: string) => boolean): RoleVerdict {
  const facts = (address: string, extra: Partial<AddressFacts> = {}): AddressFacts => ({
    address, exists: true, sigType: null, authAddr: null, isFalcon: isFalcon(address), offCurve: isOffCurveAddress(address), appId: null, ...extra,
  });
  const auth = a['auth-addr'] && a['auth-addr'] !== a.address ? a['auth-addr'] : null;
  return roleStatus(a.address, facts(a.address, { sigType: a['sig-type'] ?? null, authAddr: auth, ...(auth ? { auth: facts(auth) } : {}) }));
}

/** Settled by the page alone: a Falcon key or an ordinary one. */
const SETTLED: ReadonlySet<RoleStatus> = new Set(['falcon', 'ed25519']);

async function pages(ctx: JobContext, query: Record<string, string | number>): Promise<IndexerHolder[]> {
  const out: IndexerHolder[] = [];
  let next: string | undefined;
  do {
    const p = await ctx.client.get<Page>('indexer', '/v2/accounts', { ...query, exclude: 'all', limit: 1000, next }, 'live');
    out.push(...(p.accounts ?? []).filter((a) => !a.deleted));
    next = p.accounts?.length ? p['next-token'] : undefined;
  } while (next && !ctx.stopping.stopped);
  return out;
}

interface Saved { address: string; sig_type: string | null; auth_addr: string | null; status: RoleStatus; detail: string; judged_at: number | null }

/** Replace the list with today's accounts. Unsettled ones keep last week's closer look while their key is the same. */
export function saveHolders(db: DB, holders: IndexerHolder[], isFalcon: (address: string) => boolean, now = Date.now()): void {
  const before = new Map((db.prepare('SELECT address, sig_type, auth_addr, status, detail, judged_at FROM holders').all() as Saved[]).map((r) => [r.address, r]));
  const put = db.prepare('INSERT OR REPLACE INTO holders(address, microalgos, online, sig_type, auth_addr, status, detail, judged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM holders').run();
    for (const a of holders) {
      const sig = a['sig-type'] ?? null;
      const auth = a['auth-addr'] ?? null;
      let v = quickVerdict(a, isFalcon);
      let judged: number | null = null;
      const old = before.get(a.address);
      if (!SETTLED.has(v.status) && old?.judged_at && old.sig_type === sig && old.auth_addr === auth && now - old.judged_at < WEEK) {
        v = { status: old.status, detail: old.detail };
        judged = old.judged_at;
      }
      put.run(a.address, a.amount, a.status === 'Online' ? 1 : 0, sig, auth, v.status, v.detail, judged);
    }
  })();
}

export async function refreshHolders(ctx: JobContext, force = false): Promise<void> {
  const last = Number(getMeta(ctx.db, 'holders_updated_at') ?? 0);
  if (!force && Date.now() - last < DAY) return;
  const online = await pages(ctx, { 'online-only': 'true' });
  const large = await pages(ctx, { 'currency-greater-than': LARGE_MIN - 1 });
  if (ctx.stopping.stopped) return;
  // An empty answer is the indexer's trouble, not Algorand without validators: keep yesterday's list.
  if (!online.length || !large.length) throw new Error(`holders: empty answer (online ${online.length}, large ${large.length})`);
  const all = new Map(large.map((a) => [a.address, a]));
  for (const a of online) all.set(a.address, { ...a, status: 'Online' });
  const fc = newFactsContext(ctx);
  saveHolders(ctx.db, [...all.values()], fc.isFalcon);

  const todo = ctx.db
    .prepare("SELECT address FROM holders WHERE judged_at IS NULL AND status NOT IN ('falcon','ed25519') AND microalgos >= ? ORDER BY microalgos DESC")
    .all(DEEP_MIN) as { address: string }[];
  for (const { address } of todo) {
    if (ctx.stopping.stopped) return;
    const v = await judgeAddress(ctx, fc, address);
    ctx.db.prepare('UPDATE holders SET status = ?, detail = ?, judged_at = ? WHERE address = ?').run(v.status, v.detail, Date.now(), address);
  }

  // One figure a day, so the consensus share can be told over time.
  const t = ctx.db
    .prepare("SELECT COUNT(*) AS n, SUM(microalgos) AS m, SUM(status = 'falcon') AS fn, SUM(CASE WHEN status = 'falcon' THEN microalgos ELSE 0 END) AS fm FROM holders WHERE online = 1")
    .get() as { n: number; m: number; fn: number; fm: number };
  ctx.db
    .prepare('INSERT OR REPLACE INTO consensus_snapshot(day, accounts, microalgos, falcon_accounts, falcon_microalgos) VALUES (?, ?, ?, ?, ?)')
    .run(utcDay(), t.n, t.m, t.fn, t.fm);
  setMeta(ctx.db, 'holders_updated_at', Date.now());
  log.info('holders: refreshed', { accounts: all.size, online: online.length, large: large.length, lookedCloser: todo.length });
}
