import './style.css';
import { dataTable, legend, lineChart, stackedArea, stackedBars, type Series } from './charts';
import { algos, esc, fmtAgo, fmtCompact, fmtDay, fmtEta, fmtInt, fmtPct } from './format';
import { initScanner } from './scanner';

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
  };
  backfill: BackfillInfo | null;
  logicsig_backfill: BackfillInfo | null;
  activation: { round: number; day: string };
  assets: { tracked: number; ready: number; exposed: number; check_contract?: number; value_usd?: { tracked: number; ready: number; exposed: number } };
  collections?: { tracked: number; ready: number; exposed: number };
}

interface Timeseries extends Envelope {
  days: { day: string; native: number; rekeyed: number; logicsig: number; new_native: number; new_rekeyed: number; new_logicsig: number }[];
  new_accounts_weekly?: { week_start: string; native: number; rekeyed: number; logicsig: number }[];
  index_history?: { day: string; share_pct: number; protected_microalgos: number }[];
  first_rekeyed_day: string | null;
  v5_day: string;
}

interface Weekly extends Envelope {
  weeks: ({ week_start: string; native: number; rekeyed: number; logicsig: number; total: number; complete: boolean } & Concentration)[];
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
  wallets: Judged[];
  roles: Record<(typeof ROLES)[number], RoleStatus | 'mixed' | null>;
  samples: { asset_id: number; name: string | null; unit: string | null; arc19: boolean; roles: Record<(typeof ROLES)[number], Judged> }[];
}
interface Collections extends Envelope {
  collections: CollectionRow[];
  updated_at: string | null;
  read: string | null;
}

interface Wallets {
  updated: string;
  note: string;
  tools: { name: string; create_falcon: string; rekey_to_falcon: string; multisig: string; source?: string; notes?: string }[];
}
interface Roadmap {
  items: { label: string; date: string; status: 'done' | 'planned' | 'research'; text: string }[];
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
  { key: 'rekeyed', label: 'Rekeyed to Falcon', color: 'var(--s-rekeyed)' },
  { key: 'logicsig', label: 'Falcon LogicSig', color: 'var(--s-delegated)' },
];
const SERIES_TXNS: Series[] = [
  { key: 'native', label: 'Native', color: 'var(--s-native)' },
  { key: 'rekeyed', label: 'Rekeyed', color: 'var(--s-rekeyed)' },
  { key: 'logicsig', label: 'LogicSig', color: 'var(--s-delegated)' },
];

// ---------------------------------------------------------------- theme

type ThemeChoice = 'auto' | 'light' | 'dark';

function initTheme(): void {
  const btn = $('theme-toggle') as HTMLButtonElement;
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const read = (): ThemeChoice => {
    try {
      const t = localStorage.getItem('aqr-theme');
      return t === 'light' || t === 'dark' ? t : 'auto';
    } catch {
      return 'auto';
    }
  };
  const apply = (choice: ThemeChoice) => {
    const dark = choice === 'dark' || (choice === 'auto' && media.matches);
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    btn.textContent = `Theme: ${choice}`;
    btn.setAttribute('aria-label', `Colour theme: ${choice}. Change`);
  };
  let choice = read();
  apply(choice);
  btn.addEventListener('click', () => {
    choice = choice === 'auto' ? 'light' : choice === 'light' ? 'dark' : 'auto';
    try {
      if (choice === 'auto') localStorage.removeItem('aqr-theme');
      else localStorage.setItem('aqr-theme', choice);
    } catch {
      /* private mode: the choice lasts for this page only */
    }
    apply(choice);
  });
  media.addEventListener('change', () => choice === 'auto' && apply(choice));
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
    badge.title = `Figures before round ${s.backfill.oldest_missing_round ? fmtInt(s.backfill.oldest_missing_round) : '?'} are partial. Estimated time left: ${fmtEta(s.backfill.eta_hours)}.`;
  }
}

function renderTiles(s: Summary): void {
  const p = s.partial ? ' (partial history)' : '';
  const a = s.accounts;
  $('t-accounts').textContent = fmtInt(a.falcon_total);
  $('t-accounts-sub').textContent =
    `${fmtInt(a.native)} native · ${fmtInt(a.rekeyed + a.rekeyed_pending)} rekeyed` + (a.logicsig ? ` · ${fmtInt(a.logicsig)} LogicSig` : '');
  delta($('t-accounts-delta'), `▲ ${fmtInt(a.new_this_week)} this week${p}`, a.new_this_week > 0 ? 'up' : 'none');

  $('t-algo').textContent = fmtCompact(algos(s.algo.protected_microalgos));
  const balancesNote = s.algo.balances_known < s.algo.balances_total ? ` · ${fmtInt(s.algo.balances_known)} of ${fmtInt(s.algo.balances_total)} balances read` : '';
  $('t-algo-sub').textContent = `${fmtPct(s.algo.share_of_supply_pct)} of supply${balancesNote}`;
  if (s.algo.week_delta_microalgos === null) delta($('t-algo-delta'), 'weekly change after 7 days of data', 'none');
  else {
    const d = algos(s.algo.week_delta_microalgos);
    delta($('t-algo-delta'), `${d >= 0 ? '▲' : '▼'} ${fmtCompact(Math.abs(d))} this week`, d >= 0 ? 'up' : 'bad');
  }
  const ac = s.algo.concentration;
  $('t-algo-note').textContent =
    ac && ac.accounts_with_balance > 0
      ? `The largest account holds ${fmtPct(ac.top_account_share_pct)}; the 10 largest hold ${fmtPct(ac.top10_share_pct)}.`
      : '';

  const t = s.pq_txns;
  $('t-txns').textContent = fmtCompact(t.total);
  $('t-txns-sub').textContent = `since ${fmtDay(t.since_day ?? s.activation.day)}${p}`;
  delta($('t-txns-delta'), `▲ ${fmtCompact(t.last_7_days)} in the last 7 days`, t.last_7_days > 0 ? 'up' : 'none');
  const c = t.last_7_days_concentration;
  $('t-txns-note').textContent =
    c.senders > 0 ? `Sent by ${fmtInt(c.senders)} account${c.senders === 1 ? '' : 's'}; the 10 busiest sent ${fmtPct(c.top10_share_pct)}.` : '';

  if (s.assets.tracked > 0) {
    $('t-assets').textContent = `${fmtInt(s.assets.ready)} / ${fmtInt(s.assets.tracked)}`;
    delta($('t-assets-delta'), `${fmtInt(s.assets.exposed)} with an Ed25519 clawback or manager`, s.assets.exposed > 0 ? 'bad' : 'none');
    const v = s.assets.value_usd;
    $('t-assets-note').textContent = v && v.tracked > 0 ? `$${fmtCompact(v.ready)} of their $${fmtCompact(v.tracked)} market cap is in Ready tokens; $${fmtCompact(v.exposed)} is in exposed ones.` : '';
  } else {
    $('t-assets').textContent = '–';
    delta($('t-assets-delta'), 'first check pending', 'none');
  }
  const nc = s.collections;
  if (nc && nc.tracked > 0) {
    $('t-nfts').textContent = `${fmtInt(nc.ready)} / ${fmtInt(nc.tracked)}`;
    delta($('t-nfts-delta'), `${fmtInt(nc.exposed)} with an ordinary key in charge`, nc.exposed > 0 ? 'bad' : 'none');
  } else {
    $('t-nfts').textContent = '–';
    delta($('t-nfts-delta'), 'first check pending', 'none');
  }

  const share = s.algo.share_of_supply_pct ?? 0;
  $('index-value').textContent = fmtPct(s.algo.share_of_supply_pct);
  ($('index-fill') as HTMLElement).style.width = `${Math.min(100, share)}%`;
  $('index-bar').setAttribute('aria-label', `${fmtPct(s.algo.share_of_supply_pct)} of all ALGO is controlled by a Falcon key`);
}

function renderIndexHistory(t: Timeseries): void {
  const pts = (t.index_history ?? []).map((h) => ({ day: h.day, value: h.share_pct }));
  lineChart($('index-history'), pts, { label: 'Share of supply', color: 'var(--s-native)', format: fmtPct, height: 150 });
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
      $('accounts-title').textContent = 'Falcon accounts over time';
      const markers = [{ day: t.v5_day, label: 'v5.0.0 · native Falcon-1024' }];
      if (t.first_rekeyed_day && t.first_rekeyed_day !== t.v5_day) markers.push({ day: t.first_rekeyed_day, label: 'First rekey to Falcon' });
      stackedArea(
        $('accounts-chart'),
        t.days.map((d) => ({ day: d.day, native: d.native, rekeyed: d.rekeyed, logicsig: d.logicsig })),
        series,
        markers,
      );
    } else {
      $('accounts-title').textContent = 'New Falcon accounts per week';
      stackedBars(
        $('accounts-chart'),
        weekly.map((w) => ({ label: `Week of ${fmtDay(w.week_start)}`, native: w.native, rekeyed: w.rekeyed, logicsig: w.logicsig })),
        series,
        [weekly[0] ? fmtDay(weekly[0].week_start) : '', 'this wk'],
        { width: 720, ariaLabel: 'New Falcon accounts per week' },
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
  parts.push('Accounts by the day of their first Falcon signature; reverted accounts are excluded.');
  $('accounts-caveat').textContent = parts.join(' ');
  const rows = t.days
    .filter((d, i) => i === t.days.length - 1 || d.new_native + d.new_rekeyed + d.new_logicsig > 0)
    .map((d) => [d.day, d.native, d.rekeyed, d.logicsig, d.native + d.rekeyed + d.logicsig]);
  dataTable($('accounts-table'), ['Day', 'Native', 'Rekeyed', 'LogicSig', 'Total'], rows);
}

function renderWeekly(w: Weekly): void {
  const series = SERIES_TXNS.filter((x) => x.key !== 'logicsig' || w.weeks.some((wk) => wk.logicsig > 0));
  legend($('weekly-legend'), series);
  const data = w.weeks.map((wk) => ({
    label: `Week of ${fmtDay(wk.week_start)}${wk.complete ? '' : ' (so far)'}`,
    native: wk.native,
    rekeyed: wk.rekeyed,
    logicsig: wk.logicsig,
    extra: wk.senders > 0 ? [`Senders: ${fmtInt(wk.senders)}`, `Top 10 sent: ${fmtPct(wk.top10_share_pct)}`] : [],
  }));
  stackedBars($('weekly-chart'), data, series, [`${w.weeks.length} wk ago`, 'this wk']);
  $('weekly-caveat').textContent = `Weeks start on Monday (UTC); the last bar is the current week so far. Hover or tap a bar for how many accounts sent the transactions.${w.partial ? ' Earlier weeks are partial until the history backfill completes.' : ''}`;
  dataTable(
    $('weekly-table'),
    ['Week of', 'Native', 'Rekeyed', 'LogicSig', 'Total', 'Senders', 'Top 10 share'],
    w.weeks.map((wk) => [wk.week_start, wk.native, wk.rekeyed, wk.logicsig, wk.total, wk.senders, fmtPct(wk.top10_share_pct)]),
  );
}

// ---------------------------------------------------------------- treasury & gallery

const ROLE_LABEL: Record<RoleStatus | 'mixed', string> = {
  falcon: 'Falcon',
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
  ready: ['READY', 'pill-ready'],
  partial: ['PARTIAL', 'pill-partial'],
  exposed: ['EXPOSED', 'pill-exposed'],
  check_contract: ['CHECK CONTRACT', 'pill-contract'],
  unknown: ['UNKNOWN', 'pill-unknown'],
};
const STATUS_WORD: Record<AssetStatus, string> = { ready: 'Ready', partial: 'Partial', exposed: 'Exposed', check_contract: 'Check contract', unknown: 'Unknown' };
/** "Most exposed first". */
const STATUS_RANK: Record<AssetStatus, number> = { exposed: 0, partial: 1, unknown: 2, check_contract: 3, ready: 4 };
const STANDARD: Record<string, string> = { arc3: 'ARC-3', arc19: 'ARC-19', arc69: 'ARC-69' };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const acct = (a: string) => `<a href="https://allo.info/account/${esc(a)}" rel="noopener" class="mono">${esc(short(a))}</a>`;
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
}

/** A table with status filters, a search box, a sort menu and "show more": only the visible rows are drawn. */
function mountTable<T>(spec: TableSpec<T>): void {
  const tbody = document.querySelector(`#${spec.ids.table} tbody`)!;
  const search = $(spec.ids.search) as HTMLInputElement;
  const sort = $(spec.ids.sort) as HTMLSelectElement;
  const pager = $(spec.ids.pager);
  const filters = $(spec.ids.filters);
  let filter = 'all';
  let shown = spec.pageSize;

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
    const page = list.slice(0, shown);
    tbody.innerHTML = page.length
      ? page.map(spec.row).join('')
      : `<tr><td colspan="${spec.cols}" class="muted">No ${esc(spec.noun)} match${q ? ` "${esc(search.value.trim())}"` : ''}.</td></tr>`;
    tbody.querySelectorAll<HTMLButtonElement>('button.more').forEach((b) =>
      b.addEventListener('click', () => {
        const detail = document.getElementById(b.getAttribute('aria-controls')!)!;
        const open = b.getAttribute('aria-expanded') !== 'true';
        b.setAttribute('aria-expanded', String(open));
        detail.hidden = !open;
      }),
    );
    const left = list.length - page.length;
    pager.innerHTML = left > 0
      ? `<span>Showing ${fmtInt(page.length)} of ${fmtInt(list.length)} ${esc(spec.noun)}</span>
         <button type="button" data-more>Show ${fmtInt(Math.min(spec.pageSize, left))} more</button>
         <button type="button" data-all>Show all</button>`
      : list.length > spec.pageSize ? `<span>Showing all ${fmtInt(list.length)} ${esc(spec.noun)}</span>` : '';
    pager.querySelector('[data-more]')?.addEventListener('click', () => { shown += spec.pageSize; render(); });
    pager.querySelector('[data-all]')?.addEventListener('click', () => { shown = list.length; render(); });
  };
  filters.querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
    b.addEventListener('click', () => {
      filter = b.dataset.filter!;
      filters.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      shown = spec.pageSize;
      render();
    }),
  );
  search.addEventListener('input', () => { shown = spec.pageSize; render(); });
  sort.addEventListener('change', render);
  render();
}

const statusCell = (status: AssetStatus, since: string | null | undefined, firstCheck: boolean | null | undefined, detailId: string, label: string) => {
  const [word, cls] = STATUS_LABEL[status];
  const s = since ? `<small class="since">${firstCheck ? 'checked since' : 'since'} ${esc(fmtDay(since))}</small>` : '';
  return `<td><span class="pill ${cls}">${ico(`s-${status}`)}${word}</span>${s}
    <button type="button" class="more" aria-expanded="false" aria-controls="${detailId}">Why<span aria-hidden="true"> ▾</span><span class="visually-hidden"> (${esc(label)})</span></button></td>`;
};

const roleItem = (name: string, x: { status: RoleStatus; address: string | null; detail: string | null }) =>
  `<li><span class="role-name">${esc(name)}</span> <span class="role-${x.status}">${roleTag(x.status, x.detail)}</span> ${x.address ? acct(x.address) : ''}<span class="why">${esc(x.detail ?? '')}</span></li>`;

function assetRow(r: AssetRow): string {
  const role = (k: (typeof ROLES)[number]) => {
    const x = r.roles[k];
    return `<td class="role role-${x.status}">${roleTag(x.status, x.detail)}${x.address ? `<small>${esc(short(x.address))}</small>` : ''}</td>`;
  };
  const holders = r.holders === null ? '–' : `${r.holders_capped ? '≥' : ''}${fmtCompact(r.holders)}`;
  const m = r.market;
  const tvl = m?.tvl ? `<small class="unit">TVL $${fmtCompact(m.tvl)}</small>` : '';
  const cap = m?.cap ? `$${fmtCompact(m.cap)}${tvl}` : m?.tvl ? `<span class="muted">–</span>${tvl}` : '–';
  const logo = m?.image && !m.flagged ? `<img class="logo" src="${esc(m.image)}" alt="" loading="lazy" width="22" height="22">` : '<span class="logo logo-none" aria-hidden="true"></span>';
  const hist = (r.history ?? []).map((h) => `<li>${esc(fmtDay(h.day))}: ${h.initial ? 'first check,' : 'became'} ${esc(STATUS_WORD[h.status])}</li>`).join('');
  const tag = r.category ? ` · ${esc(r.category)}` : '';
  return `<tr data-status="${r.status}">
      <th scope="row">${logo}<a href="${r.source === 'pact' ? `https://app.pact.fi/analytics/tokens/${r.id}` : `https://allo.info/asset/${r.id}`}" rel="noopener">${esc(r.label)}</a><span class="sub">${esc(r.unit ?? '')} · <a href="https://allo.info/asset/${r.id}" rel="noopener" class="sub-link">ASA ${r.id}</a>${tag}</span></th>
      <td class="num">${cap}</td><td class="num">${holders}</td>${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
      ${statusCell(r.status, r.status_since, r.status_since_is_first_check, `asset-${r.id}`, r.label)}</tr>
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
  $('assets-count').textContent = `${fmtInt(fromPact)} verified tokens on Pact${extra ? ` and ${extra} added by hand` : ''}`;
  const byHolders = (x: AssetRow, y: AssetRow) => (y.holders ?? -1) - (x.holders ?? -1) || x.id - y.id;
  mountTable<AssetRow>({
    rows: a.assets,
    ids: { table: 'assets-table', filters: 'asset-filters', search: 'assets-search', sort: 'assets-sort', pager: 'assets-pager' },
    cols: 8,
    pageSize: 25,
    statusOf: (r) => r.status,
    text: (r) => `${r.label} ${r.name ?? ''} ${r.unit ?? ''} ${r.id} ${r.category}`.toLowerCase(),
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
    ['falcon', 'a Falcon key, or rekeyed to one'],
    ['locked', 'a contract no key can change'],
    ['pointer', 'ARC-19 metadata address, not a key'],
    ['empty', 'role not set'],
    ['contract', 'a contract not yet settled'],
    ['ed25519', 'an ordinary key, or a contract one can replace'],
    ['open', 'a contract anyone can replace'],
    ['unknown', 'cannot be established'],
  ]
    .map(([k, t]) => `<span><b class="role-${k}">${roleTag(k as RoleStatus)}</b> ${esc(t!)}</span>`)
    .join('');
  $('assets-date').textContent = a.updated_at
    ? `Roles read on-chain ${fmtAgo(a.updated_at)} (round ${fmtInt(a.data_round)}). Holders are counted once a week. Each token links to its page on Pact and its ASA number to the on-chain record; press "Why" for each role's address and evidence. Data: `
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
    const s = c.roles[k];
    return s ? `<td class="role role-${s}">${roleTag(s)}</td>` : '<td class="role muted">–</td>';
  };
  const byStatus = new Map<RoleStatus, number>();
  for (const w of c.wallets) byStatus.set(w.status, (byStatus.get(w.status) ?? 0) + 1);
  const walletSummary = [...byStatus].map(([s, n]) => `<span class="role-${s}">${ico(`r-${s}`)}${n} ${ROLE_LABEL[s]}</span>`).join(' ');
  const meta = [c.creator ? `by ${esc(c.creator)}` : '', c.standard ? STANDARD[c.standard] ?? esc(c.standard) : '', c.size !== null ? `${fmtInt(c.size)} NFTs` : '']
    .filter(Boolean)
    .join(' · ');
  const samples = c.samples
    .map(
      (x) => `<li><a href="https://allo.info/asset/${x.asset_id}" rel="noopener">${esc(x.name ?? `ASA ${x.asset_id}`)}</a> <span class="muted">ASA ${x.asset_id}${x.arc19 ? ' · ARC-19' : ''}</span>
        <ul class="role-list nested">${ROLES.map((k) => roleItem(k, x.roles[k])).join('')}</ul></li>`,
    )
    .join('');
  return `<tr data-status="${c.status}">
      <th scope="row"><a href="${esc(c.url)}" rel="noopener">${esc(c.name)}</a><span class="sub">${meta}</span></th>
      <td class="num">${c.volume_algo === null ? '–' : `${fmtCompact(c.volume_algo)}`}<small class="unit">ALGO</small></td>
      <td class="role"><strong>${c.wallets_falcon} / ${c.wallets.length}</strong> on Falcon<small>${walletSummary}</small></td>
      ${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
      ${statusCell(c.status, c.status_since, c.status_since_is_first_check, `nft-${c.statto_id}`, c.name)}</tr>
    <tr class="asset-detail" id="nft-${c.statto_id}" hidden><td colspan="8"><div class="detail-box">
      <p class="small muted">Creator wallets (from Statto)</p>
      <ul class="role-list">${c.wallets.map((w) => roleItem('wallet', w as { status: RoleStatus; address: string | null; detail: string | null })).join('')}</ul>
      <p class="small muted">${c.samples.length === 1 ? 'An NFT' : 'NFTs'} minted by ${c.samples.length === 1 ? 'that wallet' : 'those wallets'}, and who holds their roles</p>
      <ul class="samples">${samples || '<li class="muted">No NFT found for these wallets.</li>'}</ul>
    </div></td></tr>`;
}

function renderCollections(c: Collections): void {
  if (!c.collections.length) {
    document.querySelector('#nfts-table tbody')!.innerHTML = '<tr><td colspan="8" class="muted">The first on-chain check of the collections has not run yet.</td></tr>';
    return;
  }
  $('nfts-count').textContent = `${c.collections.length} collections, each linked to its page`;
  const byVolume = (x: CollectionRow, y: CollectionRow) => (y.volume_algo ?? 0) - (x.volume_algo ?? 0);
  mountTable<CollectionRow>({
    rows: c.collections,
    ids: { table: 'nfts-table', filters: 'nft-filters', search: 'nfts-search', sort: 'nfts-sort', pager: 'nfts-pager' },
    cols: 8,
    pageSize: 25,
    statusOf: (r) => r.status,
    text: (r) => `${r.name} ${r.creator ?? ''} ${r.statto_id}`.toLowerCase(),
    sorters: {
      volume: byVolume,
      status: (x, y) => STATUS_RANK[x.status] - STATUS_RANK[y.status] || byVolume(x, y),
      name: (x, y) => x.name.localeCompare(y.name, 'en', { sensitivity: 'base' }),
      size: (x, y) => (y.size ?? 0) - (x.size ?? 0),
    },
    row: nftRow,
    noun: 'collections',
  });
  $('nfts-date').textContent = c.updated_at
    ? `Keys and roles read on-chain ${fmtAgo(c.updated_at)}. Collections, creator wallets and all-time volume from Statto, read ${c.read ? fmtDay(c.read) : 'recently'}. Data: `
    : '';
  if (c.updated_at) $('nfts-date').insertAdjacentHTML('beforeend', '<a href="./data/collections.csv" download>CSV</a>.');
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
  initNav();
  externalLinks();
  let tracked: AssetRow[] = [];
  initScanner(() => tracked);
  const [summary, timeseries, weekly, assets, collections, wallets, roadmap] = await Promise.all([
    load<Summary>('summary.json'),
    load<Timeseries>('timeseries.json'),
    load<Weekly>('weekly_txns.json'),
    load<Assets>('assets.json'),
    load<Collections>('collections.json'),
    load<Wallets>('wallets.json'),
    load<Roadmap>('roadmap.json'),
  ]);
  renderStale(summary);
  if (summary) {
    renderHeader(summary);
    renderTiles(summary);
  } else {
    $('data-round').textContent = 'Data unavailable right now';
  }
  // The index over time only means something once the history is complete (until then old days read too low).
  const historyDone = !!summary && !summary.partial && (!summary.logicsig_backfill || summary.logicsig_backfill.complete);
  if (timeseries && historyDone) {
    $('index-history-card').hidden = false;
    renderIndexHistory(timeseries);
  }
  if (timeseries) {
    renderAccountsChart(timeseries, summary);
  }
  if (weekly) renderWeekly(weekly);
  if (assets) {
    renderAssets(assets);
    tracked = assets.assets;
  }
  else document.querySelector('#assets-table tbody')!.innerHTML = '<tr><td colspan="8" class="muted">Token data unavailable right now.</td></tr>';
  if (collections) renderCollections(collections);
  else document.querySelector('#nfts-table tbody')!.innerHTML = '<tr><td colspan="8" class="muted">The first on-chain check of the collections has not run yet.</td></tr>';
  if (wallets) renderWallets(wallets);
  if (roadmap) renderRoadmap(roadmap);
}

void main();
