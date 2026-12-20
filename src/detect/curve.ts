/**
 * Edwards25519 point test (decompression succeeds?), over-approximating like go-algorand's IsOffEd25519Curve:
 * non-canonical y (>= p) is reduced, so it still counts as a point. An address that is NOT a point can never be an
 * Ed25519 public key, so no Ed25519 private key can sign for it; and a Falcon address is built to be off the curve
 * (the canonical salt is the lowest whose address is not a point), so an address ON the curve is never a Falcon key.
 *
 * Pure BigInt, no Node imports: the site's Censor uses it too.
 */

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
