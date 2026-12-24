/**
 * Service configuration, from environment variables (see deploy/aqr.env.example).
 * Nothing secret lives in the repository: the deploy key is a path on the server.
 */
import { resolve } from 'node:path';

/** First mainnet round of consensus v42 (go-algorand v5.0.0, native Falcon-1024), 2026-08-22 17:43 UTC. */
export const FALCON_ACTIVATION_ROUND = 64_318_659;
export const FALCON_ACTIVATION_DAY = '2026-08-22';
/** First mainnet round of consensus v41 (AVM v12, falcon_verify), 2025-09-25 11:59 UTC. */
export const AVM12_ACTIVATION_ROUND = 54_012_570;
export const AVM12_ACTIVATION_DAY = '2025-09-25';
/**
 * All the ALGO there is, in microALGO: 10 billion, created in the genesis block, and the protocol makes no more. The
 * node's own total (/v2/ledger/supply) leaves out the accounts marked as not participating, about 156M ALGO, most of it
 * in ordinary wallets, so it is not "all ALGO".
 */
export const TOTAL_ALGO = 10_000_000_000_000_000;
/**
 * The first day whose daily snapshot counts every Falcon account: until 15 Dec 2026 the history was still being read, so
 * the snapshots of 12 to 14 Dec miss accounts, and measuring from them would show growth that never happened.
 */
export const SNAPSHOTS_FROM = '2026-12-15';

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function num(name: string, fallback: number): number {
  const v = Number(env(name, String(fallback)));
  if (!Number.isFinite(v)) throw new Error(`${name} must be a number`);
  return v;
}

export interface Config {
  dbPath: string;
  outDir: string;
  siteDist: string;
  configDir: string;
  algodUrl: string;
  indexerUrl: string;
  /** Global request rate across all jobs. */
  requestsPerSecond: number;
  /** Nodely free tier, per UTC day. */
  requestsPerDay: number;
  bytesPerDay: number;
  /** Never plan to use more than this share of a daily limit (spec: 10% margin). */
  safetyShare: number;
  /** Count gzip (wire) bytes against the byte limit instead of decompressed bytes. */
  countWireBytes: boolean;
  /** Backfill start for Falcon signatures (pqsig): native accounts since v5.0.0. */
  startRound: number;
  /** Backfill start for LogicSigs: the falcon_verify template era since AVM v12. */
  lsigStartRound: number;
  followerPollSeconds: number;
  /** Scan the LogicSig stream (Falcon LogicSig template, delegated LogicSigs signed by a Falcon key)? */
  scanLogicSigs: boolean;
  /**
   * First round of version 2 multisigs on this network, which turns on the multisig stream (src/detect/multisig.ts);
   * null keeps it off. Off until v2 reaches MainNet: every multisig before it is Ed25519 only.
   */
  msigStartRound: number | null;
  exportEveryMinutes: number;
  /** Pact's public API (the ASA list is Pact's verified tokens); 'off' uses config/assets.json alone. */
  pactApi: string;
  /** Haystack's API (market cap, TVL, holders and logos of the tokens); 'off' leaves market data out. */
  haystackApi: string;
  /** Its key: by default Haystack's public free-tier key (1,000 requests a day per address). */
  haystackKey: string;
  /** NFD's API, for the names of the addresses the site shows; 'off' leaves names out. */
  nfdApi: string;
  publish: {
    enabled: boolean;
    /** e.g. git@github.com:owner/algorand-quantum-readiness.git */
    remote: string;
    branch: string;
    /** Path to the SSH deploy key on the server (never in the repo). */
    deployKey: string;
    worktree: string;
    /** Custom domain for GitHub Pages, written to CNAME when set. */
    cname: string;
    /** Public URL of the site (ends with /), for absolute link-preview URLs. */
    siteUrl: string;
  };
}

export function loadConfig(): Config {
  const root = resolve(env('AQR_HOME', process.cwd()));
  return {
    dbPath: resolve(root, env('AQR_DB', 'var/aqr.sqlite')),
    outDir: resolve(root, env('AQR_OUT', 'public/data')),
    siteDist: resolve(root, env('AQR_SITE_DIST', 'site/dist')),
    configDir: resolve(root, env('AQR_CONFIG_DIR', 'config')),
    algodUrl: env('ALGOD_URL', 'https://mainnet-api.4160.nodely.dev').replace(/\/$/, ''),
    indexerUrl: env('INDEXER_URL', 'https://mainnet-idx.4160.nodely.dev').replace(/\/$/, ''),
    requestsPerSecond: num('AQR_RPS', 4),
    requestsPerDay: num('AQR_REQUESTS_PER_DAY', 128_000),
    bytesPerDay: num('AQR_BYTES_PER_DAY', 2_000_000_000),
    safetyShare: num('AQR_SAFETY_SHARE', 0.9),
    countWireBytes: env('AQR_COUNT_WIRE_BYTES', '0') === '1',
    startRound: num('AQR_START_ROUND', FALCON_ACTIVATION_ROUND),
    lsigStartRound: num('AQR_LSIG_START_ROUND', AVM12_ACTIVATION_ROUND),
    followerPollSeconds: num('AQR_POLL_SECONDS', 60),
    scanLogicSigs: env('AQR_SCAN_LSIG', '1') !== '0',
    msigStartRound: env('AQR_MSIG_FROM', '') ? num('AQR_MSIG_FROM', 0) : null,
    exportEveryMinutes: num('AQR_EXPORT_MINUTES', 60),
    pactApi: env('AQR_PACT_API', 'https://api.pact.fi/api').replace(/\/$/, ''),
    haystackApi: env('AQR_HAYSTACK_API', 'https://api.hay.app/api').replace(/\/$/, ''),
    haystackKey: env('AQR_HAYSTACK_KEY', 'hay_pk_s5ltqlgh6i44npsb2m2qarpolc'),
    nfdApi: env('AQR_NFD_API', 'https://api.nf.domains').replace(/\/$/, ''),
    publish: {
      enabled: env('AQR_PUBLISH', '0') === '1',
      remote: env('AQR_PAGES_REMOTE', ''),
      branch: env('AQR_PAGES_BRANCH', 'gh-pages'),
      deployKey: env('AQR_DEPLOY_KEY', ''),
      worktree: resolve(root, env('AQR_PAGES_WORKTREE', 'var/gh-pages')),
      cname: env('AQR_CNAME', ''),
      siteUrl: env('AQR_SITE_URL', '').replace(/\/?$/, '/').replace(/^\/$/, ''),
    },
  };
}

/** Where each stream's history starts. */
export function streamStart(cfg: Pick<Config, 'startRound' | 'lsigStartRound'> & { msigStartRound?: number | null }, stream: 'pqsig' | 'lsig' | 'msig'): number {
  if (stream === 'msig') return cfg.msigStartRound ?? Number.MAX_SAFE_INTEGER;
  return stream === 'lsig' ? cfg.lsigStartRound : cfg.startRound;
}
