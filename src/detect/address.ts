/**
 * Algorand addresses and post-quantum ("salted") address derivation.
 *
 * Mirrors go-algorand v5.1.1:
 *   data/basics/salted_address.go  SaltedAddress = SHA512_256("PQA" || scheme[2] || salt[1] || pk)
 *   protocol/hash.go               PostQuantumAddress HashID = "PQA"
 *   protocol/sig_scheme.go         scheme ids ("f1" = Falcon-1024, ...)
 * and algosdk 3.9.0 encoding/address.ts (addressFromPQKey).
 *
 * Only node:crypto is used, so the derivation has no third-party dependency.
 */
import { createHash } from 'node:crypto';

export const ZERO_ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ';

/** Domain-separation prefix for salted (post-quantum) addresses. */
export const PQ_ADDRESS_DOMAIN = 'PQA';
/** Domain-separation prefix for application escrow addresses. */
const APP_ID_DOMAIN = 'appID';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function sha512_256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash('sha512-256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) >>> 0;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error(`invalid base32 character ${JSON.stringify(ch)}`);
    value = ((value << 5) | v) >>> 0;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

/** 32 raw bytes → 58-character Algorand address (with its 4-byte checksum). */
export function encodeAddress(pk: Uint8Array): string {
  if (pk.length !== 32) throw new Error(`address must be 32 bytes, got ${pk.length}`);
  const checksum = sha512_256(pk).subarray(28);
  const buf = new Uint8Array(36);
  buf.set(pk);
  buf.set(checksum, 32);
  return base32Encode(buf);
}

/** 58-character Algorand address → 32 raw bytes. Throws on a bad checksum. */
export function decodeAddress(addr: string): Uint8Array {
  if (addr.length !== 58) throw new Error(`address must be 58 characters, got ${addr.length}`);
  const raw = base32Decode(addr);
  const pk = raw.subarray(0, 32);
  const expected = sha512_256(pk).subarray(28);
  for (let i = 0; i < 4; i++) {
    if (raw[32 + i] !== expected[i]) throw new Error('wrong address checksum');
  }
  return pk.slice();
}

export function isValidAddress(addr: string): boolean {
  try {
    decodeAddress(addr);
    return true;
  } catch {
    return false;
  }
}

/** SHA512_256("PQA" || scheme || salt || pk): the address a salted-key signature authorises. */
export function saltedAddressBytes(scheme: string, salt: number, pk: Uint8Array): Uint8Array {
  const sch = schemeBytes(scheme);
  if (!Number.isInteger(salt) || salt < 0 || salt > 255) throw new Error(`salt out of range: ${salt}`);
  return sha512_256(new TextEncoder().encode(PQ_ADDRESS_DOMAIN), sch, Uint8Array.of(salt), pk);
}

export function saltedAddress(scheme: string, salt: number, pk: Uint8Array): string {
  return encodeAddress(saltedAddressBytes(scheme, salt, pk));
}

/**
 * The canonical salt: the lowest 0..255 whose salted address is NOT an Ed25519
 * curve point, so a post-quantum account can never collide with an Ed25519 one.
 * (go-algorand basics.CanonicalAddressSalt; algosdk addressFromPQKey.)
 */
export function canonicalSalt(scheme: string, pk: Uint8Array): { salt: number; address: string } {
  for (let salt = 0; salt <= 255; salt++) {
    const bytes = saltedAddressBytes(scheme, salt, pk);
    if (!isEd25519Point(bytes)) return { salt, address: encodeAddress(bytes) };
  }
  throw new Error('no canonical salt exists for this public key and scheme');
}

export function schemeBytes(scheme: string): Uint8Array {
  const b = new TextEncoder().encode(scheme);
  if (b.length !== 2) throw new Error(`scheme must be 2 bytes, got ${JSON.stringify(scheme)}`);
  return b;
}

/** Escrow address of an application (SHA512_256("appID" || uint64be(id))). */
export function applicationAddress(appId: number | bigint): string {
  const id = new Uint8Array(8);
  new DataView(id.buffer).setBigUint64(0, BigInt(appId));
  return encodeAddress(sha512_256(new TextEncoder().encode(APP_ID_DOMAIN), id));
}

// ---------------------------------------------------------------------------
// Edwards25519 point test (decompression succeeds?), over-approximating like
// go-algorand's IsOffEd25519Curve: non-canonical y (>= p) is reduced, so it
// still counts as a point. An address that is NOT a point can never be an
// Ed25519 public key, so no Ed25519 private key can sign for it.

const P = (1n << 255n) - 19n;

function modPow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = ((base % P) + P) % P;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}

const D = (((-121665n * modPow(121666n, P - 2n)) % P) + P) % P;
const SQRT_M1 = modPow(2n, (P - 1n) / 4n);

export function isEd25519Point(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i]! & 0x7f : bytes[i]!);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  if (v === 0n) return false;
  const x2 = (u * modPow(v, P - 2n)) % P;
  const x = modPow(x2, (P + 3n) / 8n);
  if ((x * x) % P === x2) return true;
  const x1 = (x * SQRT_M1) % P;
  return (x1 * x1) % P === x2;
}

/** True when the address is off the Ed25519 curve: no Ed25519 key can control it. */
export function isOffCurveAddress(addr: string): boolean {
  return !isEd25519Point(decodeAddress(addr));
}
