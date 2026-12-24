/**
 * Contracts that hold ASA roles: what can be found out about them automatically, and what is left to a person.
 *
 * An application account:
 *   algod GET  /v2/applications/{id}          creator, programs, global state
 *   algod POST /v2/teal/disassemble           the approval program as TEAL text
 *   algod POST /v2/transactions/simulate      would an UpdateApplication or DeleteApplication from X be approved?
 * A LogicSig account:
 *   indexer GET /v2/accounts/{addr}/transactions   its program, from a transaction it signed
 *   algod  POST /v2/teal/disassemble
 *
 * Simulation sends nothing and signs nothing: the node only says whether the program would approve the call. It is
 * tried from an address nobody holds a key to, from the creator and from the addresses the program or its state
 * names. Whoever can replace or delete the program controls everything the contract controls. If an ordinary key
 * can, the role is exposed; if anyone can, it is open. Everything else is left for review by hand
 * (config/contracts.json), pinned to the program's hash, so a new program is reviewed again.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import algosdk from 'algosdk';
import { getMeta, type DB } from './db.js';
import { applicationAddress, encodeAddress, sha512_256, ZERO_ADDRESS } from './detect/index.js';
import { HttpError } from './net/client.js';
import type { RoleStatus, RoleVerdict } from './roles.js';
import type { JobContext } from './jobs/context.js';
import { log } from './log.js';

const WEEK = 7 * 86_400_000;
/** Simulation candidates besides "anyone": the creator and up to this many named addresses. */
const MAX_NAMED = 6;
/** Method selectors tried as the first argument of the update/delete call. */
const MAX_SELECTORS = 16;
/** ABI methods that usually replace or delete an application: tried first when the program has their selector. */
const LIKELY_METHODS = ['update()void', 'delete()void', 'updateApplication()void', 'deleteApplication()void', 'update_application()void', 'delete_application()void', 'upgrade()void', 'destroy()void'];
const selectorOf = (sig: string) => Buffer.from(sha512_256(new TextEncoder().encode(sig)).subarray(0, 4)).toString('hex');
const LIKELY = new Set(LIKELY_METHODS.map(selectorOf));

/** An address whose key nobody holds (a hash, not a public key): stands for "anyone". */
export const ANYONE = encodeAddress(sha512_256(new TextEncoder().encode('SPQR: an address nobody holds the key to')));

// AVM 14 (TEAL v14) adds mldsa_verify, and falcon_verify takes a field for Falcon-512 (same name either way).
const SIG_OPS = ['ed25519verify_bare', 'ed25519verify', 'ecdsa_verify', 'ecdsa_pk_recover', 'falcon_verify', 'mldsa_verify'] as const;
const SIG_OP_NAME: Record<string, string> = {
  ed25519verify_bare: 'Ed25519',
  ed25519verify: 'Ed25519',
  ecdsa_verify: 'ECDSA',
  ecdsa_pk_recover: 'ECDSA',
  falcon_verify: 'Falcon',
  mldsa_verify: 'ML-DSA',
};
/** Signature checks that are post-quantum: a program using only these does not check classical signatures. */
const PQ_SIG_OPS: ReadonlySet<string> = new Set(['falcon_verify', 'mldsa_verify']);

export interface ContractFacts {
  kind: 'app' | 'lsig';
  key: string;
  appId: number | null;
  address: string;
  /** sha256 of the program(s); reviews are pinned to it. */
  hash: string | null;
  creator: string | null;
  /** Signature-checking opcodes the program uses. */
  sigOps: string[];
  /** On-chain addresses the program or its global state names (creator and itself left out). */
  named: string[];
  /** The program reads `global CreatorAddress`. */
  usesCreator: boolean;
  /** Who could replace (update) or delete the program, by simulation. */
  replaceableBy: { address: string; how: 'update' | 'delete' }[];
  /** The address nobody holds could replace or delete it. */
  anyone: boolean;
  /** At least one simulation gave a clear answer. */
  simulated: boolean;
  /** Senders for which no simulation gave a clear answer (not counted as "cannot"). */
  unanswered?: string[];
  /** The application no longer exists. */
  deleted?: boolean;
  /** A delegated LogicSig: the account's own key signed the program, so that key still controls it. */
  delegatedBy?: string | null;
  note?: string;
}

export interface ContractReview {
  /** 'app:<id>' or 'lsig:<address>'; omitted, the review covers every contract running this program. */
  key?: string;
  hash: string;
  status: RoleStatus;
  detail: string;
  reviewed: string;
}

export function loadContractReviews(dir: string): ContractReview[] {
  try {
    return (JSON.parse(readFileSync(join(dir, 'contracts.json'), 'utf8')) as { reviews?: ContractReview[] }).reviews ?? [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- pure parts

export interface TealFacts {
  sigOps: string[];
  addresses: string[];
  selectors: string[];
  usesCreator: boolean;
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
}

/** What a disassembled program reveals: signature checks, 32-byte constants (addresses), 4-byte constants (method selectors). */
export function parseTeal(teal: string): TealFacts {
  const sigOps = SIG_OPS.filter((op) => new RegExp(`^\\s*${op}\\b`, 'm').test(teal));
  const addresses = new Set<string>();
  for (const m of teal.matchAll(/\baddr ([A-Z2-7]{58})\b/g)) addresses.add(m[1]!);
  for (const m of teal.matchAll(/\b0x([0-9a-fA-F]{64})\b/g)) addresses.add(encodeAddress(hexBytes(m[1]!)));
  addresses.delete(ZERO_ADDRESS);
  const selectors = new Set<string>();
  for (const m of teal.matchAll(/\b0x([0-9a-fA-F]{8})\b/g)) selectors.add(m[1]!.toLowerCase());
  return { sigOps: [...sigOps], addresses: [...addresses], selectors: [...selectors], usesCreator: /\bglobal CreatorAddress\b/.test(teal) };
}

const plural = (n: number, w: string) => `${w}${n === 1 ? '' : 's'}`;

/**
 * The verdict on a contract from its facts, the verdicts on the keys involved, and a review by hand if one matches
 * the program. Never "locked" without a review: a key may be kept where the facts cannot see it (a box, another app).
 */
export function contractVerdict(f: ContractFacts, verdictOf: (address: string) => RoleVerdict, review?: ContractReview): RoleVerdict {
  if (review && f.hash && review.hash === f.hash) return { status: review.status, detail: `${review.detail} (reviewed by hand ${review.reviewed})` };
  if (f.deleted) return { status: 'locked', detail: 'the application was deleted, so nothing can sign for its account any more' };
  if (f.delegatedBy) return { status: 'ed25519', detail: "a delegated LogicSig: the account's own ordinary key signed it, and that key still controls the account" };
  if (f.anyone) return { status: 'open', detail: 'anyone can replace or delete its program' };
  const who = [...new Set(f.replaceableBy.map((r) => r.address))];
  const verbs = (a: string) => [...new Set(f.replaceableBy.filter((r) => r.address === a).map((r) => (r.how === 'update' ? 'replace' : 'delete')))].join(' and ');
  const judged = who.map((a) => ({ a, v: verdictOf(a) }));
  const classical = judged.find((j) => j.v.status === 'ed25519' || j.v.status === 'open');
  if (classical) return { status: 'ed25519', detail: `${classical.a} can ${verbs(classical.a)} its program: ${classical.v.detail}` };

  const facts: string[] = [];
  if (judged.length) facts.push(`only ${judged.map((j) => `${j.a} (${j.v.status})`).join(', ')} can replace or delete its program`);
  else if (f.kind === 'lsig') facts.push('a LogicSig program cannot be changed');
  else if (f.simulated) facts.push('neither its creator, the keys it names nor anyone else can replace or delete its program');
  else facts.push(f.note ?? 'its program could not be simulated');
  if (f.unanswered?.length) facts.push(`the simulation gave no clear answer for ${f.unanswered.join(', ')}`);
  const classicalOps = [...new Set(f.sigOps.filter((o) => !PQ_SIG_OPS.has(o)).map((o) => SIG_OP_NAME[o]))];
  if (classicalOps.length) facts.push(`it checks ${classicalOps.join(' and ')} signatures itself`);
  const ordinary = f.named.filter((a) => verdictOf(a).status === 'ed25519');
  if (ordinary.length) facts.push(`it names ${plural(ordinary.length, 'ordinary key')} ${ordinary.join(', ')}`);
  if (f.usesCreator && f.creator) facts.push(`it reads its creator ${f.creator} (${verdictOf(f.creator).status})`);
  return { status: 'contract', detail: `${facts.join('; ')}; awaiting review` };
}

// ---------------------------------------------------------------- on-chain parts

interface AlgodApp {
  id: number;
  params: {
    creator: string;
    'approval-program': string;
    'clear-state-program': string;
    'global-state'?: { key: string; value: { type: number; bytes?: string; uint?: number } }[];
  };
}

interface SuggestedParamsJson {
  'genesis-hash': string;
  'genesis-id': string;
  'last-round': number;
  'min-fee': number;
}

interface SimulateResult {
  'txn-groups': { 'failure-message'?: string; 'failed-at'?: number[] }[];
}

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));
const sha256hex = (...parts: Uint8Array[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

function cached(db: DB, key: string, hash: string | null): ContractFacts | null {
  const row = db.prepare('SELECT program_hash, checked_at, facts FROM contract_checks WHERE key = ?').get(key) as
    | { program_hash: string | null; checked_at: number; facts: string }
    | undefined;
  if (!row || row.program_hash !== hash || Date.now() - row.checked_at > WEEK) return null;
  return JSON.parse(row.facts) as ContractFacts;
}

function store(db: DB, f: ContractFacts): void {
  db.prepare(
    'INSERT INTO contract_checks(key, program_hash, checked_at, facts) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET program_hash=excluded.program_hash, checked_at=excluded.checked_at, facts=excluded.facts',
  ).run(f.key, f.hash, Date.now(), JSON.stringify(f));
}

async function disassemble(ctx: JobContext, program: Uint8Array): Promise<string> {
  const r = await ctx.client.post<{ result: string }>('algod', '/v2/teal/disassemble', {}, { data: program, contentType: 'application/x-binary' }, 'live');
  return r.result;
}

async function existsOnChain(ctx: JobContext, address: string): Promise<boolean> {
  try {
    await ctx.client.get('indexer', `/v2/accounts/${address}`, { exclude: 'all' }, 'live');
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return false;
    throw e;
  }
}

/** A funded account to pay the simulated fee (the richest account SPQR knows), so unfunded senders can be tried. */
function feePayer(db: DB, fallback: string): string {
  const row = db.prepare('SELECT address FROM accounts WHERE microalgos IS NOT NULL ORDER BY microalgos DESC LIMIT 1').get() as { address: string } | undefined;
  return row?.address ?? getMeta(db, 'sim_fee_payer') ?? fallback;
}

/** true: the program approves; false: it rejects; null: the simulation failed for another reason. */
async function simulateOne(
  ctx: JobContext,
  sp: algosdk.SuggestedParams,
  payer: string,
  appId: number,
  how: 'update' | 'delete',
  sender: string,
  args: Uint8Array[],
  approval: Uint8Array,
  clear: Uint8Array,
): Promise<boolean | null> {
  const callParams = { ...sp, fee: 0, flatFee: true };
  // Replace it with a DIFFERENT program (same version, `pushint 1`): an update to the very same program can be
  // allowed (e.g. Wormhole's bridge approves the program whose hash governance last authorised) and changes nothing.
  const replacement = Uint8Array.of(approval[0] ?? 6, 0x81, 0x01);
  const call =
    how === 'update'
      ? algosdk.makeApplicationUpdateTxnFromObject({ sender, appIndex: appId, approvalProgram: replacement, clearProgram: clear, appArgs: args, suggestedParams: callParams })
      : algosdk.makeApplicationDeleteTxnFromObject({ sender, appIndex: appId, appArgs: args, suggestedParams: callParams });
  const pay = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: payer,
    receiver: payer,
    amount: 0,
    suggestedParams: { ...sp, fee: 2 * Number(sp.minFee), flatFee: true },
  });
  algosdk.assignGroupID([pay, call]);
  const req = new algosdk.modelsv2.SimulateRequest({
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: [new algosdk.SignedTransaction({ txn: pay }), new algosdk.SignedTransaction({ txn: call })] })],
    allowEmptySignatures: true,
    allowUnnamedResources: true,
    // A rekeyed sender (common for creators) is otherwise refused before the program runs.
    fixSigners: true,
  });
  try {
    const res = await ctx.client.post<SimulateResult>('algod', '/v2/transactions/simulate', {}, { data: algosdk.encodeMsgpack(req), contentType: 'application/msgpack' }, 'live');
    const msg = res['txn-groups']?.[0]?.['failure-message'];
    if (!msg) return true;
    if (/ApprovalProgram|logic eval|err opcode|assert failed/i.test(msg)) return false;
    return null;
  } catch (e) {
    if (e instanceof HttpError && e.status >= 400 && e.status < 500) return null;
    throw e;
  }
}

/** The facts about an application, from the cache while its program is unchanged (rechecked weekly). */
export async function appFacts(ctx: JobContext, appId: number): Promise<ContractFacts> {
  const key = `app:${appId}`;
  const address = applicationAddress(appId);
  let app: AlgodApp;
  try {
    app = await ctx.client.get<AlgodApp>('algod', `/v2/applications/${appId}`, {}, 'live');
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
    const f: ContractFacts = { kind: 'app', key, appId, address, hash: null, creator: null, sigOps: [], named: [], usesCreator: false, replaceableBy: [], anyone: false, simulated: false, deleted: true };
    store(ctx.db, f);
    return f;
  }
  const approval = b64(app.params['approval-program']);
  const clear = b64(app.params['clear-state-program']);
  const hash = sha256hex(approval, clear);
  const hit = cached(ctx.db, key, hash);
  if (hit) return hit;

  const creator = app.params.creator;
  const teal = parseTeal(await disassemble(ctx, approval));
  const stateAddrs = (app.params['global-state'] ?? [])
    .filter((g) => g.value.type === 1 && g.value.bytes && Buffer.from(g.value.bytes, 'base64').length === 32)
    .map((g) => encodeAddress(b64(g.value.bytes!)));
  const named: string[] = [];
  for (const a of [...new Set([...stateAddrs, ...teal.addresses])]) {
    if (named.length >= MAX_NAMED) break;
    if (a === creator || a === address || a === ZERO_ADDRESS) continue;
    if (await existsOnChain(ctx, a)) named.push(a);
  }

  const p = await ctx.client.get<SuggestedParamsJson>('algod', '/v2/transactions/params', {}, 'live');
  const sp: algosdk.SuggestedParams = {
    flatFee: true,
    fee: 0,
    minFee: p['min-fee'],
    firstValid: p['last-round'],
    lastValid: p['last-round'] + 1000,
    genesisID: p['genesis-id'],
    genesisHash: b64(p['genesis-hash']),
  };
  const payer = feePayer(ctx.db, creator);
  const selectors = [...teal.selectors].sort((a, b) => Number(LIKELY.has(b)) - Number(LIKELY.has(a))).slice(0, MAX_SELECTORS);
  const argSets: Uint8Array[][] = [[], ...selectors.map((h) => [hexBytes(h)])];
  const replaceableBy: ContractFacts['replaceableBy'] = [];
  const unanswered = new Set<string>();
  let anyone = false;
  let answered = false;
  for (const sender of [ANYONE, creator, ...named]) {
    for (const how of ['update', 'delete'] as const) {
      let clear_ = false;
      for (const args of argSets) {
        if (ctx.stopping.stopped) throw new Error('stopping');
        const ok = await simulateOne(ctx, sp, payer, appId, how, sender, args, approval, clear);
        if (ok !== null) answered = clear_ = true;
        if (ok) {
          if (sender === ANYONE) anyone = true;
          else replaceableBy.push({ address: sender, how });
          break;
        }
      }
      if (!clear_ && sender !== ANYONE) unanswered.add(sender);
    }
    if (anyone) break;
  }
  const f: ContractFacts = {
    kind: 'app',
    key,
    appId,
    address,
    hash,
    creator,
    sigOps: teal.sigOps,
    named,
    usesCreator: teal.usesCreator,
    replaceableBy,
    anyone,
    simulated: answered,
    unanswered: [...unanswered],
    note: answered ? undefined : 'the simulations gave no clear answer',
  };
  store(ctx.db, f);
  log.info('contracts: application checked', { app: appId, replaceableBy: replaceableBy.map((r) => `${r.address.slice(0, 6)}:${r.how}`).join(',') || 'nobody', anyone, sigOps: teal.sigOps.join(',') || 'none', named: named.length });
  return f;
}

interface IndexerLsigTxn {
  sender: string;
  signature?: { logicsig?: { logic?: string; signature?: string; 'multisig-signature'?: unknown; 'logic-multisig-signature'?: unknown } };
}

/** The facts about a LogicSig account, from a transaction it signed. */
export async function lsigFacts(ctx: JobContext, address: string): Promise<ContractFacts | null> {
  const key = `lsig:${address}`;
  const row = ctx.db.prepare('SELECT checked_at, facts FROM contract_checks WHERE key = ?').get(key) as { checked_at: number; facts: string } | undefined;
  if (row && Date.now() - row.checked_at < WEEK) return JSON.parse(row.facts) as ContractFacts;
  let page: { transactions?: IndexerLsigTxn[] };
  try {
    page = await ctx.client.get('indexer', `/v2/accounts/${address}/transactions`, { limit: 10 }, 'live');
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
  const ls = page.transactions?.find((t) => t.sender === address && t.signature?.logicsig?.logic)?.signature?.logicsig;
  if (!ls?.logic) return null;
  const program = b64(ls.logic);
  const delegated = !!(ls.signature || ls['multisig-signature'] || ls['logic-multisig-signature']);
  const base: ContractFacts = {
    kind: 'lsig',
    key,
    appId: null,
    address,
    hash: sha256hex(program),
    creator: null,
    sigOps: [],
    named: [],
    usesCreator: false,
    replaceableBy: [],
    anyone: false,
    simulated: false,
    delegatedBy: delegated ? address : null,
  };
  if (!delegated) {
    const teal = parseTeal(await disassemble(ctx, program));
    base.sigOps = teal.sigOps;
    for (const a of teal.addresses) {
      if (base.named.length >= MAX_NAMED) break;
      if (a !== address && (await existsOnChain(ctx, a))) base.named.push(a);
    }
  }
  store(ctx.db, base);
  return base;
}

/**
 * The verdict on the contract behind an address: the facts (cached), the verdicts on the keys they involve (from
 * `judge`, which must not check contracts again), and a matching review.
 */
export async function contractVerdictFor(
  ctx: JobContext,
  target: { appId: number } | { lsig: string },
  judge: (address: string) => Promise<RoleVerdict>,
  reviews: ContractReview[],
): Promise<RoleVerdict | undefined> {
  let f: ContractFacts | null;
  try {
    f = 'appId' in target ? await appFacts(ctx, target.appId) : await lsigFacts(ctx, target.lsig);
  } catch (e) {
    log.warn('contracts: check failed', { target: JSON.stringify(target), error: (e as Error).message });
    return undefined;
  }
  if (!f) return undefined;
  const addrs = new Set<string>([...f.replaceableBy.map((r) => r.address), ...f.named, ...(f.usesCreator && f.creator ? [f.creator] : [])]);
  const verdicts = new Map<string, RoleVerdict>();
  for (const a of addrs) verdicts.set(a, await judge(a));
  const review = reviews.find((r) => r.hash === f!.hash && (!r.key || r.key === f!.key));
  return contractVerdict(f, (a) => verdicts.get(a) ?? { status: 'unknown', detail: 'not checked' }, review);
}
