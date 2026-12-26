/**
 * The Censor: look up one public address, ASA or application and say who controls it, from the visitor's own
 * browser through Nodely's public API (so it spends neither the server's quota nor anyone's secrets).
 *
 * Public data only. Anything that looks like a seed phrase or a private key is refused before it leaves the page.
 */
import { sha512_256 } from 'js-sha512';
import { isEd25519Point } from '../../src/detect/curve';
import { algos, esc, fmtCompact, fmtInt } from './format';
import { REKEY_PACKAGES, rekeyScript } from './rekey-script';

const ALGOD = 'https://mainnet-api.4160.nodely.dev';
const INDEXER = 'https://mainnet-idx.4160.nodely.dev';
/** NFD (Algorand names, name.algo): resolve a name, and name the addresses shown. */
const NFD = 'https://api.nf.domains';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ZERO = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ';

type Status = 'falcon' | 'ed25519' | 'contract' | 'pointer' | 'empty' | 'unknown';
interface KeyCheck {
  address: string;
  status: Status;
  detail: string;
  algo: number | null;
}

// ---------------------------------------------------------------- encoding

function base32(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function encodeAddress(pk: Uint8Array): string {
  const sum = new Uint8Array(sha512_256.arrayBuffer(pk)).subarray(28);
  const all = new Uint8Array(36);
  all.set(pk);
  all.set(sum, 32);
  return base32(all).slice(0, 58);
}

function decodeAddress(a: string): Uint8Array | null {
  if (!/^[A-Z2-7]{58}$/.test(a)) return null;
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const c of a) {
    value = (value << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const pk = Uint8Array.from(out.slice(0, 32));
  return encodeAddress(pk) === a ? pk : null;
}

function appAddress(id: number): string {
  const b = new Uint8Array(13);
  b.set(new TextEncoder().encode('appID'));
  new DataView(b.buffer).setBigUint64(5, BigInt(id));
  return encodeAddress(new Uint8Array(sha512_256.arrayBuffer(b)));
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The Algorand Foundation's Falcon LogicSig template (1805 bytes: fixed head, a counter byte, the public key). */
function isFalconTemplate(program: Uint8Array): boolean {
  const head = [0x0c, 0x26, 0x01, 0x01, -1, 0x31, 0x17, 0x2d, 0x80, 0x81, 0x0e];
  if (program.length !== head.length + 1793 + 1) return false;
  return head.every((v, i) => v < 0 || program[i] === v);
}

// ---------------------------------------------------------------- network

async function get<T>(url: string): Promise<T | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20_000);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return (await r.json()) as T;
  } finally {
    clearTimeout(t);
  }
}

/** Names for addresses, in one request (missing or failing lookups simply show no name). */
async function nfdNames(addresses: string[]): Promise<Record<string, string>> {
  const list = [...new Set(addresses)].filter(Boolean).slice(0, 20);
  if (!list.length) return {};
  try {
    const r = await get<Record<string, { name?: string }[]>>(`${NFD}/nfd/v2/address?${list.map((a) => `address=${a}`).join('&')}&limit=1&view=tiny`);
    return Object.fromEntries(Object.entries(r ?? {}).filter(([, v]) => v?.[0]?.name).map(([k, v]) => [k, v[0]!.name!]));
  } catch {
    return {};
  }
}

/** The address a name points to (its deposit account), and who owns the name. */
async function resolveNfd(name: string): Promise<{ name: string; address: string; owner: string | null } | null> {
  let r: { name: string; depositAccount?: string; owner?: string; caAlgo?: string[] } | null;
  try {
    r = await get(`${NFD}/nfd/${encodeURIComponent(name)}?view=brief`);
  } catch {
    return null; // NFD answers 400 for a name that cannot exist
  }
  if (!r) return null;
  const address = r.depositAccount ?? r.caAlgo?.[0] ?? r.owner;
  return address ? { name: r.name, address, owner: r.owner ?? null } : null;
}

/** A multisig as the indexer gives it; the version 2 fields are guesses until it is live (src/detect/multisig.ts). */
interface Msig {
  version?: number;
  threshold?: number;
  subsignature?: { 'public-key'?: string; 'extra-weight'?: number; pqsig?: { scheme?: string }; 'salted-key-signature'?: { scheme?: string }; sksig?: { scheme?: string } }[];
}
interface Sig {
  sig?: string;
  multisig?: Msig;
  pqsig?: { scheme?: string };
  logicsig?: { logic?: string; signature?: string; 'multisig-signature'?: unknown; 'logic-multisig-signature'?: Msig };
}

/**
 * A multisig. Version 1 holds Ed25519 keys only. Version 2 (mixed members, expected with or after the January 2027
 * release) is post-quantum only if its classical members, with those not seen signing counted as classical, cannot
 * reach the threshold on their own: SPQR's rule, as on the server.
 */
function multisigWith(m: Msig): { status: Status; what: string } {
  if (m.version !== 2) return { status: 'ed25519', what: 'an Ed25519 multisig' };
  const subs = m.subsignature ?? [];
  const seen = new Map<string, boolean>(); // member key -> post-quantum?
  for (const x of subs) {
    const sch = (x.pqsig ?? x['salted-key-signature'] ?? x.sksig)?.scheme;
    if (sch && x['public-key']) seen.set(x['public-key'], !!PQ_SCHEME[sch]);
  }
  const weight = (x: (typeof subs)[number]) => Number(x['extra-weight'] ?? 0) + 1;
  let classical = 0;
  let unknown = 0;
  for (const x of subs) {
    const pq = seen.get(x['public-key'] ?? '');
    if (pq === false) classical += weight(x);
    else if (pq === undefined) unknown += weight(x);
  }
  const thr = Number(m.threshold ?? 0);
  if (classical >= thr) return { status: 'ed25519', what: `a multisig whose classical members can reach its threshold of ${thr} alone` };
  if (classical + unknown < thr) return { status: 'falcon', what: `a post-quantum multisig: its classical members cannot reach its threshold of ${thr} alone` };
  return { status: 'unknown', what: 'a mixed multisig with members not seen signing yet, so its keys cannot all be read' };
}
interface Txn {
  sender: string;
  'auth-addr'?: string;
  'confirmed-round': number;
  signature?: Sig;
}

/** Salted-key schemes (a pqsig's `scheme`): post-quantum ones, and the classical ones AVM 14 adds to the same field. */
const PQ_SCHEME: Record<string, string> = { f1: 'Falcon-1024', f5: 'Falcon-512', m4: 'ML-DSA-44', m6: 'ML-DSA-65', m8: 'ML-DSA-87' };
const CLASSICAL_SCHEME: Record<string, string> = { k1: 'an ECDSA secp256k1 key', r1: 'an ECDSA secp256r1 key', ed: 'a salted Ed25519 key' };

/** What kind of key produced a signature. The status 'falcon' means any post-quantum key, Falcon or ML-DSA. */
function signedWith(s: Sig | undefined): { status: Status; what: string } | null {
  if (!s) return null;
  if (s.pqsig) {
    const sch = s.pqsig.scheme ?? '?';
    if (PQ_SCHEME[sch]) return { status: 'falcon', what: `a post-quantum ${PQ_SCHEME[sch]} key` };
    if (CLASSICAL_SCHEME[sch]) return { status: 'ed25519', what: `${CLASSICAL_SCHEME[sch]}, which is not post-quantum` };
    if (sch === 'ls') return { status: 'contract', what: 'a salted LogicSig program' };
    return { status: 'unknown', what: `a key of scheme ${sch}` };
  }
  if (s.multisig) return multisigWith(s.multisig);
  if (s.logicsig) {
    const ls = s.logicsig;
    if (ls['logic-multisig-signature']?.version === 2) {
      const m = multisigWith(ls['logic-multisig-signature']);
      return { ...m, what: `a LogicSig delegated by ${m.what}` };
    }
    if (ls.signature || ls['multisig-signature'] || ls['logic-multisig-signature']) return { status: 'ed25519', what: 'a LogicSig delegated by an ordinary key' };
    if (ls.logic && isFalconTemplate(b64(ls.logic))) return { status: 'falcon', what: "the Falcon LogicSig template (falcon_verify)" };
    return { status: 'contract', what: 'a LogicSig program' };
  }
  if (s.sig) return { status: 'ed25519', what: 'an Ed25519 key' };
  return null;
}

/** Who controls an address: its authoriser (itself, or the key it is rekeyed to) and the signature that key leaves. */
async function checkKey(address: string): Promise<KeyCheck> {
  const acct = await get<{ account: { amount: number; 'auth-addr'?: string; 'sig-type'?: string } }>(`${INDEXER}/v2/accounts/${address}?exclude=all`);
  if (!acct) return { address, status: 'unknown', detail: 'this address has never appeared on-chain', algo: null };
  const controller = acct.account['auth-addr'] ?? address;
  const rekeyed = controller !== address;
  const page = await get<{ transactions: Txn[] }>(`${INDEXER}/v2/accounts/${address}/transactions?limit=25`);
  let seen = (page?.transactions ?? []).filter((t) => t.sender === address && (t['auth-addr'] ?? t.sender) === controller).sort((a, b) => b['confirmed-round'] - a['confirmed-round'])[0];
  if (!seen && rekeyed) {
    const own = await get<{ transactions: Txn[] }>(`${INDEXER}/v2/accounts/${controller}/transactions?limit=25`);
    seen = (own?.transactions ?? []).filter((t) => (t['auth-addr'] ?? t.sender) === controller).sort((a, b) => b['confirmed-round'] - a['confirmed-round'])[0];
  }
  const algo = algos(acct.account.amount);
  const via = rekeyed ? `rekeyed to ${controller}, which signs with ` : 'signs with ';
  const k = signedWith(seen?.signature);
  if (k) return { address, status: k.status, detail: `${via}${k.what} (seen in round ${fmtInt(seen!['confirmed-round'])})`, algo };
  // No signature to read, but a post-quantum address is built off the Ed25519 curve: a key ON the curve never is one.
  // Only for the key an account is rekeyed to (an account that never signed for itself may be an application).
  const ctl = rekeyed ? decodeAddress(controller) : null;
  if (ctl && isEd25519Point(ctl)) {
    return {
      address,
      status: 'ed25519',
      detail: `rekeyed to ${controller}, an address on the Ed25519 curve, so not a post-quantum key`,
      algo,
    };
  }
  return {
    address,
    status: 'unknown',
    detail: rekeyed ? `rekeyed to ${controller}, which has not signed recently, so its key type cannot be read` : 'no recent signature, so its key type cannot be read',
    algo,
  };
}

// ---------------------------------------------------------------- verdicts

const LABEL: Record<Status, string> = { falcon: 'Post-quantum', ed25519: 'Ed25519', contract: 'Contract', pointer: 'Pointer', empty: 'Empty', unknown: 'Unknown' };
const ico = (id: string) => `<svg class="ico" aria-hidden="true" focusable="false"><use href="#${id}"/></svg>`;
/** An ordinary key that signs with ECDSA (AVM 14) is labelled as such, not as Ed25519. */
const tag = (s: Status, detail = '') => `<span class="tag role-${s}">${ico(`r-${s}`)}${s === 'ed25519' && /\bECDSA\b/.test(detail) ? 'ECDSA' : LABEL[s]}</span>`;
let names: Record<string, string> = {};
const acctLink = (a: string) =>
  `<a href="https://allo.info/account/${esc(a)}" class="mono">${esc(a.slice(0, 6))}…${esc(a.slice(-4))}</a>${names[a] ? ` <a href="https://app.nf.domains/name/${esc(names[a]!)}" class="nfd">${esc(names[a]!)}</a>` : ''}`;

function overall(s: Status[]): { word: string; cls: string; icon: string } {
  if (s.every((x) => x === 'falcon' || x === 'empty' || x === 'pointer')) return { word: 'QUANTUM-READY', cls: 'pill-ready', icon: 's-ready' };
  if (s.includes('ed25519')) return s.includes('falcon') ? { word: 'PARTIAL', cls: 'pill-partial', icon: 's-partial' } : { word: 'EXPOSED', cls: 'pill-exposed', icon: 's-exposed' };
  if (s.includes('unknown')) return { word: 'UNKNOWN', cls: 'pill-unknown', icon: 's-unknown' };
  return { word: 'CHECK CONTRACT', cls: 'pill-contract', icon: 's-check_contract' };
}
const pill = (o: ReturnType<typeof overall>) => `<span class="pill ${o.cls}">${ico(o.icon)}${o.word}</span>`;

const rekeyHelp = (address: string) => `<div class="scan-next">
  <h4>How to make it Quantum-Ready</h4>
  <p>Rekey the account to a Falcon key. The address and its contents stay the same; only whoever holds the current key can do it.</p>
  <p><strong>In a wallet:</strong> Pera and Lute do it without code (see the <a href="#armoury">Armoury</a>). For large accounts, or ones that control a token or a collection, keep the Falcon key offline with <a href="https://airgap.lute.app/" rel="noopener">Lute Airgap</a>.</p>
  <p><strong>With code:</strong> run this with Node.js on the key holder's computer, never in a web page. Save it as <code>rekey.mjs</code>, run <code>npm i ${esc(REKEY_PACKAGES)}</code>, then <code>node rekey.mjs</code>. It saves nothing.</p>
<pre><code>${esc(rekeyScript(address))}</code></pre>
  <p class="small muted">Try it on TestNet first (change <code>mainnet-api</code> to <code>testnet-api</code>). Afterwards only the Falcon key can sign for the account.</p>
</div>`;

interface TrackedAsset {
  id: number;
  label: string;
  status: string;
  roles: Record<string, { status: string; detail: string | null }>;
}

// ---------------------------------------------------------------- lookups

async function inspectAddress(a: string, nfd?: { name: string; owner: string | null }): Promise<string> {
  const ownerDiffers = !!nfd?.owner && nfd.owner !== a;
  const [k, owner, found] = await Promise.all([checkKey(a), ownerDiffers ? checkKey(nfd!.owner!) : Promise.resolve(null), nfdNames(ownerDiffers ? [a, nfd!.owner!] : [a])]);
  names = { ...found, ...(nfd ? { [a]: nfd.name } : {}) };
  const o = overall(owner ? [k.status, owner.status] : [k.status]);
  return `<div class="scan-head">${pill(o)}<h3>${nfd ? `${esc(nfd.name)} <span class="muted small">points to</span> ` : 'Account '}${acctLink(a)}</h3></div>
    <ul class="role-list"><li><span class="role-name">controlled by</span> ${tag(k.status, k.detail)}<span class="why">${esc(k.detail)}</span></li>
    ${owner ? `<li><span class="role-name">name owner</span> ${tag(owner.status, owner.detail)} ${acctLink(owner.address)}<span class="why">whoever owns the name can point it elsewhere: ${esc(owner.detail)}</span></li>` : ''}
    ${k.algo !== null ? `<li><span class="role-name">balance</span> ${fmtCompact(k.algo)} ALGO</li>` : ''}</ul>
    ${k.status === 'falcon' ? '<p class="scan-ok">Quantum-Ready: this account is signed for by a post-quantum key.</p>' : k.status === 'ed25519' ? rekeyHelp(a) : ''}`;
}

async function inspectAsset(id: number, tracked: TrackedAsset[]): Promise<string | null> {
  const a = await get<{ params: { name?: string; 'unit-name'?: string; url?: string; manager?: string; reserve?: string; freeze?: string; clawback?: string; creator: string } }>(`${ALGOD}/v2/assets/${id}`);
  if (!a) return null;
  const p = a.params;
  const roles = ['manager', 'clawback', 'freeze', 'reserve'] as const;
  const cache = new Map<string, Promise<KeyCheck>>();
  const check = (addr: string) => cache.get(addr) ?? (cache.set(addr, checkKey(addr)), cache.get(addr)!);
  const rows: { role: string; status: Status; addr: string | null; detail: string }[] = [];
  for (const r of roles) {
    const addr = p[r] && p[r] !== ZERO ? p[r]! : null;
    if (!addr) rows.push({ role: r, status: 'empty', addr: null, detail: 'role not set' });
    else if (r === 'reserve' && p.url?.startsWith('template-ipfs://')) rows.push({ role: r, status: 'pointer', addr, detail: 'ARC-19: this address encodes where the metadata is, it is not a key' });
    else {
      const k = await check(addr);
      rows.push({ role: r, status: k.status, addr, detail: k.detail });
    }
  }
  names = await nfdNames([...rows.map((r) => r.addr ?? ''), p.creator]);
  const spqr = tracked.find((t) => t.id === id);
  const name = esc(p.name || p['unit-name'] || `ASA ${id}`);
  const o = overall(rows.map((r) => r.status));
  return `<div class="scan-head">${pill(o)}<h3>${name} <span class="muted small">ASA ${id}</span></h3></div>
    <ul class="role-list">${rows.map((r) => `<li><span class="role-name">${r.role}</span> ${tag(r.status, r.detail)} ${r.addr ? acctLink(r.addr) : ''}<span class="why">${esc(r.detail)}</span></li>`).join('')}</ul>
    ${spqr ? `<p class="scan-note">SPQR tracks this token: its daily check, which also reviews contracts, says <strong>${esc(spqr.status.replace('_', ' '))}</strong>. <a href="#treasury">See it in the Treasury</a> · <a href="https://app.pact.fi/analytics/tokens/${id}">on Pact</a></p>` : ''}
    ${rows.some((r) => r.status === 'contract' || r.status === 'unknown') ? '<p class="small muted">A contract is as safe as whoever can change it. This quick look cannot tell; SPQR checks that for the tokens it tracks.</p>' : ''}
    ${o.word !== 'QUANTUM-READY' ? `<div class="scan-next"><h4>How to make it Quantum-Ready</h4><p>Rekey every role account to a post-quantum key (Falcon today), or clear the roles you do not need. <a href="#ready">Step by step</a>.</p></div>` : '<p class="scan-ok">Ready: no ordinary key can change this asset.</p>'}`;
}

async function inspectApp(id: number, tracked: TrackedAsset[]): Promise<string | null> {
  const app = await get<{ params: { creator: string; 'global-state'?: { value: { type: number; bytes?: string } }[] } }>(`${ALGOD}/v2/applications/${id}`);
  if (!app) return null;
  const creator = await checkKey(app.params.creator);
  const named = [...new Set((app.params['global-state'] ?? []).filter((g) => g.value.type === 1 && g.value.bytes).map((g) => b64(g.value.bytes!)).filter((b) => b.length === 32).map(encodeAddress))]
    .filter((a) => a !== ZERO && a !== app.params.creator)
    .slice(0, 6);
  const keys = await Promise.all(named.map(checkKey));
  const own = appAddress(id);
  names = await nfdNames([app.params.creator, ...named]);
  const known = keys.filter((k) => k.status !== 'unknown' || !/never appeared/.test(k.detail));
  // SPQR's own daily verdict, when this app holds a role of a tracked token.
  const verdict = tracked.flatMap((t) => Object.values(t.roles)).find((r) => r.detail?.includes(`application ${id}:`));
  const vStatus = verdict ? (verdict.status as Status | 'locked' | 'open') : null;
  const vText = verdict?.detail?.replace(/^.*?application \d+: /, '') ?? '';
  return `<div class="scan-head"><span class="pill pill-contract">${ico('s-check_contract')}APPLICATION</span><h3>App ${id}</h3></div>
    <ul class="role-list">
      <li><span class="role-name">its account</span> ${acctLink(own)}<span class="why">the address that holds the app's assets and signs its inner transactions</span></li>
      <li><span class="role-name">creator</span> ${tag(creator.status, creator.detail)} ${acctLink(app.params.creator)}<span class="why">${esc(creator.detail)}</span></li>
      ${known.map((k) => `<li><span class="role-name">named key</span> ${tag(k.status, k.detail)} ${acctLink(k.address)}<span class="why">kept in the app's state (often an admin): ${esc(k.detail)}</span></li>`).join('')}
    </ul>
    ${verdict ? `<p class="scan-note">SPQR checks this contract every day, because it holds a token's role: <strong>${esc(vStatus === 'locked' ? 'Locked' : vStatus === 'open' ? 'Anyone can change it' : LABEL[vStatus as Status] ?? String(vStatus))}</strong>. ${esc(vText)}</p>` : '<p class="small muted">Who can replace or delete an app\'s program decides how safe it is. SPQR simulates that every day for the contracts that hold token roles; this quick look shows the keys the app itself names.</p>'}`;
}

// ---------------------------------------------------------------- wiring

/** A seed phrase (12 to 25 words) or a long key-like string: never sent anywhere. */
function looksSecret(q: string): boolean {
  const words = q.trim().split(/\s+/);
  if (words.length >= 12 && words.every((w) => /^[a-z]{3,8}$/i.test(w))) return true;
  const compact = q.replace(/\s+/g, '');
  return compact.length >= 64 && !/^[A-Z2-7]{58}$/.test(compact) && /^[A-Za-z0-9+/=_-]+$/.test(compact);
}

export function initScanner(getTracked: () => TrackedAsset[]): void {
  const form = document.getElementById('scan-form') as HTMLFormElement | null;
  const input = document.getElementById('scan') as HTMLInputElement | null;
  const out = document.getElementById('scan-result');
  if (!form || !input || !out) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = input.value.trim();
    out.hidden = false;
    if (!q) return void (out.innerHTML = '<p class="muted">Paste a public address, an NFD name (name.algo), an ASA ID or an app ID.</p>');
    if (looksSecret(q)) {
      input.value = '';
      out.innerHTML = `<div class="scan-warn"><h3>That looks like a secret. Nothing was sent.</h3>
        <p>A seed phrase or private key gives full control of an account. SPQR never needs one. If it was real, move the funds to a new account now.</p></div>`;
      return;
    }
    out.innerHTML = '<p class="muted">Reading the chain…</p>';
    const button = form.querySelector('button')!;
    button.disabled = true;
    try {
      let html: string | null = null;
      const addr = q.toUpperCase();
      const name = q.toLowerCase().replace(/^@/, '');
      if (decodeAddress(addr)) html = await inspectAddress(addr);
      else if (/^[a-z0-9-]{1,27}(\.[a-z0-9-]{1,27})*(\.algo)?$/.test(name) && /[a-z]/.test(name)) {
        const full = name.endsWith('.algo') ? name : `${name}.algo`;
        const n = await resolveNfd(full);
        html = n ? await inspectAddress(n.address, n) : `<p>No NFD named ${esc(full)}.</p>`;
      }
      else if (/^\d{1,20}$/.test(q)) {
        const id = Number(q);
        html = (await inspectAsset(id, getTracked())) ?? (await inspectApp(id, getTracked()));
        if (!html) html = `<p>No asset or application ${esc(q)} exists on mainnet.</p>`;
      } else html = '<p>That is not an Algorand address (58 characters, with a valid checksum), an NFD name, an ASA ID or an app ID.</p>';
      out.innerHTML = html;
    } catch (err) {
      out.innerHTML = `<p>The lookup failed (${esc((err as Error).message)}). The public API may be busy; try again in a moment.</p>`;
    } finally {
      button.disabled = false;
    }
  });
}
