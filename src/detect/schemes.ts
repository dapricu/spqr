/**
 * Salted-key signature schemes (the `sch` field of a `pqsig`).
 *
 * go-algorand v5.1.1 protocol/sig_scheme.go defines ed, f1, f5 and ls; master
 * adds m4, m6, m8, k1 and r1. On mainnet (consensus v43) only f1 is enabled.
 * A `pqsig` is NOT necessarily post-quantum: ed, k1 and r1 are classical, and
 * ls is a program, not a key. Only the Falcon family counts for this dashboard.
 */
export type SchemeFamily = 'falcon' | 'ml-dsa' | 'classical' | 'logicsig' | 'unknown';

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
};

export function schemeInfo(id: string): SchemeInfo {
  return SCHEMES[id] ?? { id, label: `unknown scheme ${JSON.stringify(id)}`, family: 'unknown', postQuantum: false };
}

export function isFalconScheme(id: string): boolean {
  return schemeInfo(id).family === 'falcon';
}
