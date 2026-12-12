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
 */
import { saltedAddress } from './address.js';
import { schemeInfo, type SchemeFamily } from './schemes.js';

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
    multisig?: unknown;
    pqsig?: IndexerPQSig;
    logicsig?: { logic?: string; pqsig?: IndexerPQSig; signature?: string; 'multisig-signature'?: unknown; 'logic-multisig-signature'?: unknown };
  };
}

export type PqTxnKind = 'native' | 'rekeyed' | 'delegated';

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
  /** native / rekeyed by where the PQ key sits; delegated if it signed a LogicSig. */
  kind: PqTxnKind;
  /** Whether the sender is the PQ key's own account (true) or rekeyed to it (false). */
  senderIsAuthorizer: boolean;
  /** Set when the transaction itself rekeys the sender. */
  rekeyTo: string | null;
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
  if (!sig) return null;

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
