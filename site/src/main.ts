import './style.css';
import { dataTable, legend, lineChart, multiLineChart, smallMultiples, sparkline, stackedArea, stackedBars, type MultiSeries, type Series } from './charts';
import { algos, esc, fmtAgo, fmtCompact, fmtDay, fmtEta, fmtInt, fmtPct } from './format';
import { initScanner } from './scanner';
import { initMini, isMini, type MiniState } from './mini';
import { flash, initReveal, pulse, pulseOnPress, rubberBand, whenVisible } from './ui';
import { pageNumbers, pointsOf, readState, smooth, writeState, type ShareState } from './logic';
import { downloadChart } from './export-png';

interface Envelope {
  generated_at: string;
  data_round: number;
  partial: boolean;
}

interface BackfillInfo {
  percent: number;
  complete: boolean;
  eta_hours: number | null;
  from_round: number;
  oldest_missing_round: number | null;
}

interface Concentration {
  senders: number;
  top10_share_pct: number | null;
  top_sender_share_pct: number | null;
}

/** The post-quantum share of every transaction on Algorand over some whole days. */
interface NetworkShare {
  days: number;
  txns: number;
  share_pct: number;
  native_pct: number;
  rekeyed_pct: number;
  logicsig_pct: number;
}

type PqType = 'falcon' | 'ml-dsa' | 'multisig';
interface TypeSplit {
  accounts: number;
  microalgos: number;
  txns: number;
  last_7_days_txns: number;
}
const PQ_TYPES: [PqType, string][] = [['falcon', 'Falcon'], ['ml-dsa', 'ML-DSA'], ['multisig', 'Multisig']];
/** Falcon and ML-DSA always show; a post-quantum multisig (version 2, mixed members) only once there is one. */
const ALWAYS_SHOWN: ReadonlySet<PqType> = new Set(['falcon', 'ml-dsa']);

interface Summary extends Envelope {
  accounts: { falcon_total: number; native: number; rekeyed: number; rekeyed_pending: number; logicsig: number; reverted: number; new_this_week: number };
  algo: {
    protected_microalgos: number;
    total_supply_microalgos: number;
    share_of_supply_pct: number | null;
    week_delta_microalgos: number | null;
    balances_known: number;
    balances_total: number;
    concentration?: { accounts_with_balance: number; top_account_share_pct: number | null; top10_share_pct: number | null };
  };
  pq_txns: {
    total: number;
    native: number;
    rekeyed: number;
    logicsig: number;
    since_day: string | null;
    last_7_days: number;
    previous_7_days: number;
    last_7_days_concentration: Concentration;
    network_30_days?: NetworkShare | null;
    network_30_days_concentration?: Concentration;
    network_7_days?: NetworkShare | null;
  };
  /** Split by type of post-quantum key (Falcon, ML-DSA from AVM 14); absent in data from before the split. */
  by_type?: Partial<Record<PqType, TypeSplit>>;
  usage?: {
    window_days: number;
    accounts: number;
    active: number;
    earlier: Record<'all' | 'moved' | 'created', { accounts: number; still_signing: number }>;
  };
  backfill: BackfillInfo | null;
  logicsig_backfill: BackfillInfo | null;
  activation: { round: number; day: string };
  assets: { tracked: number; ready: number; exposed: number; check_contract?: number; value_usd?: { tracked: number; ready: number; exposed: number } };
  collections?: { tracked: number; ready: number; exposed: number; check_contract?: number };
}

interface Timeseries extends Envelope {
  days: { day: string; native: number; rekeyed: number; logicsig: number; new_native: number; new_rekeyed: number; new_logicsig: number }[];
  new_accounts_weekly?: { week_start: string; native: number; rekeyed: number; logicsig: number }[];
  index_history?: { day: string; share_pct: number; protected_microalgos: number }[];
  first_rekeyed_day: string | null;
  v5_day: string;
}

interface Weekly extends Envelope {
  weeks: ({ week_start: string; native: number; rekeyed: number; logicsig: number; total: number; complete: boolean; first_time_senders?: number; network?: NetworkShare | null } & Concentration)[];
}

type RoleStatus = 'falcon' | 'locked' | 'pointer' | 'empty' | 'contract' | 'ed25519' | 'open' | 'unknown';
type AssetStatus = 'ready' | 'partial' | 'exposed' | 'check_contract' | 'unknown';
const ROLES = ['manager', 'clawback', 'freeze', 'reserve'] as const;
interface AssetRow {
  id: number;
  label: string;
  name: string | null;
  unit: string | null;
  category: string;
  source?: string;
  market?: { cap: number | null; market_cap: number | null; tvl: number | null; volume24h: number | null; price_usd: number | null; image: string | null; pera: string | null; flagged: boolean } | null;
  holders: number | null;
  holders_capped: boolean;
  status: AssetStatus;
  status_since?: string | null;
  status_since_is_first_check?: boolean | null;
  history?: { day: string; status: AssetStatus; initial: boolean }[];
  roles: Record<(typeof ROLES)[number], { status: RoleStatus; address: string | null; detail: string | null }>;
}
interface Assets extends Envelope {
  assets: AssetRow[];
  recent_changes?: { asset_id: number; label: string; day: string; from: AssetStatus | null; to: AssetStatus }[];
  updated_at: string | null;
}

type Judged = { status: RoleStatus; address: string | null; detail: string | null };
interface CollectionRow {
  statto_id: number;
  name: string;
  creator: string | null;
  standard: string | null;
  size: number | null;
  volume_algo: number | null;
  url: string;
  status: AssetStatus;
  status_since: string | null;
  status_since_is_first_check: boolean | null;
  wallets_falcon: number;
  wallet_count: number;
  wallet_keys: Partial<Record<RoleStatus, number>>;
  wallet_names: string[];
  roles: Record<(typeof ROLES)[number], RoleStatus | 'mixed' | null>;
}
/** A collection's evidence (collection_details/<statto_id % 16>.json), fetched when its row is opened. */
interface CollectionDetail {
  wallets: Judged[];
  samples: { asset_id: number; name: string | null; unit: string | null; arc19: boolean; roles: Record<(typeof ROLES)[number], Judged> }[];
}
interface Collections extends Envelope {
  collections: CollectionRow[];
  updated_at: string | null;
  read: string | null;
}

interface HolderRow {
  rank: number;
  address: string;
  algo: number;
  share_pct: number;
  online: boolean;
  status: AssetStatus;
  key: RoleStatus;
  detail: string;
  activity?: Activity | null;
}
type Activity = 'active' | 'silent_1y' | 'silent_2y' | 'never';
type HolderGroups = Record<'falcon' | 'ordinary' | 'contract' | 'unknown', { accounts: number; microalgos: number }>;
interface Holders extends Envelope {
  updated_at: string | null;
  top: { n: number; microalgos: number; share_pct: number; falcon_accounts: number }[];
  consensus: { accounts: number; microalgos: number; share_of_supply_pct: number; falcon_share_pct: number; groups: HolderGroups } | null;
  large_groups: HolderGroups;
  accounts: HolderRow[];
  dormant?: { share_pct: number; accounts: number; microalgos: number; checked: number; of: number; groups: Record<'silent_1y' | 'silent_2y' | 'never', { accounts: number; microalgos: number }> } | null;
}

type BadgeKind = 'token' | 'collection';

interface Wallets {
  updated: string;
  note: string;
  tools: { name: string; create_falcon: string; rekey_to_falcon: string; multisig: string; source?: string; notes?: string }[];
}
interface Roadmap {
  items: { label: string; date: string; status: 'done' | 'planned' | 'research'; text: string }[];
}
interface Names extends Envelope {
  names: Record<string, string>;
}
type Unit = 'count' | 'algo' | 'pct' | 'usd';
/** One figure day by day (history.json): its first day, then one value a day, null where there is none. */
interface HistorySeries {
  label: string;
  unit: Unit;
  def: string;
  from: string | null;
  values: (number | null)[];
}
interface History extends Envelope {
  series: Record<string, HistorySeries>;
}

/** The exporter runs hourly: older than this, something is wrong on the server. */
const STALE_AFTER_HOURS = 3;

const $ = (id: string) => document.getElementById(id)!;

async function load<T>(name: string): Promise<T | null> {
  try {
    const res = await fetch(`./data/${name}`, { cache: 'no-cache' });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

const SERIES_ACCOUNTS: Series[] = [
  { key: 'native', label: 'Native', color: 'var(--s-native)' },
  { key: 'rekeyed', label: 'Rekeyed', color: 'var(--s-rekeyed)' },
  { key: 'logicsig', label: 'Falcon LogicSig', color: 'var(--s-delegated)' },
];
const SERIES_TXNS: Series[] = [
  { key: 'native', label: 'Native', color: 'var(--s-native)' },
  { key: 'rekeyed', label: 'Rekeyed', color: 'var(--s-rekeyed)' },
  { key: 'logicsig', label: 'LogicSig', color: 'var(--s-delegated)' },
];
const SERIES_USE: Series[] = [
  { key: 'returning', label: 'Returning', color: 'var(--s-returning)' },
  { key: 'first', label: 'First time', color: 'var(--s-first)' },
];

// ---------------------------------------------------------------- theme

type ThemeChoice = 'auto' | 'light' | 'dark';

/** Mini mode keeps its own colour choice, dark by default; the full page follows the system unless told. */
const themeKey = () => (isMini() ? 'aqr-mini-theme' : 'aqr-theme');
let reapplyTheme = () => {};

function initTheme(): void {
  const btn = $('theme-toggle') as HTMLButtonElement;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const read = (): ThemeChoice => {
    try {
      const t = localStorage.getItem(themeKey());
      return t === 'light' || t === 'dark' ? t : t === 'auto' || !isMini() ? 'auto' : 'dark';
    } catch {
      return isMini() ? 'dark' : 'auto';
    }
  };
  const apply = (choice: ThemeChoice) => {
    const dark = choice === 'dark' || (choice === 'auto' && media.matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    btn.querySelectorAll<SVGElement>('[data-t]').forEach((i) => i.classList.toggle('on', i.dataset.t === choice));
    btn.title = `Theme: ${choice}`;
    btn.setAttribute('aria-label', `Colour theme: ${choice}. Change`);
  };
  btn.innerHTML = (['auto', 'light', 'dark'] as const).map((c) => `<svg class="ico" data-t="${c}" aria-hidden="true" focusable="false"><use href="#t-${c}"/></svg>`).join('');
  let choice = read();
  apply(choice);
  btn.addEventListener('click', () => {
    choice = choice === 'auto' ? 'light' : choice === 'light' ? 'dark' : 'auto';
    try {
      // In mini mode "auto" is a choice too: without one it is dark.
      if (choice === 'auto' && !isMini()) localStorage.removeItem(themeKey());
      else localStorage.setItem(themeKey(), choice);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    apply(choice);
  });
  media.addEventListener('change', () => choice === 'auto' && apply(choice));
  reapplyTheme = () => apply((choice = read()));
}

// ---------------------------------------------------------------- mini mode

let miniState: MiniState = {};

/** The mini switch in the header: remembered, and written in the address (?mini) so a copied link opens it. */
function initMiniSwitch(): void {
  const btn = $('mini-toggle') as HTMLButtonElement;
  const censor = $('censor');
  const home = { parent: censor.parentElement!, next: censor.nextSibling };
  const place = () => {
    // The Censor comes along, without its explanations (style.css).
    if (isMini()) $('mini-censor').appendChild(censor);
    else home.parent.insertBefore(censor, home.next);
    btn.setAttribute('aria-pressed', String(isMini()));
    btn.title = isMini() ? 'Back to the full page' : 'Mini mode: every figure on one screen';
  };
  const q = new URLSearchParams(location.search);
  miniState = { pick: q.get('m') ?? undefined, days: q.has('md') ? Number(q.get('md')) : undefined };
  place();
  if (isMini()) setUrl({});
  btn.addEventListener('click', () => {
    const on = !isMini();
    document.documentElement.classList.toggle('mini', on);
    try {
      if (on) localStorage.setItem('aqr-mini', '1');
      else localStorage.removeItem('aqr-mini');
    } catch {
      /* private mode: this page only */
    }
    place();
    reapplyTheme();
    setUrl({}, on ? '' : location.hash);
    window.scrollTo({ top: 0 });
    document.dispatchEvent(new Event('spqr:mini'));
  });
}

// ---------------------------------------------------------------- header & tiles

function delta(el: HTMLElement, text: string, tone: 'up' | 'bad' | 'none' = 'up'): void {
  el.textContent = text;
  el.className = `tile-delta ${tone === 'none' ? '' : tone}`;
}

function renderStale(env: Envelope | null): void {
  const el = $('stale');
  if (!env) {
    el.hidden = false;
    el.textContent = 'The data files could not be loaded. The figures below may be missing; try again later.';
    return;
  }
  const hours = (Date.now() - Date.parse(env.generated_at)) / 3_600_000;
  if (hours < STALE_AFTER_HOURS) return;
  el.hidden = false;
  el.textContent = `These figures are ${hours < 48 ? `${Math.round(hours)} hours` : `${Math.round(hours / 24)} days`} old: the indexer has not published since ${new Date(env.generated_at).toUTCString()}. They will refresh once it is back.`;
}

function renderHeader(s: Summary): void {
  $('data-round').textContent = `Round ${fmtInt(s.data_round)} · updated ${fmtAgo(s.generated_at)}`;
  $('data-round').title = new Date(s.generated_at).toUTCString();
  const badge = $('partial-badge');
  if (s.partial && s.backfill) {
    badge.hidden = false;
    badge.textContent = `HISTORY BACKFILL: ${s.backfill.percent.toFixed(1)}% COMPLETE`;
    // No time estimate here: the server's own figure leaves out the other machines that help, and the history's
    // density varies a hundredfold between rounds, so it was misleading (it said 60 days when two were left).
    badge.title = `Figures before round ${s.backfill.oldest_missing_round ? fmtInt(s.backfill.oldest_missing_round) : '?'} are partial; the rest of the history is still being read.`;
  }
}

/** The split of a figure by type of post-quantum key: "Falcon 6,236  ML-DSA 0". */
function typeSplit(id: string, s: Summary, fmt: (x: TypeSplit) => string): void {
  const el = $(id);
  const t = s.by_type;
  if (!t) return;
  const shown = PQ_TYPES.filter(([k]) => t[k] && (ALWAYS_SHOWN.has(k) || t[k]!.accounts > 0 || t[k]!.txns > 0));
  el.innerHTML = shown.map(([k, name]) => `<span><b>${name}</b> ${esc(fmt(t[k]!))}</span>`).join('');
  el.setAttribute('aria-label', shown.map(([k, name]) => `${name}: ${fmt(t[k]!)}`).join(', '));
}

/** Everything that is not Quantum-Ready, so the counts add up to the total: "374 exposed, 3 contract to check, 9 unknown". */
function otherStatuses(t: { tracked: number; ready: number; exposed: number; check_contract?: number }): string {
  const check = t.check_contract ?? 0;
  const unknown = Math.max(0, t.tracked - t.ready - t.exposed - check);
  return [`${fmtInt(t.exposed)} exposed`, check && `${fmtInt(check)} contract to check`, unknown && `${fmtInt(unknown)} unknown`].filter(Boolean).join(', ');
}

/** Sets a figure that was waiting with a placeholder. */
function val(id: string, text: string): void {
  const el = $(id);
  el.textContent = text;
  el.classList.remove('skel');
}

function renderTiles(s: Summary): void {
  const p = s.partial ? ' (history still being read)' : '';
  const a = s.accounts;
  val('t-accounts', fmtInt(a.falcon_total));
  $('t-accounts-sub').textContent = `${fmtInt(a.native)} native · ${fmtInt(a.rekeyed + a.rekeyed_pending)} rekeyed` + (a.logicsig ? ` · ${fmtInt(a.logicsig)} LogicSig` : '');
  typeSplit('t-accounts-split', s, (x) => fmtInt(x.accounts));
  delta($('t-accounts-delta'), `▲ ${fmtInt(a.new_this_week)} in the last 7 days${p}`, a.new_this_week > 0 ? 'up' : 'none');

  val('t-algo', fmtCompact(algos(s.algo.protected_microalgos)));
  $('t-algo-sub').textContent = `${fmtPct(s.algo.share_of_supply_pct)} of all ALGO`;
  typeSplit('t-algo-split', s, (x) => fmtCompact(algos(x.microalgos)));
  if (s.algo.week_delta_microalgos === null) delta($('t-algo-delta'), 'weekly change from 22 Dec', 'none');
  else {
    const d = algos(s.algo.week_delta_microalgos);
    delta($('t-algo-delta'), `${d >= 0 ? '▲' : '▼'} ${fmtCompact(Math.abs(d))} in the last 7 days`, d >= 0 ? 'up' : 'bad');
  }
  const ac = s.algo.concentration;
  $('t-algo-note').textContent = ac && ac.accounts_with_balance > 10 ? `The 10 largest accounts hold ${fmtPct(ac.top10_share_pct)} of it.` : '';

  const t = s.pq_txns;
  val('t-txns', fmtCompact(t.total));
  $('t-txns-sub').textContent = `since ${fmtDay(t.since_day ?? s.activation.day)}${p}`;
  typeSplit('t-txns-split', s, (x) => fmtCompact(x.txns));
  delta($('t-txns-delta'), `▲ ${fmtCompact(t.last_7_days)} in the last 7 days`, t.last_7_days > 0 ? 'up' : 'none');
  const c = t.last_7_days_concentration;
  $('t-txns-note').textContent = c.senders > 10 ? `From ${fmtInt(c.senders)} accounts; the 10 busiest sent ${fmtPct(c.top10_share_pct)}.` : '';

  const net = t.network_30_days;
  if (net) {
    // The 30 and 7 days side by side, with the same weight: activity comes in bursts, so either alone misleads.
    const el = $('t-net');
    const w7 = t.network_7_days;
    el.innerHTML = `<span class="pair"><span>${esc(fmtPct(net.share_pct))}<small>last 30 days</small></span><span>${esc(w7 ? fmtPct(w7.share_pct) : '–')}<small>last 7 days</small></span></span>`;
    el.classList.remove('skel');
    $('t-net-sub').textContent = 'of all transactions on Algorand';
    // A few bulk senders make most of it: the share without the 10 busiest, and how much they sent.
    const nc = t.network_30_days_concentration;
    if (nc && nc.senders > 10 && nc.top10_share_pct !== null) {
      delta($('t-net-delta'), `${fmtPct(net.share_pct * (1 - nc.top10_share_pct / 100))} without the 10 busiest accounts`, 'none');
      $('t-net-note').textContent = `The 10 busiest accounts sent ${fmtPct(nc.top10_share_pct)} of the post-quantum ones.`;
    } else $('t-net-note').textContent = '';
  } else {
    val('t-net', '–');
    delta($('t-net-delta'), 'first reading pending', 'none');
  }

  if (s.assets.tracked > 0) {
    val('t-assets', `${fmtInt(s.assets.ready)} / ${fmtInt(s.assets.tracked)}`);
    delta($('t-assets-delta'), otherStatuses(s.assets), s.assets.exposed > 0 ? 'bad' : 'none');
    const v = s.assets.value_usd;
    $('t-assets-note').textContent = v && v.tracked > 0 ? `$${fmtCompact(v.ready)} of $${fmtCompact(v.tracked)} in market cap is in quantum-ready tokens.` : '';
  } else {
    val('t-assets', '–');
    delta($('t-assets-delta'), 'first check pending', 'none');
  }
  const nc = s.collections;
  if (nc && nc.tracked > 0) {
    val('t-nfts', `${fmtInt(nc.ready)} / ${fmtInt(nc.tracked)}`);
    delta($('t-nfts-delta'), otherStatuses(nc), nc.exposed > 0 ? 'bad' : 'none');
  } else {
    val('t-nfts', '–');
    delta($('t-nfts-delta'), 'first check pending', 'none');
  }

  val('index-value', fmtPct(s.algo.share_of_supply_pct));
  ($('index-fill') as HTMLElement).style.width = `${Math.min(100, s.algo.share_of_supply_pct ?? 0)}%`;
  $('index-bar').setAttribute('aria-label', `${fmtPct(s.algo.share_of_supply_pct)} of all ALGO is on a post-quantum key`);
}

// ---------------------------------------------------------------- links and images

/** The address bar follows what is on screen, so a copied link opens the same view. */
function setUrl(st: ShareState, hash = location.hash): void {
  if (isMini()) {
    const q = ['mini', miniState.pick && `m=${encodeURIComponent(miniState.pick)}`, miniState.days !== undefined && `md=${miniState.days}`].filter(Boolean).join('&');
    history.replaceState(null, '', `${location.pathname}?${q}`);
    return;
  }
  history.replaceState(null, '', `${location.pathname}${writeState(st)}${hash}`);
}

async function copyLink(btn: HTMLElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(location.href);
    flash(btn, 'Copied');
  } catch {
    flash(btn, 'Copy it from the address bar');
  }
}

async function saveImage(btn: HTMLElement, chart: HTMLElement, opts: Parameters<typeof downloadChart>[1]): Promise<void> {
  const svg = chart.querySelector('svg');
  if (!svg) return;
  try {
    await downloadChart(svg, opts);
    flash(btn, 'Saved');
  } catch {
    flash(btn, 'Could not save');
  }
}

const slug = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// ---------------------------------------------------------------- every figure over time

const FMT: Record<Unit, (v: number) => string> = {
  count: (v) => (Math.abs(v) >= 10_000 ? fmtCompact(v) : fmtInt(Math.round(v))),
  algo: (v) => `${fmtCompact(v)} ALGO`,
  pct: fmtPct,
  usd: (v) => `$${fmtCompact(v)}`,
};


/**
 * A sparkline on every figure that has a history, and the whole figure as a button that opens it over time. The
 * dialog draws one line chart, with three periods to choose from.
 */
function initTrends(h: History): void {
  document.querySelectorAll<HTMLElement>('[data-metric]').forEach((el) => {
    const key = el.dataset.metric!;
    const s = h.series[key];
    if (!s) return;
    const recent = pointsOf(s).slice(-60).map((p) => p.value);
    el.insertAdjacentHTML('beforeend', `${sparkline(recent)}<button type="button" class="open" data-trend="${esc(key)}"><span class="visually-hidden">${esc(s.label)} over time</span></button>`);
    el.classList.add('has-trend');
  });
  const dialog = $('trend-dialog') as HTMLDialogElement;
  const range = $('trend-range');
  let key = '';
  let days = 0;
  const draw = () => {
    const s = h.series[key]!;
    const all = pointsOf(s);
    const pts = days ? all.slice(-days) : all;
    const chart = $('trend-chart');
    lineChart(chart, pts, { label: s.label, color: 'var(--s-native)', format: FMT[s.unit], width: chart.clientWidth < 480 ? 360 : 720, height: chart.clientWidth < 480 ? 240 : 260 });
    dataTable($('trend-table'), ['Day', s.label], [...pts].reverse().map((p) => [p.day, FMT[s.unit](p.value)]));
    setUrl({ trend: key, days: days || undefined });
  };
  const open = (k: string, d = 0) => {
    const s = h.series[k];
    if (!s) return;
    key = k;
    const pts = pointsOf(s);
    const last = pts[pts.length - 1];
    $('trend-h').textContent = s.label;
    $('trend-def').textContent = s.def;
    $('trend-now').textContent = last ? `${FMT[s.unit](last.value)} on ${fmtDay(last.day)}${pts.length > 1 ? `, recorded since ${fmtDay(pts[0]!.day)}` : ''}` : '';
    // The periods that would show the same as "All" are left out.
    range.querySelectorAll<HTMLButtonElement>('button').forEach((x) => (x.hidden = Number(x.dataset.days) > 0 && Number(x.dataset.days) >= pts.length));
    days = d && d < pts.length ? d : 0;
    range.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(Number((x as HTMLElement).dataset.days) === days)));
    range.hidden = pts.length <= 30;
    if (!dialog.open) dialog.showModal();
    draw();
  };
  range.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-days]');
    if (!b) return;
    days = Number(b.dataset.days);
    range.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    draw();
  });
  document.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-trend]');
    if (b) open(b.dataset.trend!);
  });
  dialog.addEventListener('close', () => setUrl({}));
  $('trend-link').addEventListener('click', (e) => void copyLink(e.currentTarget as HTMLElement));
  $('trend-png').addEventListener('click', (e) => {
    const s = h.series[key]!;
    void saveImage(e.currentTarget as HTMLElement, $('trend-chart'), { title: s.label, subtitle: s.def, file: `spqr-${slug(s.label)}.png` });
  });
  const st = readState(location.search, (k) => k in h.series);
  if (st.trend) open(st.trend, st.days);
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
}

// ---------------------------------------------------------------- the Forum: any figures on one chart

const HUB_GROUPS: [string, string[]][] = [
  ['Accounts', ['accounts', 'native', 'rekeyed', 'new', 'signers', 'active']],
  ['Activity', ['txns', 'network']],
  ['ALGO', ['algo', 'index', 'consensus', 'large', 'dormant']],
  ['Projects', ['tokens', 'collections', 'value']],
];
/** Daily flows, which a 7-day average makes readable. */
const DAILY = new Set(['new', 'signers', 'txns', 'network']);
const HUB_MAX = 6;

function initHub(h: History): void {
  const picks = $('hub-picks');
  const range = $('hub-range');
  const viewSeg = $('hub-view');
  const smoothBtn = $('hub-smooth');
  const toggle = $('hub-toggle');
  const st = readState(location.search, (k) => k in h.series);
  // Each chosen figure keeps its colour while it stays chosen (a colour follows the figure, not its place).
  const slot = new Map<string, number>((st.figures ?? ['accounts', 'active']).map((k, i) => [k, i + 1]));
  let days = st.days ?? 90;
  let smoothing = st.smooth ?? true;
  let view: 'together' | 'separate' | null = st.view ?? null; // null: together when the units match, else separate
  let touched = !!st.figures;
  picks.innerHTML = HUB_GROUPS.map(([g, keys]) => `<div class="hub-group"><h4>${esc(g)}</h4><div>${keys
    .filter((k) => h.series[k])
    .map((k) => `<button type="button" class="chip" data-key="${k}" aria-pressed="false"><i></i>${esc(h.series[k]!.label)}</button>`)
    .join('')}</div></div>`).join('');
  const press = (root: Element, pred: (b: HTMLButtonElement) => boolean) => root.querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.setAttribute('aria-pressed', String(pred(b))));
  const chosenSeries = (): MultiSeries[] =>
    [...slot].map(([k, c]) => {
      const s = h.series[k]!;
      let pts = pointsOf(s);
      const avg = smoothing && DAILY.has(k);
      if (avg) pts = smooth(pts);
      if (days) pts = pts.slice(-days);
      return { key: k, label: `${s.label}${avg ? ' (7-day avg)' : ''}`, color: `var(--c${c})`, points: pts, format: FMT[s.unit] };
    });
  const draw = () => {
    picks.querySelectorAll<HTMLButtonElement>('.chip').forEach((b) => {
      const on = slot.has(b.dataset.key!);
      b.setAttribute('aria-pressed', String(on));
      b.querySelector('i')!.style.background = on ? `var(--c${slot.get(b.dataset.key!)})` : '';
      b.disabled = !on && slot.size >= HUB_MAX;
      b.title = b.disabled ? `Up to ${HUB_MAX} at once` : h.series[b.dataset.key!]!.def;
    });
    $('hub-count').textContent = `${slot.size} chosen`;
    const chosen = chosenSeries();
    const units = new Set([...slot.keys()].map((k) => h.series[k]!.unit));
    const shared = units.size <= 1;
    const layout = view ?? (shared ? 'together' : 'separate');
    press(viewSeg, (b) => b.dataset.view === layout);
    press(range, (b) => Number(b.dataset.days) === days);
    smoothBtn.setAttribute('aria-pressed', String(smoothing));
    const chart = $('hub-chart');
    const narrow = chart.clientWidth < 480;
    legend($('hub-legend'), chosen.map((c) => ({ key: c.key, label: c.label, color: c.color })));
    if (layout === 'separate') smallMultiples(chart, chosen, { width: narrow ? 360 : 900, panel: narrow ? 70 : 92 });
    else multiLineChart(chart, chosen, { shared, axisFormat: FMT[[...units][0] ?? 'count'], width: narrow ? 360 : 900, height: narrow ? 280 : 340 });
    $('hub-note').textContent =
      layout === 'together' && chosen.length > 1 && !shared
        ? 'Different units: each line is drawn as a share of its own highest value in the period. Hover for the real values, or choose Separate.'
        : chosen.length === 1 ? h.series[chosen[0]!.key]!.def : '';
    const allDays = [...new Set(chosen.flatMap((c) => c.points.map((p) => p.day)))].sort().reverse();
    const at = chosen.map((c) => new Map(c.points.map((p) => [p.day, p.value])));
    dataTable($('hub-table'), ['Day', ...chosen.map((c) => c.label)], allDays.map((d) => [d, ...chosen.map((c, i) => (at[i]!.has(d) ? c.format(at[i]!.get(d)!) : '–'))]));
    // Only once someone has used the Forum does the address carry its choices.
    if (touched) setUrl({ figures: [...slot.keys()], days, view: view ?? undefined, smooth: smoothing }, '#forum');
  };
  const changed = () => {
    touched = true;
    draw();
  };
  picks.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('.chip');
    if (!b || b.disabled) return;
    const k = b.dataset.key!;
    if (slot.has(k)) slot.delete(k);
    else slot.set(k, [1, 2, 3, 4, 5, 6].find((c) => ![...slot.values()].includes(c))!);
    pulse(b);
    changed();
  });
  range.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-days]');
    if (!b) return;
    days = Number(b.dataset.days);
    changed();
  });
  viewSeg.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-view]');
    if (!b) return;
    view = b.dataset.view as 'together' | 'separate';
    changed();
  });
  smoothBtn.addEventListener('click', () => {
    smoothing = !smoothing;
    changed();
  });
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    picks.classList.toggle('open', open);
  });
  $('hub-link').addEventListener('click', (e) => {
    touched = true;
    draw();
    void copyLink(e.currentTarget as HTMLElement);
  });
  $('hub-png').addEventListener('click', (e) => {
    const chosen = chosenSeries();
    const units = new Set(chosen.map((c) => h.series[c.key]!.unit));
    const layout = view ?? (units.size <= 1 ? 'together' : 'separate');
    void saveImage(e.currentTarget as HTMLElement, $('hub-chart'), {
      title: chosen.map((c) => c.label).join(' · ') || 'SPQR',
      subtitle: layout === 'together' && units.size > 1 ? 'Each line as a share of its own highest value in the period' : `Last ${days ? `${days} days` : 'months'}, day by day`,
      legend: layout === 'together' ? chosen.map((c) => ({ label: c.label, color: c.color })) : undefined,
      file: `spqr-${chosen.map((c) => c.key).join('-') || 'forum'}.png`,
    });
  });
  if (st.figures) $('forum').scrollIntoView();
  whenVisible($('hub-chart'), draw);
}

/** The Method's definitions come from the same source as the figures, so the words cannot drift apart. */
function renderGlossary(h: History): void {
  $('glossary-figures').innerHTML = Object.values(h.series).map((s) => `<div><dt>${esc(s.label)}</dt><dd>${esc(s.def)}</dd></div>`).join('');
}

// ---------------------------------------------------------------- charts

function renderAccountsChart(t: Timeseries, s: Summary | null): void {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Accounts chart view"] button')];
  const weekly = t.new_accounts_weekly ?? [];
  const show = (view: 'total' | 'weekly') => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.view === view));
    const hasLsig = view === 'total' ? t.days.some((d) => d.logicsig > 0) : weekly.some((w) => w.logicsig > 0);
    const series = SERIES_ACCOUNTS.filter((x) => x.key !== 'logicsig' || hasLsig);
    legend($('accounts-legend'), series);
    if (view === 'total') {
      $('accounts-title').textContent = 'Post-quantum accounts';
      const markers = [{ day: t.v5_day, label: 'v5.0.0 · native Falcon-1024' }];
      if (t.first_rekeyed_day && t.first_rekeyed_day !== t.v5_day) markers.push({ day: t.first_rekeyed_day, label: 'First rekey to Falcon' });
      stackedArea(
        $('accounts-chart'),
        t.days.map((d) => ({ day: d.day, native: d.native, rekeyed: d.rekeyed, logicsig: d.logicsig })),
        series,
        markers,
      );
    } else {
      $('accounts-title').textContent = 'New post-quantum accounts per week';
      stackedBars(
        $('accounts-chart'),
        weekly.map((w) => ({ label: `Week of ${fmtDay(w.week_start)}`, native: w.native, rekeyed: w.rekeyed, logicsig: w.logicsig })),
        series,
        [weekly[0] ? fmtDay(weekly[0].week_start) : '', 'this wk'],
        { width: 720, ariaLabel: 'New post-quantum accounts per week' },
      );
    }
  };
  for (const b of buttons) b.addEventListener('click', () => show(b.dataset.view === 'weekly' ? 'weekly' : 'total'));
  show('total');

  const parts: string[] = [];
  if (t.partial) parts.push(`Partial: history is still being filled in${s?.backfill ? ` (${s.backfill.percent.toFixed(1)}%)` : ''}.`);
  if (s?.logicsig_backfill && !s.logicsig_backfill.complete) {
    parts.push(`LogicSig era (since 25 Sep 2025): ${s.logicsig_backfill.percent.toFixed(1)}% scanned, ${fmtEta(s.logicsig_backfill.eta_hours)} to go.`);
  }
  parts.push('By the day of each account\'s first post-quantum signature. Accounts that went back to an ordinary key are left out.');
  $('accounts-caveat').textContent = parts.join(' ');
  const rows = t.days
    .filter((d, i) => i === t.days.length - 1 || d.new_native + d.new_rekeyed + d.new_logicsig > 0)
    .map((d) => [d.day, d.native, d.rekeyed, d.logicsig, d.native + d.rekeyed + d.logicsig]);
  dataTable($('accounts-table'), ['Day', 'Native', 'Rekeyed', 'LogicSig', 'Total'], rows);
}

function renderWeekly(w: Weekly): void {
  const wide = () => ($('weekly-chart').clientWidth < 480 ? 340 : 720);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Transactions chart view"] button')];
  const series = SERIES_TXNS.filter((x) => x.key !== 'logicsig' || w.weeks.some((wk) => wk.logicsig > 0));
  legend($('weekly-legend'), series);
  const label = (wk: Weekly['weeks'][number]) => `Week of ${fmtDay(wk.week_start)}${wk.complete ? '' : ' (so far)'}`;
  const shares = w.weeks.filter((wk) => wk.network);
  const show = (view: 'count' | 'share') => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.view === view));
    if (view === 'count') {
      $('weekly-title').textContent = 'Post-quantum transactions per week';
      const data = w.weeks.map((wk) => ({
        label: label(wk),
        native: wk.native,
        rekeyed: wk.rekeyed,
        logicsig: wk.logicsig,
        extra: wk.senders > 0 ? [`Senders: ${fmtInt(wk.senders)}`, `Top 10 sent: ${fmtPct(wk.top10_share_pct)}`] : [],
      }));
      stackedBars($('weekly-chart'), data, series, [`${w.weeks.length} wk ago`, 'this wk'], { width: wide(), ariaLabel: `Post-quantum transactions per week, last ${w.weeks.length} weeks` });
      $('weekly-caveat').textContent = `Weeks start on Monday (UTC). The last bar is this week so far.${w.partial ? ' Older weeks are partial until the history is read.' : ''}`;
    } else {
      $('weekly-title').textContent = 'Share of the network per week';
      const data = shares.map((wk) => ({
        label: label(wk),
        native: wk.network!.native_pct,
        rekeyed: wk.network!.rekeyed_pct,
        logicsig: wk.network!.logicsig_pct,
        extra: [`Of ${fmtCompact(wk.network!.txns)} transactions on Algorand`],
      }));
      const last = shares[shares.length - 1]!;
      stackedBars($('weekly-chart'), data, series, [fmtDay(shares[0]!.week_start), last.complete ? 'last wk' : 'this wk'], {
        width: wide(),
        ariaLabel: `Share of all Algorand transactions signed with a post-quantum key, per week, last ${shares.length} weeks`,
        format: fmtPct,
      });
      $('weekly-caveat').textContent = 'Share of every transaction on Algorand, inner transactions included.';
    }
  };
  // Nothing to compare with until the server has read the daily totals.
  if (shares.length) for (const b of buttons) b.addEventListener('click', () => show(b.dataset.view === 'share' ? 'share' : 'count'));
  else buttons[0]?.parentElement?.setAttribute('hidden', '');
  show('count');
  dataTable(
    $('weekly-table'),
    ['Week of', 'Native', 'Rekeyed', 'LogicSig', 'Total', 'Share of network', 'Senders', 'Top 10 share'],
    w.weeks.map((wk) => [wk.week_start, wk.native, wk.rekeyed, wk.logicsig, wk.total, fmtPct(wk.network?.share_pct ?? null), wk.senders, fmtPct(wk.top10_share_pct)]),
  );
}

/** Post-quantum accounts in use: who signed each week, new or not, and how many of the earlier accounts still do. */
function renderUse(w: Weekly, s: Summary): void {
  const u = s.usage;
  if (!u || w.weeks.some((wk) => wk.first_time_senders === undefined)) return;
  $('use-card').hidden = false;
  legend($('use-legend'), SERIES_USE);
  const weeks = w.weeks.map((wk) => ({ ...wk, first: wk.first_time_senders!, returning: wk.senders - wk.first_time_senders! }));
  stackedBars(
    $('use-chart'),
    weeks.map((wk) => ({ label: `Week of ${fmtDay(wk.week_start)}${wk.complete ? '' : ' (so far)'}`, returning: wk.returning, first: wk.first })),
    SERIES_USE,
    [fmtDay(weeks[0]!.week_start), 'this wk'],
    // A narrower drawing on phones, so its text stays readable.
    { width: $('use-chart').clientWidth < 480 ? 340 : 720, ariaLabel: `Accounts that signed with a post-quantum key each week, last ${weeks.length} weeks`, unit: 'accounts' },
  );
  const pct = (g: { accounts: number; still_signing: number }) => fmtPct(g.accounts ? (100 * g.still_signing) / g.accounts : null);
  const { moved, created } = u.earlier;
  const stat = (value: string, label: string, count: string) => `<div class="use-stat"><dt>${esc(label)}<small>${esc(count)}</small></dt><dd>${esc(value)}</dd></div>`;
  const of = (g: { accounts: number; still_signing: number }) => `${fmtInt(g.still_signing)} of ${fmtInt(g.accounts)}`;
  $('use-stats').innerHTML = `
    <h4>In use, last ${u.window_days} days</h4>
    <dl>${stat(fmtPct(u.accounts ? (100 * u.active) / u.accounts : null), 'All post-quantum accounts', `${fmtInt(u.active)} of ${fmtInt(u.accounts)}`)}</dl>
    <h4>Do people keep using it?</h4>
    <p>Of the accounts on a post-quantum key for over ${u.window_days} days, those still in use:</p>
    <dl>
      ${stat(pct(moved), 'Existing accounts that switched to a post-quantum key', of(moved))}
      ${stat(pct(created), 'New accounts created with a post-quantum key', of(created))}
    </dl>`;
  $('use-caveat').textContent = 'In use: signed at least one transaction with the post-quantum key. Only holding ALGO does not count.';
  dataTable($('use-table'), ['Week of', 'Returning', 'First time', 'Accounts'], weeks.map((wk) => [wk.week_start, wk.returning, wk.first, wk.senders]));
}

// ---------------------------------------------------------------- treasury & gallery

const ROLE_LABEL: Record<RoleStatus | 'mixed', string> = {
  falcon: 'Post-quantum',
  locked: 'Locked',
  pointer: 'Pointer',
  empty: 'Empty',
  contract: 'Contract',
  ed25519: 'Ed25519',
  open: 'Anyone',
  unknown: 'Unknown',
  mixed: 'Mixed',
};
/** A reviewed contract governed by ECDSA keys (a bridge's guardians) is classical but not Ed25519. */
const roleLabel = (s: RoleStatus | 'mixed', detail?: string | null) => (s === 'ed25519' && detail && /\bECDSA\b/.test(detail) ? 'ECDSA' : ROLE_LABEL[s]);
const STATUS_LABEL: Record<AssetStatus, [string, string]> = {
  ready: ['QUANTUM-READY', 'pill-ready'],
  partial: ['PARTIAL', 'pill-partial'],
  exposed: ['EXPOSED', 'pill-exposed'],
  check_contract: ['CHECK CONTRACT', 'pill-contract'],
  unknown: ['UNKNOWN', 'pill-unknown'],
};
const STATUS_WORD: Record<AssetStatus, string> = { ready: 'Quantum-Ready', partial: 'Partial', exposed: 'Exposed', check_contract: 'Check contract', unknown: 'Unknown' };
/** What each status means, for a token, a collection or an account alike. */
const STATUS_DEF: Record<AssetStatus, string> = {
  ready: 'No key that matters is ordinary: each one is post-quantum (Falcon or ML-DSA), empty, or a contract nobody can change.',
  partial: 'Some keys post-quantum, at least one still ordinary.',
  exposed: 'At least one key that matters is ordinary (Ed25519), and none is post-quantum.',
  check_contract: 'A contract holds a key and has not been checked yet.',
  unknown: 'The chain does not tell yet, for example an account that has never signed.',
};
/** "Most exposed first". */
const STATUS_RANK: Record<AssetStatus, number> = { exposed: 0, partial: 1, unknown: 2, check_contract: 3, ready: 4 };
const STANDARD: Record<string, string> = { arc3: 'ARC-3', arc19: 'ARC-19', arc69: 'ARC-69' };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** Verified NFD names of the addresses shown (data/names.json), set before the tables are drawn. */
let NAMES: Record<string, string> = {};
/** An address as a link: its NFD name if it has one (the address in the tooltip), else the short address. */
const acct = (a: string) =>
  NAMES[a]
    ? `<a href="https://allo.info/account/${esc(a)}" rel="noopener" class="nfd" title="${esc(a)}">${esc(NAMES[a]!)}</a>`
    : `<a href="https://allo.info/account/${esc(a)}" rel="noopener" class="mono">${esc(short(a))}</a>`;
/** Addresses inside a sentence (the evidence for a role) followed by their NFD name. */
const withNames = (text: string) => text.replace(/\b[A-Z2-7]{58}\b/g, (a) => (NAMES[a] ? `${a} (${NAMES[a]})` : a));
/** The names of some addresses, for the tables' search box. */
const namesOf = (addrs: (string | null | undefined)[]) => addrs.map((a) => (a ? NAMES[a] ?? '' : '')).join(' ');
/** An icon from the page's sprite (site/index.html). */
const ico = (id: string) => `<svg class="ico" aria-hidden="true" focusable="false"><use href="#${id}"/></svg>`;
const roleTag = (s: RoleStatus | 'mixed', detail?: string | null) => `<span class="tag">${ico(`r-${s}`)}${roleLabel(s, detail)}</span>`;

interface TableSpec<T> {
  rows: T[];
  ids: { table: string; filters: string; search: string; sort: string; pager: string };
  cols: number;
  pageSize: number;
  statusOf: (r: T) => AssetStatus;
  /** Lower-case text the search box matches. */
  text: (r: T) => string;
  sorters: Record<string, (a: T, b: T) => number>;
  /** The row and its hidden detail row. */
  row: (r: T) => string;
  noun: string;
  /** Fills a detail box marked data-detail the first time its row is opened. */
  openDetail?: (id: string, box: HTMLElement) => void;
}

/** The page buttons: first, last and the pages around the current one. */
function pagerHtml(page: number, pages: number, total: number, size: number, noun: string): string {
  const from = page * size + 1;
  const to = Math.min(total, (page + 1) * size);
  const count = `<span class="pager-count">${fmtInt(from)}–${fmtInt(to)} of ${fmtInt(total)} ${esc(noun)}</span>`;
  if (pages <= 1) return total > 10 ? count : '';
  const nums = pageNumbers(page, pages);
  const btn = (i: number) => `<button type="button" data-page="${i}"${i === page ? ' aria-current="page"' : ''}><span class="visually-hidden">Page </span>${i + 1}</button>`;
  return `<button type="button" data-page="${page - 1}" class="step" ${page === 0 ? 'disabled' : ''}>Previous</button>
    <span class="pages">${nums.map((n) => (n === null ? '<span class="gap" aria-hidden="true">…</span>' : btn(n))).join('')}</span>
    <button type="button" data-page="${page + 1}" class="step" ${page === pages - 1 ? 'disabled' : ''}>Next</button>${count}`;
}

/** A table with status filters, a search box, a sort menu and numbered pages: only the rows of the page are drawn. */
function mountTable<T>(spec: TableSpec<T>): void {
  const table = $(spec.ids.table);
  const tbody = table.querySelector('tbody')!;
  const search = $(spec.ids.search) as HTMLInputElement;
  const sort = $(spec.ids.sort) as HTMLSelectElement;
  const pager = $(spec.ids.pager);
  const filters = $(spec.ids.filters);
  let filter = 'all';
  let page = 0;
  tbody.classList.remove('skel-rows');

  const counts = new Map<string, number>();
  for (const r of spec.rows) counts.set(spec.statusOf(r), (counts.get(spec.statusOf(r)) ?? 0) + 1);
  const options: [string, string, number][] = [
    ['all', 'All', spec.rows.length],
    ...(Object.keys(STATUS_WORD) as AssetStatus[]).filter((s) => counts.get(s)).map((s) => [s, STATUS_WORD[s], counts.get(s)!] as [string, string, number]),
  ];
  filters.innerHTML = options
    .map(([k, l, n]) => `<button type="button" data-filter="${k}" aria-pressed="${k === 'all'}">${esc(l)}<span class="n">${fmtInt(n)}</span></button>`)
    .join('');

  const render = () => {
    const q = search.value.trim().toLowerCase();
    const list = spec.rows
      .filter((r) => (filter === 'all' || spec.statusOf(r) === filter) && (!q || spec.text(r).includes(q)))
      .sort(spec.sorters[sort.value] ?? (() => 0));
    const pages = Math.max(1, Math.ceil(list.length / spec.pageSize));
    page = Math.max(0, Math.min(page, pages - 1));
    const rows = list.slice(page * spec.pageSize, (page + 1) * spec.pageSize);
    tbody.innerHTML = rows.length
      ? rows.map(spec.row).join('')
      : `<tr><td colspan="${spec.cols}" class="muted">No ${esc(spec.noun)} match${q ? ` "${esc(search.value.trim())}"` : ''}.</td></tr>`;
    pager.innerHTML = list.length ? pagerHtml(page, pages, list.length, spec.pageSize, spec.noun) : '';
  };
  const toggle = (b: HTMLButtonElement) => {
    const open = b.getAttribute('aria-expanded') !== 'true';
    b.setAttribute('aria-expanded', String(open));
    const detail = document.getElementById(b.getAttribute('aria-controls')!)!;
    detail.hidden = !open;
    const box = detail.querySelector<HTMLElement>('[data-detail]');
    if (open && box && !box.dataset.loaded) spec.openDetail?.(box.dataset.detail!, box);
  };
  // A press anywhere on a row opens its details (a bigger target than the "Why" link); links and buttons keep theirs.
  tbody.addEventListener('click', (e) => {
    const t = e.target as Element;
    const why = t.closest<HTMLButtonElement>('button.more[aria-controls]');
    if (why) return toggle(why);
    if (t.closest('a, button, input, textarea') || getSelection()?.toString()) return;
    const row = t.closest('tr[data-status]');
    const b = row?.querySelector<HTMLButtonElement>('button.more[aria-controls]');
    if (b) toggle(b);
  });
  pager.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-page]');
    if (!b || b.disabled) return;
    page = Number(b.dataset.page);
    render();
    // Back to the top of the table if it went out of sight.
    if (table.getBoundingClientRect().top < 0) table.scrollIntoView({ block: 'start' });
    pager.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus({ preventScroll: true });
  });
  filters.querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
    b.addEventListener('click', () => {
      filter = b.dataset.filter!;
      filters.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      page = 0;
      render();
    }),
  );
  search.addEventListener('input', () => {
    page = 0;
    render();
  });
  sort.addEventListener('change', () => {
    page = 0;
    render();
  });
  render();
}

/** Opens the badge dialog (see initBadges); shown for Ready items. */
const badgeButton = (kind: BadgeKind, id: number, name: string) =>
  `<button type="button" class="more badge-btn" data-badge-kind="${kind}" data-badge-id="${id}" data-badge-name="${esc(name)}">Badge<span class="visually-hidden"> for ${esc(name)}</span></button>`;

const statusCell = (
  status: AssetStatus,
  since: string | null | undefined,
  firstCheck: boolean | null | undefined,
  detailId: string,
  label: string,
  badge: { kind: BadgeKind; id: number },
) => {
  const [word, cls] = STATUS_LABEL[status];
  const s = since ? `<small class="since">${firstCheck ? 'checked since' : 'since'} ${esc(fmtDay(since))}</small>` : '';
  return `<td><span class="pill ${cls}">${ico(`s-${status}`)}${word}</span>${s}
    <span class="cell-actions"><button type="button" class="more" aria-expanded="false" aria-controls="${detailId}">Why<span aria-hidden="true"> ▾</span><span class="visually-hidden"> (${esc(label)})</span></button>${status === 'ready' ? badgeButton(badge.kind, badge.id, label) : ''}</span></td>`;
};

const roleItem = (name: string, x: { status: RoleStatus; address: string | null; detail: string | null }) =>
  `<li><span class="role-name">${esc(name)}</span> <span class="role-${x.status}">${roleTag(x.status, x.detail)}</span> ${x.address ? acct(x.address) : ''}<span class="why">${esc(withNames(x.detail ?? ''))}</span></li>`;

function assetRow(r: AssetRow): string {
  const role = (k: (typeof ROLES)[number]) => {
    const x = r.roles[k];
    const who = !x.address ? '' : NAMES[x.address] ? `<small class="nfd-small" title="${esc(x.address)}">${esc(NAMES[x.address]!)}</small>` : `<small>${esc(short(x.address))}</small>`;
    return `<td class="role role-${x.status}">${roleTag(x.status, x.detail)}${who}</td>`;
  };
  const holders = r.holders === null ? '–' : `${r.holders_capped ? '≥' : ''}${fmtCompact(r.holders)}`;
  const m = r.market;
  const tvl = m?.tvl ? `<small class="unit">TVL $${fmtCompact(m.tvl)}</small>` : '';
  const cap = m?.cap ? `$${fmtCompact(m.cap)}${tvl}` : m?.tvl ? `<span class="muted">–</span>${tvl}` : '–';
  const logo = m?.image && !m.flagged ? `<img class="logo" src="${esc(m.image)}" alt="" loading="lazy" width="22" height="22">` : '<span class="logo logo-none" aria-hidden="true"></span>';
  const hist = (r.history ?? []).map((h) => `<li>${esc(fmtDay(h.day))}: ${h.initial ? 'first check,' : 'became'} ${esc(STATUS_WORD[h.status])}</li>`).join('');
  const tag = r.category ? ` · ${esc(r.category)}` : '';
  return `<tr data-status="${r.status}" data-key="token-${r.id}">
      <th scope="row">${logo}<a href="${r.source === 'pact' ? `https://app.pact.fi/analytics/tokens/${r.id}` : `https://allo.info/asset/${r.id}`}" rel="noopener">${esc(r.label)}</a><span class="sub">${esc(r.unit ?? '')} · <a href="https://allo.info/asset/${r.id}" rel="noopener" class="sub-link">ASA ${r.id}</a>${tag}</span></th>
      <td class="num">${cap}</td><td class="num">${holders}</td>${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
      ${statusCell(r.status, r.status_since, r.status_since_is_first_check, `asset-${r.id}`, r.label, { kind: 'token', id: r.id })}</tr>
    <tr class="asset-detail" id="asset-${r.id}" hidden><td colspan="8"><div class="detail-box">
      <ul class="role-list">${ROLES.map((k) => roleItem(k, r.roles[k])).join('')}</ul>
      ${hist ? `<p class="small muted">Status history</p><ul class="hist">${hist}</ul>` : ''}
    </div></td></tr>`;
}

function renderAssets(a: Assets): void {
  if (!a.assets.length) {
    document.querySelector('#assets-table tbody')!.innerHTML = '<tr><td colspan="8" class="muted">The first on-chain check of the tokens has not run yet.</td></tr>';
    return;
  }
  const fromPact = a.assets.filter((r) => r.source === 'pact').length;
  const extra = a.assets.length - fromPact;
  $('assets-count').textContent = `${fmtInt(fromPact)} verified tokens on Pact${extra ? ` and ${extra} more` : ''}`;
  const byHolders = (x: AssetRow, y: AssetRow) => (y.holders ?? -1) - (x.holders ?? -1) || x.id - y.id;
  mountTable<AssetRow>({
    rows: a.assets,
    ids: { table: 'assets-table', filters: 'asset-filters', search: 'assets-search', sort: 'assets-sort', pager: 'assets-pager' },
    cols: 8,
    pageSize: 25,
    statusOf: (r) => r.status,
    text: (r) => `${r.label} ${r.name ?? ''} ${r.unit ?? ''} ${r.id} ${r.category} ${namesOf(ROLES.map((k) => r.roles[k].address))}`.toLowerCase(),
    sorters: {
      cap: (x, y) => (y.market?.cap ?? -1) - (x.market?.cap ?? -1) || (y.market?.tvl ?? -1) - (x.market?.tvl ?? -1) || byHolders(x, y),
      holders: byHolders,
      status: (x, y) => STATUS_RANK[x.status] - STATUS_RANK[y.status] || byHolders(x, y),
      name: (x, y) => x.label.localeCompare(y.label, 'en', { sensitivity: 'base' }),
      id: (x, y) => x.id - y.id,
    },
    row: assetRow,
    noun: 'tokens',
  });
  $('assets-legend').innerHTML = [
    ['falcon', 'a post-quantum key (Falcon or ML-DSA)'],
    ['locked', 'a contract no key can change'],
    ['pointer', 'an ARC-19 metadata address, not a key'],
    ['empty', 'not set'],
    ['contract', 'a contract not checked yet'],
    ['ed25519', 'an ordinary key, or a contract one can change'],
    ['open', 'a contract anyone can change'],
    ['unknown', 'not known yet'],
  ]
    .map(([k, t]) => `<span><b class="role-${k}">${roleTag(k as RoleStatus)}</b> ${esc(t!)}</span>`)
    .join('');
  $('assets-date').textContent = a.updated_at
    ? `Roles read ${fmtAgo(a.updated_at)}, holders weekly. Press a row for each role's address and evidence. `
    : '';
  if (a.updated_at) $('assets-date').insertAdjacentHTML('beforeend', '<a href="./data/assets.csv" download>CSV</a>.');

  const changes = a.recent_changes ?? [];
  $('asset-changes').innerHTML = changes.length
    ? `<h3 class="changes-h">Recent changes</h3><ul class="changes">${changes
        .map((c) => `<li><span class="mono">${esc(c.day)}</span> ${esc(c.label)}: ${c.from ? `${esc(STATUS_WORD[c.from])} → ` : ''}<strong>${esc(STATUS_WORD[c.to])}</strong></li>`)
        .join('')}</ul>`
    : '';
}

function nftRow(c: CollectionRow): string {
  const role = (k: (typeof ROLES)[number]) => {
    const st = c.roles[k];
    return st ? `<td class="role role-${st}">${roleTag(st)}</td>` : '<td class="role muted">–</td>';
  };
  const walletSummary = (Object.entries(c.wallet_keys) as [RoleStatus, number][]).map(([st, n]) => `<span class="role-${st}">${ico(`r-${st}`)}${n} ${ROLE_LABEL[st]}</span>`).join(' ');
  const meta = [c.creator ? `by ${esc(c.creator)}` : '', c.standard ? STANDARD[c.standard] ?? esc(c.standard) : '', c.size !== null ? `${fmtInt(c.size)} NFTs` : '']
    .filter(Boolean)
    .join(' · ');
  return `<tr data-status="${c.status}" data-key="collection-${c.statto_id}">
      <th scope="row"><a href="${esc(c.url)}" rel="noopener">${esc(c.name)}</a><span class="sub">${meta}</span></th>
      <td class="num">${c.volume_algo === null ? '–' : `${fmtCompact(c.volume_algo)}`}<small class="unit">ALGO</small></td>
      <td class="role"><strong>${c.wallets_falcon} / ${c.wallet_count}</strong> post-quantum<small>${walletSummary}</small></td>
      ${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
      ${statusCell(c.status, c.status_since, c.status_since_is_first_check, `nft-${c.statto_id}`, c.name, { kind: 'collection', id: c.statto_id })}</tr>
    <tr class="asset-detail" id="nft-${c.statto_id}" hidden><td colspan="8"><div class="detail-box" data-detail="${c.statto_id}"><p class="small muted">Loading…</p></div></td></tr>`;
}

const detailChunks = new Map<number, Promise<Record<string, CollectionDetail> | null>>();

/** Fills a collection's details from its small file (16 files, about 10 kB each compressed). */
async function collectionDetail(id: string, box: HTMLElement): Promise<void> {
  const k = Number(id) % 16;
  if (!detailChunks.has(k)) detailChunks.set(k, load<Record<string, CollectionDetail>>(`collection_details/${k}.json`));
  const d = (await detailChunks.get(k))?.[id];
  if (!d) {
    box.innerHTML = '<p class="small muted">The details could not be loaded. Try again later.</p>';
    return;
  }
  const samples = d.samples
    .map(
      (x) => `<li><a href="https://allo.info/asset/${x.asset_id}" rel="noopener">${esc(x.name ?? `ASA ${x.asset_id}`)}</a> <span class="muted">ASA ${x.asset_id}${x.arc19 ? ' · ARC-19' : ''}</span>
        <ul class="role-list nested">${ROLES.map((r) => roleItem(r, x.roles[r])).join('')}</ul></li>`,
    )
    .join('');
  box.innerHTML = `<p class="small muted">Creator wallets (from Statto)</p>
      <ul class="role-list">${d.wallets.map((w) => roleItem('wallet', w)).join('')}</ul>
      <p class="small muted">${d.samples.length === 1 ? 'An NFT' : 'NFTs'} minted by ${d.samples.length === 1 ? 'that wallet' : 'those wallets'}, and who holds their roles</p>
      <ul class="samples">${samples || '<li class="muted">No NFT found for these wallets.</li>'}</ul>`;
  box.dataset.loaded = '1';
}

function renderCollections(c: Collections): void {
  if (!c.collections.length) {
    document.querySelector('#nfts-table tbody')!.innerHTML = '<tr><td colspan="8" class="muted">The first on-chain check of the collections has not run yet.</td></tr>';
    return;
  }
  $('nfts-count').textContent = `The ${fmtInt(c.collections.length)} most traded collections`;
  const byVolume = (x: CollectionRow, y: CollectionRow) => (y.volume_algo ?? 0) - (x.volume_algo ?? 0);
  mountTable<CollectionRow>({
    rows: c.collections,
    ids: { table: 'nfts-table', filters: 'nft-filters', search: 'nfts-search', sort: 'nfts-sort', pager: 'nfts-pager' },
    cols: 8,
    pageSize: 25,
    statusOf: (r) => r.status,
    text: (r) => `${r.name} ${r.creator ?? ''} ${r.statto_id} ${r.wallet_names.join(' ')}`.toLowerCase(),
    sorters: {
      volume: byVolume,
      status: (x, y) => STATUS_RANK[x.status] - STATUS_RANK[y.status] || byVolume(x, y),
      name: (x, y) => x.name.localeCompare(y.name, 'en', { sensitivity: 'base' }),
      size: (x, y) => (y.size ?? 0) - (x.size ?? 0),
    },
    row: nftRow,
    noun: 'collections',
    openDetail: (id, box) => void collectionDetail(id, box),
  });
  $('nfts-date').textContent = c.updated_at
    ? `Keys read ${fmtAgo(c.updated_at)}. List, creator wallets and volume from Statto, ${c.read ? fmtDay(c.read) : 'recently'}. `
    : '';
  if (c.updated_at) $('nfts-date').insertAdjacentHTML('beforeend', '<a href="./data/collections.csv" download>CSV</a>.');
}

// ---------------------------------------------------------------- senate

const ACTIVITY_WORD: Record<Activity, string> = { active: 'This year', silent_1y: '1–2 years ago', silent_2y: 'Over 2 years ago', never: 'Never' };
const SILENCE: Record<Activity, number> = { never: 0, silent_2y: 1, silent_1y: 2, active: 3 };
const DORMANT_GROUPS: ['never' | 'silent_2y' | 'silent_1y', string][] = [['never', 'Never signed'], ['silent_2y', 'Silent 2+ years'], ['silent_1y', 'Silent 1–2 years']];

const GROUPS: [keyof HolderGroups, string][] = [['falcon', 'Post-quantum'], ['ordinary', 'Ed25519'], ['contract', 'Contract'], ['unknown', 'Unknown']];

/** A bar split by the kind of key that controls the ALGO, with its legend. */
function splitBar(g: HolderGroups, label: string): string {
  const total = GROUPS.reduce((s, [k]) => s + g[k].microalgos, 0);
  if (!total) return '';
  const shown = GROUPS.filter(([k]) => g[k].accounts > 0);
  const share = (k: keyof HolderGroups) => (100 * g[k].microalgos) / total;
  return `<div class="split-bar" role="img" aria-label="${esc(label)}: ${shown.map(([k, l]) => `${l} ${fmtPct(share(k))}`).join(', ')}">${shown
    .map(([k]) => `<i class="split-${k}" style="flex-grow:${share(k)}"></i>`)
    .join('')}</div>
    <ul class="split-legend">${shown
      .map(([k, l]) => `<li><i class="split-${k}"></i><span>${l}</span><b>${fmtPct(share(k))}</b><small>of the ALGO · ${fmtInt(g[k].accounts)} ${g[k].accounts === 1 ? 'account' : 'accounts'}</small></li>`)
      .join('')}</ul>`;
}

function holderRow(r: HolderRow): string {
  const [word, cls] = STATUS_LABEL[r.status];
  const id = `holder-${r.rank}`;
  return `<tr data-status="${r.status}">
      <th scope="row"><span class="rank">${fmtInt(r.rank)}</span>${acct(r.address)}${NAMES[r.address] ? `<span class="sub mono">${esc(short(r.address))}</span>` : ''}</th>
      <td class="num">${fmtCompact(r.algo)}</td>
      <td class="num">${fmtPct(r.share_pct)}</td>
      <td>${r.online ? 'Yes' : '<span class="muted">No</span>'}</td>
      <td class="role role-${r.key}">${roleTag(r.key)}</td>
      <td class="last-signed${r.activity && r.activity !== 'active' ? ' dormant' : ''}">${r.activity ? ACTIVITY_WORD[r.activity] : '<span class="muted">–</span>'}</td>
      <td><span class="pill ${cls}">${ico(`s-${r.status}`)}${word}</span>
        <button type="button" class="more" aria-expanded="false" aria-controls="${id}">Why <span aria-hidden="true">▾</span><span class="visually-hidden">(${esc(NAMES[r.address] ?? short(r.address))})</span></button></td></tr>
    <tr class="asset-detail" id="${id}" hidden><td colspan="7"><div class="detail-box">
      <ul class="role-list">${roleItem('key', { status: r.key, address: r.address, detail: r.detail })}</ul>
    </div></td></tr>`;
}

function renderSenate(h: Holders): void {
  if (!h.accounts.length || !h.consensus) return;
  const top = h.top[h.top.length - 1];
  if (top) {
    val('sen-top', fmtPct(top.share_pct));
    $('sen-top-sub').innerHTML = `of all ALGO is in the ${fmtInt(top.n)} largest accounts. <strong>${top.falcon_accounts === 0 ? 'None' : fmtInt(top.falcon_accounts)}</strong> ${top.falcon_accounts === 1 ? 'is' : 'are'} on a post-quantum key.${h.top.length > 1 ? ` The ${fmtInt(h.top[0]!.n)} largest hold ${fmtPct(h.top[0]!.share_pct)}.` : ''}`;
  }
  $('sen-top-split').innerHTML = `<p class="split-title">Their ALGO, by the key that controls it</p>${splitBar(h.large_groups, 'ALGO of the accounts with 1M or more, by key')}`;
  const c = h.consensus;
  val('sen-con', fmtPct(c.falcon_share_pct));
  $('sen-con-sub').innerHTML = `of the ALGO in consensus is on post-quantum keys: <strong>${fmtInt(c.groups.falcon.accounts)}</strong> of ${fmtInt(c.accounts)} accounts, ${fmtCompact(algos(c.groups.falcon.microalgos))} of ${fmtCompact(algos(c.microalgos))} ALGO.`;
  $('sen-con-split').innerHTML = `<p class="split-title">The ALGO in consensus, by the key that controls it</p>${splitBar(c.groups, 'ALGO in consensus, by key')}`;
  const d = h.dormant;
  if (d && d.checked) {
    $('sen-dor-card').hidden = false;
    val('sen-dor', fmtPct(d.share_pct));
    $('sen-dor-sub').innerHTML = `of all ALGO is in <strong>${fmtInt(d.accounts)}</strong> accounts of 1M ALGO or more, on an ordinary key, that have not signed anything for a year or more, or ever. Only their owners can move them to a post-quantum key.${d.checked < d.of ? ` (${fmtInt(d.checked)} of ${fmtInt(d.of)} accounts looked at so far.)` : ''}`;
    const total = DORMANT_GROUPS.reduce((n, [k]) => n + d.groups[k].microalgos, 0);
    const shown = DORMANT_GROUPS.filter(([k]) => d.groups[k].accounts > 0);
    $('sen-dor-split').innerHTML = total
      ? `<p class="split-title">How long they have been silent</p><div class="split-bar" role="img" aria-label="${esc(shown.map(([k, l]) => `${l} ${fmtPct((100 * d.groups[k].microalgos) / total)}`).join(', '))}">${shown
          .map(([k]) => `<i class="split-${k}" style="flex-grow:${(100 * d.groups[k].microalgos) / total}"></i>`)
          .join('')}</div><ul class="split-legend">${shown
          .map(([k, l]) => `<li><i class="split-${k}"></i><span>${l}</span><b>${fmtCompact(algos(d.groups[k].microalgos))}</b><small>${fmtInt(d.groups[k].accounts)} ${d.groups[k].accounts === 1 ? 'account' : 'accounts'}</small></li>`)
          .join('')}</ul>`
      : '';
  }
  const byAlgo = (x: HolderRow, y: HolderRow) => x.rank - y.rank;
  mountTable<HolderRow>({
    rows: h.accounts,
    ids: { table: 'senate-table', filters: 'senate-filters', search: 'senate-search', sort: 'senate-sort', pager: 'senate-pager' },
    cols: 7,
    pageSize: 25,
    statusOf: (r) => r.status,
    text: (r) => `${r.address} ${NAMES[r.address] ?? ''}`.toLowerCase(),
    sorters: {
      algo: byAlgo,
      consensus: (x, y) => Number(y.online) - Number(x.online) || byAlgo(x, y),
      status: (x, y) => STATUS_RANK[x.status] - STATUS_RANK[y.status] || byAlgo(x, y),
      silent: (x, y) => (x.activity ? SILENCE[x.activity] : 9) - (y.activity ? SILENCE[y.activity] : 9) || byAlgo(x, y),
    },
    row: holderRow,
    noun: 'accounts',
  });
  $('senate-date').innerHTML = `${fmtInt(h.accounts.length)} accounts with 1M ALGO or more${h.updated_at ? `, read ${esc(fmtAgo(h.updated_at))}` : ''}. <a href="./data/largest_accounts.csv" download>CSV</a>`;
}

// ---------------------------------------------------------------- badges

const badgeUrl = (kind: BadgeKind, id: number, ext: 'svg' | 'png') => new URL(`./data/badges/${kind}-${id}.${ext}`, location.href).href;
const rowUrl = (kind: BadgeKind, id: number) => `${location.origin}${location.pathname}#${kind}-${id}`;

/** The badge dialog: preview, HTML and Markdown to copy, and the PNG. */
function initBadges(): void {
  const dialog = $('badge-dialog') as HTMLDialogElement;
  document.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-badge-kind]');
    if (!b) return;
    const kind = b.dataset.badgeKind as BadgeKind;
    const id = Number(b.dataset.badgeId);
    const name = b.dataset.badgeName ?? '';
    const svg = badgeUrl(kind, id, 'svg');
    const link = rowUrl(kind, id);
    $('badge-name').textContent = name;
    ($('badge-img') as HTMLImageElement).src = svg;
    ($('badge-img') as HTMLImageElement).alt = `SPQR badge for ${name}`;
    ($('badge-html') as HTMLTextAreaElement).value = `<a href="${link}"><img src="${svg}" alt="SPQR: quantum ready" height="44"></a>`;
    ($('badge-md') as HTMLTextAreaElement).value = `[![SPQR: quantum ready](${svg})](${link})`;
    const png = $('badge-png') as HTMLAnchorElement;
    png.href = badgeUrl(kind, id, 'png');
    png.download = `spqr-badge-${kind}-${id}.png`;
    dialog.showModal();
  });
  dialog.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const area = $(btn.dataset.copy!) as HTMLTextAreaElement;
      try {
        await navigator.clipboard.writeText(area.value);
        flash(btn, 'Copied');
      } catch {
        area.select();
        flash(btn, 'Press Ctrl+C');
      }
    }),
  );
  // A click on the backdrop closes it.
  dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
}

/** "Want to support SPQR?": copy lumirogue.algo's address. */
function initSupport(): void {
  const btn = $('support-copy');
  const addr = $('support-addr');
  btn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(addr.textContent!.trim());
      flash(btn, 'Copied');
    } catch {
      getSelection()?.selectAllChildren(addr);
      flash(btn, 'Press Ctrl+C');
    }
  });
}

/** Links like #token-31566704 or #collection-20052 open the table on that row. */
function focusFromHash(): void {
  const m = /^#(token|collection)-(\d+)$/.exec(location.hash);
  if (!m) return;
  const [, kind, id] = m;
  const section = kind === 'token' ? 'treasury' : 'gallery';
  const search = $(kind === 'token' ? 'assets-search' : 'nfts-search') as HTMLInputElement;
  $(kind === 'token' ? 'asset-filters' : 'nft-filters').querySelector<HTMLButtonElement>('[data-filter="all"]')?.click();
  search.value = id!;
  search.dispatchEvent(new Event('input'));
  const row = document.querySelector<HTMLElement>(`tr[data-key="${kind}-${id}"]`);
  document.querySelectorAll('tr.target').forEach((r) => r.classList.remove('target'));
  if (row) {
    row.classList.add('target');
    row.scrollIntoView({ block: 'center' });
  } else {
    $(section).scrollIntoView();
  }
}

// ---------------------------------------------------------------- armoury & fasti

const WALLET_VALUE: Record<string, string> = { yes: 'Yes', no: 'No', not_yet: 'Not yet', planned: 'Planned', not_advised: 'Not advised', unverified: 'Unverified' };

function renderWallets(w: Wallets): void {
  const cell = (v: string) => `<td class="v-${esc(v)}">${esc(WALLET_VALUE[v] ?? v)}</td>`;
  document.querySelector('#wallets-table tbody')!.innerHTML = w.tools
    .map((t) => {
      const name = t.source ? `<a href="${esc(t.source)}" rel="noopener">${esc(t.name)}</a>` : esc(t.name);
      const note = t.notes ? `<span class="sub">${esc(t.notes)}</span>` : '';
      return `<tr><th scope="row">${name}${note}</th>${cell(t.create_falcon)}${cell(t.rekey_to_falcon)}${cell(t.multisig)}</tr>`;
    })
    .join('');
  $('wallets-note').textContent = `Hand-maintained, last reviewed ${fmtDay(w.updated)}. ${w.note.replace(/^Hand-maintained\.\s*/, '')}`;
}

function renderRoadmap(r: Roadmap): void {
  $('roadmap').innerHTML = r.items
    .map((i) => `<li><span class="when ${i.status}">${esc(i.label)}${i.status === 'done' ? ' ✓' : ''}</span><span>${esc(i.text)}</span></li>`)
    .join('');
}

/** Every link to another site opens in a new tab, including those the tables draw later. */
function externalLinks(): void {
  const mark = () =>
    document.querySelectorAll<HTMLAnchorElement>('a[href^="http"]:not([target])').forEach((a) => {
      if (a.origin === location.origin) return;
      a.target = '_blank';
      a.rel = `${a.rel.replace(/\b(noopener|noreferrer)\b/g, '').trim()} noopener noreferrer`.trim();
    });
  mark();
  new MutationObserver(mark).observe(document.body, { childList: true, subtree: true });
}

/** The top bar: a menu button on narrow screens, and the section in view highlighted. */
function initNav(): void {
  const nav = $('nav');
  const toggle = $('nav-toggle') as HTMLButtonElement;
  const close = () => {
    toggle.setAttribute('aria-expanded', 'false');
    nav.classList.remove('open');
  };
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    nav.classList.toggle('open', open);
  });
  nav.querySelectorAll('a').forEach((a) => a.addEventListener('click', close));
  document.addEventListener('keydown', (e) => e.key === 'Escape' && close());
  const links = new Map([...nav.querySelectorAll<HTMLAnchorElement>('a')].map((a) => [a.hash.slice(1), a]));
  const seen = new Map<string, number>();
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting ? e.intersectionRatio : 0);
      const best = [...seen].sort((x, y) => y[1] - x[1])[0];
      links.forEach((a, id) => a.classList.toggle('active', !!best && best[1] > 0 && id === best[0]));
    },
    { rootMargin: '-80px 0px -45% 0px', threshold: [0, 0.1, 0.3, 0.6] },
  );
  links.forEach((_, id) => {
    const el = document.getElementById(id);
    if (el) io.observe(el);
  });
}

async function main(): Promise<void> {
  initTheme();
  initMiniSwitch();
  initNav();
  externalLinks();
  initBadges();
  initSupport();
  initReveal();
  pulseOnPress(document, '.seg button, .pager button, .btn, .theme-toggle');
  document.querySelectorAll<HTMLElement>('.scroll').forEach(rubberBand);
  let tracked: AssetRow[] = [];
  initScanner(() => tracked);
  const empty = (table: string, cols: number, text: string) => {
    const tb = document.querySelector(`#${table} tbody`)!;
    tb.classList.remove('skel-rows');
    tb.innerHTML = `<tr><td colspan="${cols}" class="muted">${esc(text)}</td></tr>`;
  };

  // Names first for the tables: they put them in place of the addresses.
  const names = load<Names>('names.json').then((n) => void (NAMES = n?.names ?? {}));
  const summary = load<Summary>('summary.json');
  // Share link: the day's page (/s/<day>) carries that day's card, so a preview elsewhere is never an old one.
  let shareDay = new Date().toISOString().slice(0, 10);
  document.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('[data-share-day]');
    if (!b) return;
    const url = `${location.origin}/s/${shareDay}`;
    navigator.clipboard.writeText(url).then(() => flash(b, 'Copied'), () => flash(b, url));
  });
  void summary.then((s) => {
    if (s) shareDay = s.generated_at.slice(0, 10);
    renderStale(s);
    if (s) {
      renderHeader(s);
      renderTiles(s);
    } else $('data-round').textContent = 'Data unavailable right now';
  });
  const history = load<History>('history.json');
  void Promise.all([history, summary]).then(([h, s]) => {
    if (h) initMini(h, s, { initial: miniState, setUrl: (st) => { miniState = st; setUrl({}); } });
  });
  void history.then((h) => {
    if (!h) return;
    initTrends(h);
    initHub(h);
    renderGlossary(h);
  });
  $('glossary-status').innerHTML = (Object.keys(STATUS_DEF) as AssetStatus[])
    .map((k) => `<div><dt><span class="pill ${STATUS_LABEL[k][1]}">${ico(`s-${k}`)}${STATUS_LABEL[k][0]}</span></dt><dd>${esc(STATUS_DEF[k])}</dd></div>`)
    .join('');
  // What is out of sight is fetched when its section comes near, or once the page is idle: the first screen first.
  const lazy = (section: string, fn: () => Promise<unknown>): (() => Promise<unknown>) => {
    let p: Promise<unknown> | null = null;
    const run = () => (p ??= fn());
    whenVisible($(section), () => void run(), '1200px');
    if ('requestIdleCallback' in window) requestIdleCallback(() => void run(), { timeout: 4000 });
    else setTimeout(() => void run(), 2000);
    return run;
  };
  lazy('chronicle', () =>
    Promise.all([load<Timeseries>('timeseries.json'), load<Weekly>('weekly_txns.json'), summary]).then(([t, w, s]) => {
      if (t) whenVisible($('accounts-chart'), () => renderAccountsChart(t, s));
      if (w) whenVisible($('weekly-chart'), () => renderWeekly(w));
      if (w && s) whenVisible($('chronicle'), () => renderUse(w, s));
    }),
  );
  lazy('senate', () =>
    Promise.all([load<Holders>('holders.json'), names]).then(([h]) => {
      // Until the server has read the accounts once there is nothing to show.
      if (h?.accounts.length && h.consensus) renderSenate(h);
      else empty('senate-table', 7, 'The first reading of the largest accounts has not run yet.');
    }),
  );
  const assets = lazy('treasury', () =>
    Promise.all([load<Assets>('assets.json'), names]).then(([a]) => {
      if (!a) return empty('assets-table', 8, 'Token data unavailable right now.');
      renderAssets(a);
      tracked = a.assets;
    }),
  );
  // The collections are the largest file: fetched when the Gallery comes near, or when a link points into it.
  let collections: Promise<void> | null = null;
  const loadCollections = () =>
    (collections ??= Promise.all([load<Collections>('collections_list.json'), names]).then(([c]) => {
      if (c?.collections.length) renderCollections(c);
      else empty('nfts-table', 8, 'The first check of the collections has not run yet.');
    }));
  whenVisible($('gallery'), () => void loadCollections(), '1500px');
  void load<Wallets>('wallets.json').then((w) => w && renderWallets(w));
  void load<Roadmap>('roadmap.json').then((r) => r && renderRoadmap(r));
  const toRow = () => {
    const m = /^#(token|collection)-\d+$/.exec(location.hash);
    if (m) void (m[1] === 'token' ? assets() : loadCollections()).then(focusFromHash);
  };
  toRow();
  window.addEventListener('hashchange', toRow);
}

void main();
