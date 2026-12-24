/**
 * Who controls an ASA admin role? Pure rules over facts read on-chain, so
 * they are testable. When the facts do not settle it, the answer is
 * "unknown", never a guess.
 *
 * Facts used (indexer GET /v2/accounts/{addr}):
 *   sig-type  the kind of signature the account last used: sig (Ed25519),
 *             msig (Ed25519 multisig), lsig (LogicSig), pqsig (salted key),
 *             absent if it never signed
 *   auth-addr the key it is rekeyed to, if any
 * plus whether the address is a known Falcon key, whether it is off the
 * Ed25519 curve (then no Ed25519 key can control it), and whether it was
 * proven to be an application account (address = SHA512_256("appID"||id)).
 */
/**
 *   falcon    a Falcon key, or an account rekeyed to one
 *   locked    a contract that, after review, no key can change
 *   pointer   not a key at all: an ARC-19 metadata pointer in the reserve role
 *   empty     role not set
 *   contract  a contract whose rules have not been settled yet
 *   ed25519   an ordinary key (or a contract such a key can replace)
 *   open      a contract anyone can replace or delete
 *   unknown   the facts do not settle it
 */
export type RoleStatus = 'falcon' | 'locked' | 'pointer' | 'empty' | 'contract' | 'ed25519' | 'open' | 'unknown';
export const ROLE_STATUSES: RoleStatus[] = ['falcon', 'locked', 'pointer', 'empty', 'contract', 'ed25519', 'open', 'unknown'];
export type AssetStatus = 'ready' | 'partial' | 'exposed' | 'check_contract' | 'unknown';
export const ROLES = ['manager', 'reserve', 'freeze', 'clawback'] as const;
export type Role = (typeof ROLES)[number];

export interface AddressFacts {
  address: string;
  /** The indexer knows the account (it has appeared on-chain). */
  exists: boolean;
  sigType?: string | null;
  authAddr?: string | null;
  /** Facts about the authoriser, when rekeyed. */
  auth?: AddressFacts;
  isFalcon: boolean;
  offCurve: boolean;
  /** Application id whose escrow address this is, if proven. */
  appId?: number | null;
  /** The verdict on the contract behind it (application or LogicSig account), when it was checked. */
  contract?: RoleVerdict;
}

export interface RoleVerdict {
  status: RoleStatus;
  detail: string;
}

/** Status of a key that signs for itself (not rekeyed). */
function ownKey(f: AddressFacts): RoleVerdict {
  if (f.isFalcon) return { status: 'falcon', detail: 'post-quantum key' };
  if (f.appId) return f.contract ? { status: f.contract.status, detail: `application ${f.appId}: ${f.contract.detail}` } : { status: 'contract', detail: `application ${f.appId}` };
  switch (f.sigType) {
    case 'sig':
      return { status: 'ed25519', detail: 'signs with an Ed25519 key' };
    case 'msig':
      return { status: 'ed25519', detail: 'Ed25519 multisig' };
    case 'lsig':
      return f.contract ? { status: f.contract.status, detail: `LogicSig account: ${f.contract.detail}` } : { status: 'contract', detail: 'LogicSig account' };
    case 'pqsig':
      return { status: 'unknown', detail: 'post-quantum key of an unrecognised scheme' };
  }
  // Off the curve rules out a single Ed25519 key, but not a multisig (also a
  // hash-derived address) or a contract: without a signature, say so.
  if (!f.exists) return { status: 'unknown', detail: 'has never signed anything on-chain: its key type cannot be read' };
  return f.offCurve
    ? { status: 'unknown', detail: 'has never signed; not a single Ed25519 key, but could be a multisig, a contract or an unused key' }
    : { status: 'unknown', detail: 'has never signed, so its key type cannot be read; its address is on the Ed25519 curve, which a post-quantum key never is, so it is not on one' };
}

export function roleStatus(address: string | null | undefined, facts: AddressFacts | undefined): RoleVerdict {
  if (!address) return { status: 'empty', detail: 'role not set' };
  if (!facts) return { status: 'unknown', detail: 'not checked yet' };
  if (facts.authAddr && facts.authAddr !== facts.address) {
    if (facts.auth?.isFalcon) return { status: 'falcon', detail: `rekeyed to post-quantum key ${facts.authAddr}` };
    // A rekeyed account's own sig-type is the signature its authoriser produced.
    if (facts.sigType === 'sig' || facts.sigType === 'msig') {
      return { status: 'ed25519', detail: `rekeyed to ${facts.sigType === 'msig' ? 'an Ed25519 multisig' : 'an Ed25519 key'} ${facts.authAddr}` };
    }
    if (facts.sigType === 'lsig') {
      const c = facts.auth?.contract;
      return c ? { status: c.status, detail: `rekeyed to LogicSig ${facts.authAddr}: ${c.detail}` } : { status: 'contract', detail: `rekeyed to LogicSig ${facts.authAddr}` };
    }
    if (facts.auth) {
      const v = ownKey(facts.auth);
      // A key that has never signed cannot show its type, but its address still tells one thing: a Falcon address is
      // built off the Ed25519 curve, so one ON the curve is never a Falcon key. The account is then not on Falcon:
      // an ordinary key, or a multisig or contract not used yet. (Only for the key an account is rekeyed to: an
      // address that holds a role or mints by itself and never signed may be an application account.)
      if (v.status === 'unknown' && !facts.auth.sigType && !facts.auth.appId && !facts.auth.offCurve) {
        return {
          status: 'ed25519',
          detail: `rekeyed to ${facts.authAddr}, which has never signed; its address is on the Ed25519 curve, which a post-quantum key never is, so it is not on one`,
        };
      }
      return { status: v.status, detail: `rekeyed to ${facts.authAddr}: ${v.detail}` };
    }
    return { status: 'unknown', detail: `rekeyed to ${facts.authAddr}` };
  }
  return ownKey(facts);
}

/** Roles that no classical key can use: they never stop an asset from being Ready. */
export const SAFE_ROLE: ReadonlySet<RoleStatus> = new Set(['falcon', 'locked', 'pointer', 'empty']);

/**
 * Overall status of a set of keys and roles:
 *   ready           every one on Falcon, a locked contract, a pointer or empty
 *   exposed         an ordinary key (or anyone) holds one, and none is on Falcon
 *   partial         some on Falcon, some on ordinary keys
 *   check_contract  no ordinary key, but a contract whose rules are not settled holds one
 *   unknown         otherwise
 */
export function overallStatus(s: readonly RoleStatus[]): AssetStatus {
  if (s.every((x) => SAFE_ROLE.has(x))) return 'ready';
  if (s.includes('ed25519') || s.includes('open')) return s.includes('falcon') ? 'partial' : 'exposed';
  if (s.includes('unknown')) return 'unknown';
  return 'check_contract';
}

export function assetStatus(roles: Record<Role, RoleStatus>): AssetStatus {
  return overallStatus(ROLES.map((r) => roles[r]));
}
