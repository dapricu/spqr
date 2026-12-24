/**
 * Salted-key signature schemes (the `sch` field of a `pqsig`).
 *
 * go-algorand v5.1.1 protocol/sig_scheme.go defines ed, f1, f5 and ls; master
 * adds m4, m6, m8, k1 and r1. On mainnet (consensus v43) only f1 is enabled;
 * AVM 14 (on FNet from Dec 2026, mainnet from the January 2027 release) enables
 * them all (checked against go-algorand 65573738, the FNet build).
 * A `pqsig` is NOT necessarily post-quantum: ed, k1 and r1 are classical, and
 * ls is a program, not a key. The dashboard counts the post-quantum families,
 * Falcon and ML-DSA (owner, 2026-12-24), and shows them apart.
 *
 * Naming: much of the code still says "Falcon" (isFalcon, the role status
 * 'falcon', the falcon_* columns) from before ML-DSA; there it means "a
 * post-quantum key", Falcon or ML-DSA.
 */
export type SchemeFamily = 'falcon' | 'ml-dsa' | 'multisig' | 'classical' | 'logicsig' | 'unknown';

/**
 * The families that count as post-quantum, in the order the site shows them. 'multisig': a version 2 multisig
 * (mixed members, src/detect/multisig.ts) whose classical members cannot reach the threshold on their own.
 */
export const PQ_FAMILIES = ['falcon', 'ml-dsa', 'multisig'] as const;
export type PqFamily = (typeof PQ_FAMILIES)[number];

export interface SchemeInfo {
  id: string;
  label: string;
  family: SchemeFamily;
  postQuantum: boolean;
}

const SCHEMES: Record<string, SchemeInfo> = {
  f1: { id: 'f1', label: 'Falcon-1024', family: 'falcon', postQuantum: true },
  f5: { id: 'f5', label: 'Falcon-512', family: 'falcon', postQuantum: true },
  m4: { id: 'm4', label: 'ML-DSA-44', family: 'ml-dsa', postQuantum: true },
  m6: { id: 'm6', label: 'ML-DSA-65', family: 'ml-dsa', postQuantum: true },
  m8: { id: 'm8', label: 'ML-DSA-87', family: 'ml-dsa', postQuantum: true },
  ed: { id: 'ed', label: 'Ed25519 (salted)', family: 'classical', postQuantum: false },
  k1: { id: 'k1', label: 'ECDSA secp256k1', family: 'classical', postQuantum: false },
  r1: { id: 'r1', label: 'ECDSA secp256r1', family: 'classical', postQuantum: false },
  ls: { id: 'ls', label: 'LogicSig program', family: 'logicsig', postQuantum: false },
  // Not a wire scheme: our tag for the Falcon-1024 LogicSig template (falcon_verify).
  'lsig-f1': { id: 'lsig-f1', label: 'Falcon-1024 LogicSig', family: 'falcon', postQuantum: true },
  // Not a wire scheme either: our tag for a version 2 multisig that SPQR's rule finds post-quantum.
  'msig-v2': { id: 'msig-v2', label: 'Post-quantum multisig', family: 'multisig', postQuantum: true },
};

export function schemeInfo(id: string): SchemeInfo {
  return SCHEMES[id] ?? { id, label: `unknown scheme ${JSON.stringify(id)}`, family: 'unknown', postQuantum: false };
}

export function isFalconScheme(id: string): boolean {
  return schemeInfo(id).family === 'falcon';
}

/** Is this scheme a post-quantum key (Falcon or ML-DSA)? Classical salted keys and salted LogicSigs are not. */
export function isPqScheme(id: string): boolean {
  return schemeInfo(id).postQuantum;
}

/** The post-quantum family of a family name, or null for classical, LogicSig and unknown ones. */
export function pqFamily(family: SchemeFamily): PqFamily | null {
  return (PQ_FAMILIES as readonly string[]).includes(family) ? (family as PqFamily) : null;
}

/** Scheme ids that count as post-quantum keys, as an SQL list (the authorizers table's `scheme`). */
export const PQ_SCHEMES_SQL = Object.values(SCHEMES)
  .filter((s) => s.postQuantum)
  .map((s) => `'${s.id}'`)
  .join(',');

const idsOf = (f: SchemeFamily) => Object.values(SCHEMES).filter((s) => s.family === f).map((s) => `'${s.id}'`).join(',');

/** SQL expression giving the family ('falcon' / 'ml-dsa' / 'multisig') of a scheme column; anything else is Falcon, as before ML-DSA. */
export const familySql = (col: string) =>
  `CASE WHEN ${col} IN (${idsOf('ml-dsa')}) THEN 'ml-dsa' WHEN ${col} IN (${idsOf('multisig')}) THEN 'multisig' ELSE 'falcon' END`;
