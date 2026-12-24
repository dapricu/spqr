/**
 * Multisig version 2 ("hybrid" multisig), expected with or after the January 2027 release (a stretch goal there,
 * else Q1 2027; not on FNet yet when this was written, 24 Dec 2026).
 *
 * Source: go-algorand PRs #6852 (wire types), #6861 (consensus rules) and #6865 (algokey), Dec 2026:
 *   - a weighted threshold account whose members are salted-key addresses of any scheme (Ed25519, Falcon, ML-DSA,
 *     ECDSA); a member's public key stays hidden until it signs;
 *   - address = SHA-512/256("MultisigAddr" || 0x02 || salt[1] || threshold[8] || member_1 || ... || member_n), a
 *     member being extra_weight[8] || key[32] (big-endian), key = the member's salted-key address;
 *   - each signing subsig carries a salted-key signature (SKsig) that derives its key, and weighs extra_weight + 1;
 *     the weights of the signers must reach the threshold. A raw Ed25519 `sig` and the `ls` scheme are refused.
 *
 * SPQR's rule (owner, 2026-12-24): a version 2 multisig counts as post-quantum only if its classical members cannot
 * reach the threshold on their own. A transaction shows the scheme of the members that signed it; the others stay
 * unknown and are counted against the multisig, so it is "ready" only when even an all-classical rest stays short.
 *
 * The indexer's JSON for version 2 is not published yet: `readMultisigV2` is the one place that maps it, with the
 * names guessed below. Check it against the first FNet transactions that carry one.
 */
import { decodeAddress, encodeAddress, saltedAddress, sha512_256 } from './address.js';
import { schemeInfo } from './schemes.js';
import type { IndexerPQSig } from './classify.js';

/** The indexer's multisig object; the version 2 fields are guesses (see above). */
export interface IndexerMultisig {
  version?: number;
  threshold?: number;
  /** v2: the salt that puts the address off the Ed25519 curve (codec `slt`). */
  salt?: number;
  subsignature?: IndexerMultisigSubsig[];
}
export interface IndexerMultisigSubsig {
  /** v1: an Ed25519 public key. v2: the member's salted-key address (32 bytes). */
  'public-key'?: string;
  signature?: string;
  /** v2: extra weight (codec `w`); the member weighs this + 1. */
  'extra-weight'?: number;
  /** v2: the member's salted-key signature (codec `sksig`), under whichever name the indexer gives it. */
  pqsig?: IndexerPQSig;
  'salted-key-signature'?: IndexerPQSig;
  sksig?: IndexerPQSig;
}

export interface MultisigMember {
  /** The member's salted-key address. */
  address: string;
  weight: number;
  /** The scheme it signed with in this transaction, or null if it did not sign. */
  scheme: string | null;
}
export interface MultisigV2 {
  salt: number;
  threshold: number;
  members: MultisigMember[];
}

export type MemberKind = 'pq' | 'classical' | 'unknown';
/** ready: post-quantum; exposed: classical keys alone can sign; undecided: depends on members not seen yet; unusable: can never sign. */
export type MultisigVerdict = 'ready' | 'exposed' | 'undecided' | 'unusable';

const be64 = (n: number | bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n));
  return b;
};

/** Address of a version 2 multisig (go-algorand #6861). */
export function multisigV2Address(salt: number, threshold: number | bigint, members: { address: string; extraWeight: number | bigint }[]): string {
  if (!Number.isInteger(salt) || salt < 0 || salt > 255) throw new Error(`salt out of range: ${salt}`);
  const parts: Uint8Array[] = [new TextEncoder().encode('MultisigAddr'), Uint8Array.of(2, salt), be64(threshold)];
  for (const m of members) parts.push(be64(m.extraWeight), decodeAddress(m.address));
  return encodeAddress(sha512_256(...parts));
}

const subsigSignature = (s: IndexerMultisigSubsig): IndexerPQSig | undefined => s.pqsig ?? s['salted-key-signature'] ?? s.sksig;

/**
 * Read a version 2 multisig from the indexer's JSON: its members with their weights and, for those that signed, the
 * scheme (after checking that their signature's key derives the member's address). null for version 1. Throws on
 * an inconsistent one, like the other detectors.
 */
export function readMultisigV2(ms: IndexerMultisig | undefined): MultisigV2 | null {
  if (!ms || ms.version !== 2) return null;
  const subs = ms.subsignature ?? [];
  if (!Number.isSafeInteger(ms.threshold) || !subs.length) throw new Error('multisig v2 without a threshold or members');
  const members = subs.map((s, i): MultisigMember => {
    if (!s['public-key']) throw new Error(`multisig v2 member ${i} has no key`);
    const address = encodeAddress(Buffer.from(s['public-key'], 'base64'));
    const sig = subsigSignature(s);
    if (s.signature && !sig) throw new Error(`multisig v2 member ${i} signs with a raw Ed25519 signature, which v2 refuses`);
    let scheme: string | null = null;
    if (sig) {
      const derived = saltedAddress(sig.scheme, sig.salt ?? 0, Buffer.from(sig['public-key'], 'base64'));
      if (derived !== address) throw new Error(`multisig v2 member ${i}: its signature derives ${derived}, not ${address}`);
      scheme = sig.scheme;
    }
    return { address, weight: Number(s['extra-weight'] ?? 0) + 1, scheme };
  });
  return { salt: ms.salt ?? 0, threshold: ms.threshold!, members };
}

export function multisigV2AddressOf(m: MultisigV2): string {
  return multisigV2Address(m.salt, m.threshold, m.members.map((x) => ({ address: x.address, extraWeight: x.weight - 1 })));
}

/** What a member is, from the scheme it signed with. A member listed twice takes what any of its entries showed. */
export function memberKinds(members: MultisigMember[]): MemberKind[] {
  const known = new Map<string, MemberKind>();
  for (const m of members) if (m.scheme) known.set(m.address, schemeInfo(m.scheme).postQuantum ? 'pq' : 'classical');
  return members.map((m) => known.get(m.address) ?? 'unknown');
}

/** SPQR's rule: post-quantum only if the classical members, with every unknown one counted as classical, stay short of the threshold. */
export function multisigVerdict(threshold: number, members: { weight: number; kind: MemberKind }[]): MultisigVerdict {
  const sum = (k?: MemberKind) => members.filter((m) => !k || m.kind === k).reduce((s, m) => s + m.weight, 0);
  if (sum() < threshold) return 'unusable';
  const classical = sum('classical');
  if (classical >= threshold) return 'exposed';
  return classical + sum('unknown') < threshold ? 'ready' : 'undecided';
}
