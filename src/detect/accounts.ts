/**
 * Account state rules. Pure functions, so the service and the tests share them.
 * "Falcon key" below means any post-quantum key: Falcon or, from AVM 14, ML-DSA.
 *
 * kinds:
 *   native           the address is a Falcon key's own address, not rekeyed away
 *   rekeyed          rekeyed to a Falcon key, and that key has signed for it
 *   rekeyed_pending  rekeyed to a known Falcon key that has not signed for it yet
 *   reverted         was one of the above, now controlled by a non-Falcon key
 *   logicsig         a Falcon LogicSig template account (the pre-v5 way to use Falcon)
 *
 * Every state carries `stateRound`, the round its kind was last established at.
 * The follower and the backfiller run side by side, so observations arrive out
 * of order: an observation older than stateRound only widens first/last rounds.
 */
import type { PqObservation } from './classify.js';
import { pqFamily } from './schemes.js';

export type AccountKind = 'native' | 'rekeyed' | 'rekeyed_pending' | 'reverted' | 'logicsig';

export interface AccountState {
  address: string;
  kind: AccountKind;
  /** The Falcon address that controls the account (itself, for native). */
  authPqAddr: string | null;
  firstRound: number;
  /** Latest round a Falcon key signed for this account; null if never seen. */
  lastPqRound: number | null;
  stateRound: number;
}

/** Is `addr` known to be a Falcon key's address (an authoriser seen signing)? */
export type FalconLookup = (addr: string) => boolean;

/** State of the sender after a post-quantum transaction it sent. */
export function applyObservation(
  prev: AccountState | undefined,
  obs: PqObservation,
  isFalcon: FalconLookup,
  maybeFalcon?: FalconLookup,
): AccountState | undefined {
  if (!pqFamily(obs.family)) return prev; // only post-quantum keys count (Falcon, ML-DSA); ECDSA and salted Ed25519 do not
  const firstRound = Math.min(prev?.firstRound ?? obs.round, obs.round);
  const lastPqRound = Math.max(prev?.lastPqRound ?? obs.round, obs.round);
  if (prev && obs.round < prev.stateRound) return { ...prev, firstRound, lastPqRound };

  let next: AccountState = {
    address: obs.sender,
    kind: obs.senderIsAuthorizer ? (obs.kind === 'lsig' ? 'logicsig' : 'native') : 'rekeyed',
    authPqAddr: obs.authorizer,
    firstRound,
    lastPqRound,
    stateRound: obs.round,
  };
  // The transaction itself may rekey the sender (applies after it is signed).
  if (obs.rekeyTo) next = applyAuth(next, obs.rekeyTo, isFalcon, obs.round, maybeFalcon);
  return next;
}

/**
 * State after learning the account's authoriser at `round` (from algod
 * `auth-addr`, or a rekey transaction). null = the account's own key.
 *
 * `maybeFalcon`: addresses that are not known Falcon keys but might still be
 * (off the Ed25519 curve, while history is incomplete). For those the state is
 * left as it was, to be decided once more is known, never guessed either way.
 */
export function applyAuth(
  prev: AccountState,
  authAddr: string | null,
  isFalcon: FalconLookup,
  round: number,
  maybeFalcon?: FalconLookup,
): AccountState {
  if (round < prev.stateRound) return prev;
  const base = { ...prev, stateRound: round };
  if (authAddr === null || authAddr === prev.address) {
    if (isFalcon(prev.address)) return { ...base, kind: prev.kind === 'logicsig' ? 'logicsig' : 'native', authPqAddr: prev.address };
    if (maybeFalcon?.(prev.address)) return prev;
    return { ...base, kind: 'reverted', authPqAddr: null };
  }
  if (isFalcon(authAddr)) {
    const signed = (prev.kind === 'rekeyed' || prev.kind === 'rekeyed_pending') && prev.authPqAddr === authAddr
      ? prev.kind
      : 'rekeyed_pending';
    return { ...base, kind: signed, authPqAddr: authAddr };
  }
  if (maybeFalcon?.(authAddr)) return prev;
  return { ...base, kind: 'reverted', authPqAddr: null };
}

/** A newly discovered account rekeyed to a known Falcon key (never seen signing). */
export function pendingAccount(address: string, authPqAddr: string, round: number): AccountState {
  return { address, kind: 'rekeyed_pending', authPqAddr, firstRound: round, lastPqRound: null, stateRound: round };
}

/** Kinds whose balance counts as "behind Falcon keys". */
export function isProtected(kind: AccountKind): boolean {
  return kind !== 'reverted';
}
