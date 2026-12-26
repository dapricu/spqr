/**
 * SQLite storage (better-sqlite3, WAL). Every write that must be atomic with a
 * checkpoint goes through db.transaction(), so a crash or a reboot of the
 * server never leaves counts and checkpoints out of step.
 */
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { mergeRanges, type Range } from './ranges.js';
import { utcDay } from './log.js';
import {
  applyObservation,
  classifyTxn,
  isOffCurveAddress,
  isPqScheme,
  pqFamily,
  PQ_SCHEMES_SQL,
  DetectionError,
  type AccountKind,
  type AccountState,
  type IndexerTxn,
  type PqObservation,
} from './detect/index.js';
import { log } from './log.js';

/** pqsig: salted-key signatures; lsig: LogicSigs; msig: multisigs, for version 2 (off until it reaches MainNet). */
export type Stream = 'pqsig' | 'lsig' | 'msig';

/** Authoriser schemes that count as post-quantum keys (SQL list): Falcon and, from AVM 14, ML-DSA. */
export { PQ_SCHEMES_SQL };
export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Post-quantum transactions counted per UTC day, sender and kind. A round window's
-- counts are added in the same SQLite transaction that marks it processed, so
-- each window is counted exactly once, even across crashes.
CREATE TABLE IF NOT EXISTS txn_counts (
  day TEXT NOT NULL,
  sender TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('native','rekeyed','delegated','lsig')),
  txns INTEGER NOT NULL,
  PRIMARY KEY (day, sender, kind)
) WITHOUT ROWID;

-- The same transactions per UTC day and post-quantum family ('falcon', 'ml-dsa'), for the split by type. Added in
-- the same SQLite transaction as txn_counts; rows from before ML-DSA were all Falcon.
CREATE TABLE IF NOT EXISTS txn_family_counts (
  day TEXT NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('falcon','ml-dsa','multisig')),
  txns INTEGER NOT NULL,
  PRIMARY KEY (day, family)
) WITHOUT ROWID;

-- Addresses of post-quantum keys seen signing (the "Falcon authorisers"; ML-DSA ones too since AVM 14).
CREATE TABLE IF NOT EXISTS authorizers (
  address TEXT PRIMARY KEY,
  scheme TEXT NOT NULL,
  first_round INTEGER NOT NULL,
  discovered_at INTEGER            -- last auth-addr scan (unix ms), NULL = never
);

CREATE TABLE IF NOT EXISTS accounts (
  address TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('native','rekeyed','rekeyed_pending','reverted','logicsig')),
  auth_pq_addr TEXT,
  first_round INTEGER NOT NULL,
  first_day TEXT,
  last_pq_round INTEGER,
  state_round INTEGER NOT NULL,
  microalgos INTEGER,
  balance_updated_at INTEGER,      -- unix ms
  balance_round INTEGER
);
CREATE INDEX IF NOT EXISTS accounts_kind ON accounts(kind);

-- Round ranges already scanned, per stream (inclusive, merged).
CREATE TABLE IF NOT EXISTS processed_ranges (
  stream TEXT NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  PRIMARY KEY (stream, start)
);

-- Round → time samples, to date rounds without a request (first and last round of
-- each page seen; other rounds are interpolated).
CREATE TABLE IF NOT EXISTS round_times (round INTEGER PRIMARY KEY, ts INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS budget (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,          -- decompressed body bytes (counted against the limit)
  wire_bytes INTEGER NOT NULL DEFAULT 0,     -- bytes on the wire (gzip)
  live_requests INTEGER NOT NULL DEFAULT 0,
  live_bytes INTEGER NOT NULL DEFAULT 0,
  backfill_requests INTEGER NOT NULL DEFAULT 0,
  backfill_bytes INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  throttled INTEGER NOT NULL DEFAULT 0       -- HTTP 429 responses
);

-- Rounds scanned per stream and job, per day (for logs and the backfill ETA).
CREATE TABLE IF NOT EXISTS scan_log (
  ts INTEGER NOT NULL,
  stream TEXT NOT NULL,
  job TEXT NOT NULL,
  rounds INTEGER NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0     -- decompressed bytes the scan downloaded (approximate)
);
CREATE INDEX IF NOT EXISTS scan_log_ts ON scan_log(ts);

-- One row per UTC day, written by the exporter: lets the site show week-over-week
-- changes for figures that have no history of their own (balances).
CREATE TABLE IF NOT EXISTS daily_snapshot (
  day TEXT PRIMARY KEY,
  protected_microalgos INTEGER,
  native INTEGER,
  rekeyed INTEGER,
  rekeyed_pending INTEGER,
  reverted INTEGER,
  logicsig INTEGER,
  supply_microalgos INTEGER,         -- unused: the index uses TOTAL_ALGO (src/config.ts)
  data_round INTEGER
);

CREATE TABLE IF NOT EXISTS assets (
  asset_id INTEGER PRIMARY KEY,
  label TEXT,
  category TEXT,
  name TEXT,
  unit TEXT,
  decimals INTEGER,
  role_manager TEXT,
  role_reserve TEXT,
  role_freeze TEXT,
  role_clawback TEXT,
  holders INTEGER,
  holders_capped INTEGER NOT NULL DEFAULT 0,
  holders_updated_at INTEGER,
  updated_at INTEGER,
  data_round INTEGER,
  source TEXT                        -- 'pact' (Pact's verified tokens) or 'curated' (config/assets.json only)
);

-- One row each time a curated asset's overall status changes (the first check
-- is recorded with initial = 1), so the site can say "Ready since …".
CREATE TABLE IF NOT EXISTS asset_history (
  asset_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  round INTEGER,
  status TEXT NOT NULL,
  roles TEXT NOT NULL,               -- JSON {manager, reserve, freeze, clawback} statuses
  initial INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, day, status)
);

CREATE TABLE IF NOT EXISTS role_status (
  asset_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manager','reserve','freeze','clawback')),
  address TEXT,
  status TEXT NOT NULL CHECK (status IN ('falcon','locked','pointer','empty','contract','ed25519','open','unknown')),
  detail TEXT,
  PRIMARY KEY (asset_id, role)
);

-- What was found out about a contract that holds a role: an application ('app:<id>') or a LogicSig account
-- ('lsig:<address>'). Kept per program, so a new program is checked again.
CREATE TABLE IF NOT EXISTS contract_checks (
  key TEXT PRIMARY KEY,
  program_hash TEXT,
  checked_at INTEGER NOT NULL,
  facts TEXT NOT NULL                -- JSON (src/contracts.ts ContractFacts)
);

-- Market data of the tracked tokens, from Haystack (src/sources/haystack.ts), refreshed daily.
CREATE TABLE IF NOT EXISTS asset_market (
  asset_id INTEGER PRIMARY KEY,
  data TEXT NOT NULL,                -- JSON (MarketData)
  updated_at INTEGER NOT NULL
);

-- NFD names of the addresses the site shows (src/sources/nfd.ts): only names the address has verified; name is
-- NULL when it has none. Rechecked weekly (no name: every two days). misses: answers in a row that left a known
-- name out (it is dropped at the second).
CREATE TABLE IF NOT EXISTS nfd_names (
  address TEXT PRIMARY KEY,
  name TEXT,
  checked_at INTEGER NOT NULL,
  misses INTEGER NOT NULL DEFAULT 0
);

-- NFT collections (config/collections.json, read from Statto): who mints them and who holds their NFTs' roles.
CREATE TABLE IF NOT EXISTS collections (
  statto_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,                -- JSON: creator wallets and sample NFTs with their roles
  updated_at INTEGER NOT NULL,
  data_round INTEGER
);

CREATE TABLE IF NOT EXISTS collection_history (
  statto_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  status TEXT NOT NULL,
  initial INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (statto_id, day, status)
);

-- The largest ALGO accounts and every account online in consensus (src/jobs/holders.ts), replaced daily.
-- judged_at: when an account the accounts page does not settle was last looked at one by one.
CREATE TABLE IF NOT EXISTS holders (
  address TEXT PRIMARY KEY,
  microalgos INTEGER NOT NULL,
  online INTEGER NOT NULL,
  sig_type TEXT,
  auth_addr TEXT,
  status TEXT NOT NULL,
  detail TEXT NOT NULL,
  judged_at INTEGER
);

-- When each large account on an ordinary key last signed (src/jobs/activity.ts), looked at again weekly.
CREATE TABLE IF NOT EXISTS holder_activity (
  address TEXT PRIMARY KEY,
  activity TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);

-- The ALGO in consensus and the part of it in Falcon accounts, one row a day.
CREATE TABLE IF NOT EXISTS consensus_snapshot (
  day TEXT PRIMARY KEY,
  accounts INTEGER NOT NULL,
  microalgos INTEGER NOT NULL,
  falcon_accounts INTEGER NOT NULL,
  falcon_microalgos INTEGER NOT NULL
);

-- The ledger's transaction counter at the last block of each whole UTC day (src/jobs/network.ts): the difference
-- between two days is every transaction Algorand carried in between.
-- Figures with no other history (src/metrics.ts), one value a day, written at export.
CREATE TABLE IF NOT EXISTS metrics_daily (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (day, metric)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS network_days (
  day TEXT PRIMARY KEY,
  last_round INTEGER NOT NULL,
  counter INTEGER NOT NULL
);
`;

export function openDb(path: string): DB {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Bring databases created by earlier versions up to the current schema. */
function migrate(db: DB): void {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols('scan_log').includes('bytes')) db.exec('ALTER TABLE scan_log ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0');
  if (!cols('daily_snapshot').includes('logicsig')) db.exec('ALTER TABLE daily_snapshot ADD COLUMN logicsig INTEGER');
  if (!cols('daily_snapshot').includes('supply_microalgos')) db.exec('ALTER TABLE daily_snapshot ADD COLUMN supply_microalgos INTEGER');
  const accountsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'accounts'").get() as { sql: string }).sql;
  if (!accountsSql.includes("'logicsig'")) {
    db.transaction(() => {
      db.exec('ALTER TABLE accounts RENAME TO accounts_old');
      db.exec(SCHEMA); // recreates accounts with the new CHECK
      db.exec('INSERT INTO accounts SELECT * FROM accounts_old');
      db.exec('DROP TABLE accounts_old');
      db.exec('CREATE INDEX IF NOT EXISTS accounts_kind ON accounts(kind)'); // the old index went with the old table
    })();
  }
  if (!cols('assets').includes('source')) db.exec('ALTER TABLE assets ADD COLUMN source TEXT');
  // One post-quantum transaction per account, the proof in post_quantum_accounts.csv (src/jobs/evidence.ts).
  if (!cols('accounts').includes('evidence_txid')) {
    db.exec('ALTER TABLE accounts ADD COLUMN evidence_txid TEXT');
    db.exec('ALTER TABLE accounts ADD COLUMN evidence_round INTEGER');
  }
  if (!cols('nfd_names').includes('misses')) db.exec('ALTER TABLE nfd_names ADD COLUMN misses INTEGER NOT NULL DEFAULT 0');
  const roleSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'role_status'").get() as { sql: string }).sql;
  if (!roleSql.includes("'locked'")) {
    db.transaction(() => {
      db.exec('ALTER TABLE role_status RENAME TO role_status_old');
      db.exec(SCHEMA); // recreates role_status with the new CHECK
      db.exec('INSERT INTO role_status SELECT * FROM role_status_old');
      db.exec('DROP TABLE role_status_old');
    })();
  }
  // v0.1 stored one row per transaction: fold them into daily counts.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'pq_txns'").get()) {
    db.transaction(() => {
      db.exec('INSERT INTO txn_counts(day, sender, kind, txns) SELECT day, sender, kind, COUNT(*) FROM pq_txns GROUP BY day, sender, kind');
      db.exec('DROP TABLE pq_txns');
      // Keep one time sample per 1000 rounds.
      db.exec('DELETE FROM round_times WHERE round NOT IN (SELECT MIN(round) FROM round_times GROUP BY round / 1000)');
    })();
    db.exec('VACUUM');
  }
  // Version 2 multisigs are a third family: widen the CHECK of a table made before them (24 Dec 2026).
  const famSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'txn_family_counts'").get() as { sql: string }).sql;
  if (!famSql.includes("'multisig'")) {
    db.transaction(() => {
      db.exec('ALTER TABLE txn_family_counts RENAME TO txn_family_counts_old');
      db.exec(SCHEMA);
      db.exec('INSERT INTO txn_family_counts SELECT * FROM txn_family_counts_old');
      db.exec('DROP TABLE txn_family_counts_old');
    })();
  }
  // AVM 14 brings ML-DSA: daily counts by family start from the existing ones, which are all Falcon.
  const hasFamilies = db.prepare('SELECT 1 FROM txn_family_counts LIMIT 1').get();
  if (!hasFamilies && db.prepare('SELECT 1 FROM txn_counts LIMIT 1').get()) {
    db.exec("INSERT INTO txn_family_counts(day, family, txns) SELECT day, 'falcon', SUM(txns) FROM txn_counts GROUP BY day");
  }
}

export function getMeta(db: DB, key: string): string | undefined {
  return (db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

export function setMeta(db: DB, key: string, value: string | number): void {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// --- processed ranges -------------------------------------------------------

export function getRanges(db: DB, stream: Stream): Range[] {
  return db.prepare('SELECT start, end FROM processed_ranges WHERE stream = ? ORDER BY start').all(stream) as Range[];
}

/** Add [start, end] to the stream's processed ranges, merging neighbours. */
export function addRange(db: DB, stream: Stream, start: number, end: number): void {
  const merged = mergeRanges([...getRanges(db, stream), { start, end }]);
  db.prepare('DELETE FROM processed_ranges WHERE stream = ?').run(stream);
  const ins = db.prepare('INSERT INTO processed_ranges(stream, start, end) VALUES (?, ?, ?)');
  for (const r of merged) ins.run(stream, r.start, r.end);
}

export function logScan(db: DB, stream: Stream, job: string, rounds: number, bytes = 0): void {
  db.prepare('INSERT INTO scan_log(ts, stream, job, rounds, bytes) VALUES (?, ?, ?, ?, ?)').run(Date.now(), stream, job, rounds, bytes);
}

// --- accounts ---------------------------------------------------------------

interface AccountRow {
  address: string;
  kind: AccountKind;
  auth_pq_addr: string | null;
  first_round: number;
  last_pq_round: number | null;
  state_round: number;
}

export function getAccount(db: DB, address: string): AccountState | undefined {
  const r = db.prepare('SELECT address, kind, auth_pq_addr, first_round, last_pq_round, state_round FROM accounts WHERE address = ?').get(address) as
    | AccountRow
    | undefined;
  return r && {
    address: r.address,
    kind: r.kind,
    authPqAddr: r.auth_pq_addr,
    firstRound: r.first_round,
    lastPqRound: r.last_pq_round,
    stateRound: r.state_round,
  };
}

export function saveAccount(db: DB, s: AccountState): void {
  db.prepare(
    `INSERT INTO accounts(address, kind, auth_pq_addr, first_round, first_day, last_pq_round, state_round)
     VALUES (@address, @kind, @authPqAddr, @firstRound, @firstDay, @lastPqRound, @stateRound)
     ON CONFLICT(address) DO UPDATE SET kind = excluded.kind, auth_pq_addr = excluded.auth_pq_addr,
       first_round = excluded.first_round, first_day = COALESCE(excluded.first_day, accounts.first_day),
       last_pq_round = excluded.last_pq_round, state_round = excluded.state_round`,
  ).run({ ...s, firstDay: dayOfRound(db, s.firstRound) });
}

export function pqKeyLookup(db: DB): (addr: string) => boolean {
  const stmt = db.prepare(`SELECT 1 FROM authorizers WHERE address = ? AND scheme IN (${PQ_SCHEMES_SQL})`);
  return (addr) => stmt.get(addr) !== undefined;
}

// --- rounds → days ----------------------------------------------------------

export function recordRoundTime(db: DB, round: number, ts: number): void {
  db.prepare('INSERT OR IGNORE INTO round_times(round, ts) VALUES (?, ?)').run(round, ts);
}

/** Estimate the UTC day of a round from the nearest known round time (~2.8 s rounds). */
export function dayOfRound(db: DB, round: number): string | null {
  const exact = db.prepare('SELECT ts FROM round_times WHERE round = ?').get(round) as { ts: number } | undefined;
  if (exact) return utcDay(exact.ts * 1000);
  const before = db.prepare('SELECT round, ts FROM round_times WHERE round < ? ORDER BY round DESC LIMIT 1').get(round) as
    | { round: number; ts: number }
    | undefined;
  const after = db.prepare('SELECT round, ts FROM round_times WHERE round > ? ORDER BY round ASC LIMIT 1').get(round) as
    | { round: number; ts: number }
    | undefined;
  if (before && after) {
    const ts = before.ts + ((after.ts - before.ts) * (round - before.round)) / (after.round - before.round);
    return utcDay(ts * 1000);
  }
  const ref = before ?? after;
  if (!ref) return null;
  return utcDay((ref.ts + (round - ref.round) * 2.8) * 1000);
}

// --- ingest -----------------------------------------------------------------

export interface IngestResult {
  seen: number;
  newTxns: number;
  newAccounts: number;
}

export interface ClassifiedPage {
  obs: PqObservation[];
  /** Time samples: first and last round of the page. */
  times: [number, number][];
  seen: number;
}

/**
 * Classify one indexer page; inconsistent transactions are logged and skipped. Only post-quantum signatures are
 * kept: from AVM 14 the pqsig stream also carries ECDSA, salted Ed25519 and salted LogicSigs, which are not.
 */
export function classifyPage(txns: IndexerTxn[]): ClassifiedPage {
  const obs: PqObservation[] = [];
  for (const t of txns) {
    try {
      const o = classifyTxn(t);
      if (o && isPqScheme(o.scheme)) obs.push(o);
    } catch (e) {
      if (!(e instanceof DetectionError)) throw e;
      log.warn('skipping inconsistent transaction', { txid: t.id, error: e.message });
    }
  }
  const times: [number, number][] = [];
  for (const t of [txns[0], txns[txns.length - 1]]) {
    if (t?.['round-time']) times.push([t['confirmed-round'], t['round-time']]);
  }
  return { obs, times, seen: txns.length };
}

/**
 * Apply the post-quantum transactions of one fully scanned round window:
 * daily counts, authorisers and account states. Call inside the transaction
 * that records the window as processed (see scanWindow), so it counts once.
 */
export function applyWindow(db: DB, pages: ClassifiedPage[]): IngestResult {
  const isFalcon = pqKeyLookup(db);
  for (const p of pages) for (const [r, ts] of p.times) recordRoundTime(db, r, ts);
  const addCount = db.prepare(
    'INSERT INTO txn_counts(day, sender, kind, txns) VALUES (?, ?, ?, 1) ON CONFLICT(day, sender, kind) DO UPDATE SET txns = txns + 1',
  );
  const addFamily = db.prepare(
    'INSERT INTO txn_family_counts(day, family, txns) VALUES (?, ?, 1) ON CONFLICT(day, family) DO UPDATE SET txns = txns + 1',
  );
  const insAuth = db.prepare(
    'INSERT INTO authorizers(address, scheme, first_round) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET first_round = MIN(first_round, excluded.first_round)',
  );
  // The first transaction seen for an account is its proof in post_quantum_accounts.csv.
  const setEvidence = db.prepare("UPDATE accounts SET evidence_txid = ?, evidence_round = ? WHERE address = ? AND (evidence_txid IS NULL OR evidence_txid = '-')");
  const res: IngestResult = { seen: 0, newTxns: 0, newAccounts: 0 };
  for (const p of pages) {
    res.seen += p.seen;
    for (const obs of p.obs) {
      // Hand-off files made by an older PC copy may still carry a classical salted signature.
      const family = pqFamily(obs.family);
      if (!family || !isPqScheme(obs.scheme)) continue;
      const day = obs.time ? utcDay(obs.time * 1000) : (dayOfRound(db, obs.round) ?? 'unknown');
      addCount.run(day, obs.sender, obs.kind);
      addFamily.run(day, family);
      res.newTxns++;
      insAuth.run(obs.authorizer, obs.scheme, obs.round);
      // A version 2 multisig's post-quantum members that signed are post-quantum keys too.
      for (const m of obs.members ?? []) if (isPqScheme(m.scheme)) insAuth.run(m.address, m.scheme, obs.round);
      const prev = getAccount(db, obs.sender);
      // A rekey to an unknown off-curve address may be to a Falcon key not seen yet:
      // left undecided here; the refresher settles it from the current on-chain state.
      const next = applyObservation(prev, obs, isFalcon, isOffCurveAddress);
      if (next) {
        if (!prev) res.newAccounts++;
        saveAccount(db, next);
        setEvidence.run(obs.txid, obs.round, obs.sender);
      }
    }
  }
  return res;
}

/** Classify and apply transactions in one go (tests and one-off tools). */
export function ingestPage(db: DB, txns: IndexerTxn[]): IngestResult {
  return db.transaction(() => applyWindow(db, [classifyPage(txns)]))();
}
