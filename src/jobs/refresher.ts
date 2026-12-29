/**
 * Refresher: slow, daily upkeep inside the live budget.
 *   - discovery: accounts rekeyed to each known Falcon key, which may not have
 *     signed yet ("rekeyed_pending")            indexer GET /v2/accounts?auth-addr=X
 *   - each tracked account's balance and current authoriser, which also
 *     detects reverts (daily)                   algod GET /v2/accounts/{addr}?exclude=all
 *   - every transaction on Algorand per day (daily, see network.ts)
 *   - ASA admin roles (daily, see assets.ts)
 *   - the largest ALGO accounts and those online in consensus (daily, see holders.ts), and how long the large
 *     ones on an ordinary key have gone without signing (weekly each, see activity.ts)
 *   - NFD names of the addresses the site shows (weekly, see sources/nfd.ts)
 *   - one post-quantum transaction per counted account, the proof in post_quantum_accounts.csv (see evidence.ts)
 *   - the list of NFT collections from Statto's top 1000 (weekly, see sources/statto.ts)
 *   - reviews by hand that changed: the verdicts resting on a contract are judged again at once (see reviews.ts)
 */
import { PQ_SCHEMES_SQL, pqKeyLookup, getAccount, getMeta, saveAccount, setMeta, type DB } from '../db.js';
import { applyAuth, isOffCurveAddress, pendingAccount, type AccountState } from '../detect/index.js';
import { backfillProgress } from '../progress.js';
import { log } from '../log.js';
import { nap, type JobContext } from './context.js';
import { refreshAssets } from './assets.js';
import { refreshCollections } from './collections.js';
import { refreshHolders } from './holders.js';
import { refreshNetworkDays } from './network.js';
import { refreshActivity } from './activity.js';
import { refreshMarket } from '../sources/haystack.js';
import { refreshNfdNames } from '../sources/nfd.js';
import { fillEvidence } from './evidence.js';
import { applyReviewChanges } from './reviews.js';
import { refreshCollectionList } from '../sources/statto.js';

const DAY = 86_400_000;
const TICK = 5 * 60_000;

interface AlgodAccount {
  address: string;
  amount: number;
  'auth-addr'?: string;
  round: number;
}

interface IndexerAccountsPage {
  'current-round': number;
  'next-token'?: string;
  accounts: { address: string; amount: number; 'auth-addr'?: string; deleted?: boolean }[];
}

export async function runRefresher(ctx: JobContext): Promise<void> {
  log.info('refresher: started');
  while (!ctx.stopping.stopped) {
    try {
      // A new or changed review by hand is applied now, not when the verdicts' turn comes.
      applyReviewChanges(ctx);
      await discoverRekeyed(ctx, 50);
      await refreshBalances(ctx, 300);
      await fillEvidence(ctx, 100);
      await refreshNetworkDays(ctx);
      await refreshHolders(ctx);
      await refreshActivity(ctx);
      await refreshAssets(ctx);
      await refreshMarket(ctx);
      await refreshCollectionList(ctx);
      await refreshCollections(ctx);
      await refreshNfdNames(ctx);
    } catch (e) {
      log.error('refresher: cycle failed', { error: (e as Error).message });
    }
    await nap(ctx, TICK);
  }
}

async function algodAccount(ctx: JobContext, address: string): Promise<AlgodAccount> {
  return ctx.client.get<AlgodAccount>('algod', `/v2/accounts/${address}`, { exclude: 'all' }, 'live');
}

function saveBalance(db: DB, address: string, a: AlgodAccount): void {
  db.prepare('UPDATE accounts SET microalgos = ?, balance_updated_at = ?, balance_round = ? WHERE address = ?').run(
    a.amount,
    Date.now(),
    a.round,
    address,
  );
}

/** Balance and current authoriser for the stalest tracked accounts. */
export async function refreshBalances(ctx: JobContext, limit: number): Promise<number> {
  const rows = ctx.db
    .prepare('SELECT address FROM accounts WHERE balance_updated_at IS NULL OR balance_updated_at < ? ORDER BY balance_updated_at IS NOT NULL, balance_updated_at LIMIT ?')
    .all(Date.now() - DAY, limit) as { address: string }[];
  const isFalcon = pqKeyLookup(ctx.db);
  // Until the history is complete, an unknown off-curve authoriser may be a Falcon
  // key whose first signature the backfiller has not reached: leave it undecided.
  const complete = backfillProgress(ctx.db, ctx.streams, ctx.cfg).complete;
  const maybeFalcon = (addr: string) => !complete && isOffCurveAddress(addr);
  let changed = 0;
  for (const { address } of rows) {
    if (ctx.stopping.stopped) break;
    const a = await algodAccount(ctx, address);
    const prev = getAccount(ctx.db, address)!;
    const next = applyAuth(prev, a['auth-addr'] ?? null, isFalcon, a.round, maybeFalcon);
    ctx.db.transaction(() => {
      if (next.kind !== prev.kind || next.authPqAddr !== prev.authPqAddr) {
        changed++;
        if (next.kind === 'reverted') log.info('refresher: account reverted', { address, authAddr: a['auth-addr'] ?? 'own key' });
      }
      saveAccount(ctx.db, next);
      saveBalance(ctx.db, address, a);
    })();
  }
  if (rows.length) log.info('refresher: balances', { refreshed: rows.length, kindChanges: changed });
  return rows.length;
}

/** Find accounts rekeyed to known Falcon keys (including ones that never signed). */
export async function discoverRekeyed(ctx: JobContext, limit: number): Promise<number> {
  const auths = ctx.db
    .prepare(
      `SELECT address, scheme, first_round FROM authorizers WHERE scheme IN (${PQ_SCHEMES_SQL}) AND (discovered_at IS NULL OR discovered_at < ?) ORDER BY discovered_at IS NOT NULL, discovered_at LIMIT ?`,
    )
    .all(Date.now() - DAY, limit) as { address: string; scheme: string; first_round: number }[];
  let found = 0;
  for (const auth of auths) {
    if (ctx.stopping.stopped) break;
    // The Falcon key's own address: track it as a native account if it holds ALGO,
    // even when it has only ever signed for rekeyed accounts.
    if (!getAccount(ctx.db, auth.address)) {
      const own = await algodAccount(ctx, auth.address);
      if (own.amount > 0 && !own['auth-addr']) {
        const s: AccountState = { address: auth.address, kind: auth.scheme === 'lsig-f1' ? 'logicsig' : 'native', authPqAddr: auth.address, firstRound: auth.first_round, lastPqRound: null, stateRound: own.round };
        ctx.db.transaction(() => {
          saveAccount(ctx.db, s);
          saveBalance(ctx.db, auth.address, own);
        })();
      }
    }
    let next: string | undefined;
    do {
      const page = await ctx.client.get<IndexerAccountsPage>(
        'indexer',
        '/v2/accounts',
        { 'auth-addr': auth.address, exclude: 'all', limit: 1000, next },
        'live',
      );
      for (const acct of page.accounts ?? []) {
        if (acct.deleted || getAccount(ctx.db, acct.address)) continue;
        // Nodely's indexer times out on rekey-to searches, so a pending account is
        // dated by the round it was discovered at, not the round it was rekeyed.
        const round = page['current-round'];
        ctx.db.transaction(() => saveAccount(ctx.db, pendingAccount(acct.address, auth.address, round)))();
        found++;
      }
      next = page.accounts?.length ? page['next-token'] : undefined;
    } while (next);
    ctx.db.prepare('UPDATE authorizers SET discovered_at = ? WHERE address = ?').run(Date.now(), auth.address);
  }
  if (found) log.info('refresher: discovered accounts rekeyed to Falcon keys', { found, authorizersScanned: auths.length });
  return found;
}
