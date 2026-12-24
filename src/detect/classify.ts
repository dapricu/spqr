/**
 * Detection rules, applied to one top-level transaction as returned by the
 * Algorand indexer (GET /v2/transactions). Inner transactions carry no
 * signatures and are never inspected.
 *
 * A transaction is post-quantum when it carries a salted-key signature, either
 *   - at the top level: signature.pqsig                 (kind native / rekeyed)
 *   - inside a delegated LogicSig: signature.logicsig.pqsig   (kind delegated)
 * The signature's scheme, salt and public key fully determine the authorising
 * address: pqAddr = SHA512_256("PQA" || sch || slt || pk).
 *   pqAddr == sender                → the sender is a native PQ account
 *   pqAddr == auth-addr != sender   → the sender is rekeyed to that PQ key
 *
 * Before native accounts (AVM v12, from 25 Sep 2025) Falcon was used through
 * the Algorand Foundation's LogicSig template (algorandfoundation/falcon-signatures,
 * algorand/teal/PQlogicsigTMPL.teal): a contract account whose program checks
 * falcon_verify(TxID, arg 0, pk). Its bytes are fixed apart from a counter byte
 * and the key, so it is recognised exactly (kind "lsig"); the account address is
 * SHA512_256("Program" || program).
 */
import { encodeAddress, saltedAddress, sha512_256 } from './address.js';
import { schemeInfo, type SchemeFamily } from './schemes.js';
import { memberKinds, multisigV2AddressOf, multisigVerdict, readMultisigV2, type IndexerMultisig } from './multisig.js';

/** The subset of the indexer's transaction JSON that detection reads. */
export interface IndexerPQSig {
  'public-key': string; // base64
  scheme: string; // 2 ASCII characters, e.g. "f1"
  salt?: number; // omitted by the indexer when 0
  signature?: string; // base64
}

export interface IndexerTxn {
  id: string;
  sender: string;
  'confirmed-round': number;
  'round-time'?: number;
  'auth-addr'?: string;
  'rekey-to'?: string;
  'tx-type'?: string;
  signature?: {
    sig?: string;
    multisig?: IndexerMultisig;
    pqsig?: IndexerPQSig;
    logicsig?: { logic?: string; pqsig?: IndexerPQSig; signature?: string; 'multisig-signature'?: unknown; 'logic-multisig-signature'?: IndexerMultisig };
  };
}

export type PqTxnKind = 'native' | 'rekeyed' | 'delegated' | 'lsig';

export interface PqObservation {
  txid: string;
  round: number;
  /** Unix seconds of the block, when the indexer gives it. */
  time: number | null;
  sender: string;
  /** Address derived from the signature: the PQ key that authorised the txn. */
  authorizer: string;
  scheme: string;
  family: SchemeFamily;
  /** native / rekeyed by where the PQ key sits; delegated if it signed a LogicSig; lsig for the Falcon LogicSig template. */
  kind: PqTxnKind;
  /** Whether the sender is the PQ key's own account (true) or rekeyed to it (false). */
  senderIsAuthorizer: boolean;
  /** Set when the transaction itself rekeys the sender. */
  rekeyTo: string | null;
  /** For a version 2 multisig: its post-quantum members that signed, which are post-quantum keys in their own right. */
  members?: { address: string; scheme: string }[];
}

export class DetectionError extends Error {}

/**
 * Classify one indexer transaction. Returns null when it carries no salted-key
 * signature. Throws DetectionError if the signature does not authorise the
 * sender (cannot happen for a confirmed transaction: it signals a decoding bug).
 */
export function classifyTxn(txn: IndexerTxn): PqObservation | null {
  const top = txn.signature?.pqsig;
  const delegated = txn.signature?.logicsig?.pqsig;
  const sig = top ?? delegated;
  if (!sig) return classifyMultisigV2(txn) ?? classifyTemplateLsig(txn);

  const pk = Buffer.from(sig['public-key'], 'base64');
  const authorizer = saltedAddress(sig.scheme, sig.salt ?? 0, pk);
  const authAddr = txn['auth-addr'] || txn.sender;
  if (authorizer !== authAddr) {
    throw new DetectionError(
      `txn ${txn.id}: pqsig derives ${authorizer}, but the authorising address is ${authAddr}`,
    );
  }
  const senderIsAuthorizer = authorizer === txn.sender;
  return {
    txid: txn.id,
    round: txn['confirmed-round'],
    time: txn['round-time'] ?? null,
    sender: txn.sender,
    authorizer,
    scheme: sig.scheme,
    family: schemeInfo(sig.scheme).family,
    kind: top ? (senderIsAuthorizer ? 'native' : 'rekeyed') : 'delegated',
    senderIsAuthorizer,
    rekeyTo: txn['rekey-to'] || null,
  };
}

/** Byte layout of the compiled Falcon LogicSig template (1805 bytes). */
const TEMPLATE_HEAD = [0x0c, 0x26, 0x01, 0x01, -1, 0x31, 0x17, 0x2d, 0x80, 0x81, 0x0e]; // -1: counter byte
const FALCON_1024_PK_SIZE = 1793;
export const FALCON_LSIG_TEMPLATE_SIZE = TEMPLATE_HEAD.length + FALCON_1024_PK_SIZE + 1;
export const FALCON_LSIG_SCHEME = 'lsig-f1';

/** Is this program the Falcon-1024 LogicSig template? Returns the embedded public key. */
export function falconTemplateKey(program: Uint8Array): Uint8Array | null {
  if (program.length !== FALCON_LSIG_TEMPLATE_SIZE) return null;
  for (let i = 0; i < TEMPLATE_HEAD.length; i++) {
    if (TEMPLATE_HEAD[i] !== -1 && program[i] !== TEMPLATE_HEAD[i]) return null;
  }
  if (program[program.length - 1] !== 0x85) return null; // falcon_verify
  return program.subarray(TEMPLATE_HEAD.length, TEMPLATE_HEAD.length + FALCON_1024_PK_SIZE);
}

/** Address of a LogicSig contract account: SHA512_256("Program" || program). */
export function logicSigAddress(program: Uint8Array): string {
  return encodeAddress(sha512_256(new TextEncoder().encode('Program'), program));
}

function classifyTemplateLsig(txn: IndexerTxn): PqObservation | null {
  const ls = txn.signature?.logicsig;
  if (!ls?.logic || ls.signature || ls['multisig-signature'] || ls['logic-multisig-signature']) return null; // delegated, not a contract account
  const program = Buffer.from(ls.logic, 'base64');
  if (!falconTemplateKey(program)) return null;
  const authorizer = logicSigAddress(program);
  const authAddr = txn['auth-addr'] || txn.sender;
  if (authorizer !== authAddr) {
    throw new DetectionError(`txn ${txn.id}: Falcon LogicSig address ${authorizer}, but the authorising address is ${authAddr}`);
  }
  const senderIsAuthorizer = authorizer === txn.sender;
  return {
    txid: txn.id,
    round: txn['confirmed-round'],
    time: txn['round-time'] ?? null,
    sender: txn.sender,
    authorizer,
    scheme: FALCON_LSIG_SCHEME,
    family: 'falcon',
    kind: 'lsig',
    senderIsAuthorizer,
    rekeyTo: txn['rekey-to'] || null,
  };
}

/** Our scheme tag for a version 2 multisig found post-quantum (src/detect/multisig.ts). */
export const MULTISIG_V2_SCHEME = 'msig-v2';

/**
 * A version 2 multisig, at the top level or delegating a LogicSig: an observation only when SPQR's rule finds it
 * post-quantum from what this transaction shows (its classical members, and the ones that did not sign, cannot reach
 * the threshold). Version 1 multisigs (Ed25519 only) and undecided or exposed ones give null.
 */
function classifyMultisigV2(txn: IndexerTxn): PqObservation | null {
  const top = txn.signature?.multisig;
  const delegated = txn.signature?.logicsig?.['logic-multisig-signature'];
  let m;
  try {
    m = readMultisigV2(top?.version === 2 ? top : delegated);
  } catch (e) {
    throw new DetectionError(`txn ${txn.id}: ${(e as Error).message}`);
  }
  if (!m) return null;
  const authorizer = multisigV2AddressOf(m);
  const authAddr = txn['auth-addr'] || txn.sender;
  if (authorizer !== authAddr) {
    throw new DetectionError(`txn ${txn.id}: multisig v2 address ${authorizer}, but the authorising address is ${authAddr}`);
  }
  const kinds = memberKinds(m.members);
  if (multisigVerdict(m.threshold, m.members.map((x, i) => ({ weight: x.weight, kind: kinds[i]! }))) !== 'ready') return null;
  const signers = new Map<string, string>();
  for (const x of m.members) if (x.scheme && schemeInfo(x.scheme).postQuantum) signers.set(x.address, x.scheme);
  const senderIsAuthorizer = authorizer === txn.sender;
  return {
    txid: txn.id,
    round: txn['confirmed-round'],
    time: txn['round-time'] ?? null,
    sender: txn.sender,
    authorizer,
    scheme: MULTISIG_V2_SCHEME,
    family: 'multisig',
    kind: top?.version === 2 ? (senderIsAuthorizer ? 'native' : 'rekeyed') : 'delegated',
    senderIsAuthorizer,
    rekeyTo: txn['rekey-to'] || null,
    members: [...signers].map(([address, scheme]) => ({ address, scheme })),
  };
}
