import './style.css';
import { dataTable, legend, lineChart, stackedArea, stackedBars, type Series } from './charts';
import { algos, esc, fmtAgo, fmtCompact, fmtDay, fmtEta, fmtInt, fmtPct } from './format';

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
  assets: { tracked: number; ready: number; exposed: number };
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

type RoleStatus = 'falcon' | 'ed25519' | 'contract' | 'empty' | 'unknown';
type AssetStatus = 'ready' | 'partial' | 'exposed' | 'check_contract' | 'unknown';
const ROLES = ['manager', 'clawback', 'freeze', 'reserve'] as const;
interface AssetRow {
  id: number;
  label: string;
  name: string | null;
  unit: string | null;
  category: string;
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
    $('t-assets').textContent = `${s.assets.ready} / ${s.assets.tracked}`;
    delta($('t-assets-delta'), `${s.assets.exposed} with an Ed25519 clawback or manager`, s.assets.exposed > 0 ? 'bad' : 'none');
  } else {
    $('t-assets').textContent = '–';
    delta($('t-assets-delta'), 'first check pending', 'none');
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

// ---------------------------------------------------------------- treasury

const ROLE_LABEL: Record<RoleStatus, string> = { falcon: 'Falcon', ed25519: 'Ed25519', contract: 'Contract', empty: 'Empty', unknown: 'Unknown' };
const STATUS_LABEL: Record<AssetStatus, [string, string]> = {
  ready: ['READY', 'pill-ready'],
  partial: ['PARTIAL', 'pill-partial'],
  exposed: ['EXPOSED', 'pill-exposed'],
  check_contract: ['CHECK CONTRACT', 'pill-contract'],
  unknown: ['UNKNOWN', 'pill-unknown'],
};
const STATUS_WORD: Record<AssetStatus, string> = { ready: 'Ready', partial: 'Partial', exposed: 'Exposed', check_contract: 'Check contract', unknown: 'Unknown' };

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function renderAssets(a: Assets): void {
  const tbody = document.querySelector('#assets-table tbody')!;
  if (!a.assets.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">The first on-chain check of the curated assets has not run yet.</td></tr>';
    return;
  }
  $('assets-count').textContent = `${a.assets.length} major ASAs`;
  tbody.innerHTML = a.assets
    .map((r) => {
      const role = (k: (typeof ROLES)[number]) => {
        const x = r.roles[k];
        return `<td class="role role-${x.status}">${ROLE_LABEL[x.status]}${x.address ? `<small>${esc(short(x.address))}</small>` : ''}</td>`;
      };
      const [label, cls] = STATUS_LABEL[r.status];
      const holders = r.holders === null ? '–' : `${r.holders_capped ? '≥' : ''}${fmtCompact(r.holders)}`;
      const since = r.status_since ? `<small class="since">${r.status_since_is_first_check ? 'checked since' : 'since'} ${esc(fmtDay(r.status_since))}</small>` : '';
      const detailRoles = ROLES.map((k) => {
        const x = r.roles[k];
        const addr = x.address ? `<a href="https://allo.info/account/${esc(x.address)}" rel="noopener" class="mono">${esc(short(x.address))}</a>` : '';
        return `<li><span class="role-name">${k}</span> <span class="role-${x.status}">${ROLE_LABEL[x.status]}</span> ${addr}<span class="why">${esc(x.detail ?? '')}</span></li>`;
      }).join('');
      const hist = (r.history ?? [])
        .map((h) => `<li>${esc(fmtDay(h.day))}: ${h.initial ? 'first check,' : 'became'} ${esc(STATUS_WORD[h.status])}</li>`)
        .join('');
      return `<tr class="asset-row" data-status="${r.status}">
        <th scope="row"><a href="https://allo.info/asset/${r.id}" rel="noopener">${esc(r.label)}</a><span class="sub">${esc(r.unit ?? '')} · ASA ${r.id}</span></th>
        <td class="num">${holders}</td>${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
        <td><span class="pill ${cls}">${label}</span>${since}
          <button type="button" class="more" aria-expanded="false" aria-controls="asset-${r.id}">Why<span aria-hidden="true"> ▾</span><span class="visually-hidden"> (${esc(r.label)})</span></button></td></tr>
      <tr class="asset-detail" id="asset-${r.id}" data-status="${r.status}" hidden><td colspan="7"><div class="detail-box">
        <ul class="role-list">${detailRoles}</ul>
        ${hist ? `<p class="small muted">Status history</p><ul class="hist">${hist}</ul>` : ''}
      </div></td></tr>`;
    })
    .join('');

  tbody.querySelectorAll<HTMLButtonElement>('button.more').forEach((b) =>
    b.addEventListener('click', () => {
      const row = document.getElementById(b.getAttribute('aria-controls')!)!;
      const open = b.getAttribute('aria-expanded') !== 'true';
      b.setAttribute('aria-expanded', String(open));
      row.hidden = !open;
    }),
  );

  // Status filters with counts.
  const counts = new Map<string, number>();
  for (const r of a.assets) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
  const options: [string, string, number][] = [
    ['all', 'All', a.assets.length],
    ...(Object.keys(STATUS_WORD) as AssetStatus[]).filter((s) => counts.get(s)).map((s) => [s, STATUS_WORD[s], counts.get(s)!] as [string, string, number]),
  ];
  const filters = $('asset-filters');
  filters.innerHTML = options
    .map(([k, l, n]) => `<button type="button" data-filter="${k}" aria-pressed="${k === 'all'}">${esc(l)}<span class="n">${n}</span></button>`)
    .join('');
  filters.querySelectorAll<HTMLButtonElement>('button').forEach((b) =>
    b.addEventListener('click', () => {
      const f = b.dataset.filter!;
      filters.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      tbody.querySelectorAll<HTMLTableRowElement>('tr.asset-row').forEach((tr) => {
        const match = f === 'all' || tr.dataset.status === f;
        tr.hidden = !match;
        const detail = tr.nextElementSibling as HTMLTableRowElement | null;
        const btn = tr.querySelector('button.more');
        if (detail && (!match || btn?.getAttribute('aria-expanded') !== 'true')) detail.hidden = true;
      });
    }),
  );

  $('assets-date').textContent = a.updated_at
    ? `Roles read on-chain ${fmtAgo(a.updated_at)} (round ${fmtInt(a.data_round)}). Press "Why" for each role's address and evidence; each asset links to its on-chain record. Data: `
    : '';
  if (a.updated_at) $('assets-date').insertAdjacentHTML('beforeend', '<a href="./data/assets.csv" download>CSV</a>.');

  const changes = a.recent_changes ?? [];
  $('asset-changes').innerHTML = changes.length
    ? `<h3 class="changes-h">Recent changes</h3><ul class="changes">${changes
        .map((c) => `<li><span class="mono">${esc(c.day)}</span> ${esc(c.label)}: ${c.from ? `${esc(STATUS_WORD[c.from])} → ` : ''}<strong>${esc(STATUS_WORD[c.to])}</strong></li>`)
        .join('')}</ul>`
    : '';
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

async function main(): Promise<void> {
  initTheme();
  const [summary, timeseries, weekly, assets, wallets, roadmap] = await Promise.all([
    load<Summary>('summary.json'),
    load<Timeseries>('timeseries.json'),
    load<Weekly>('weekly_txns.json'),
    load<Assets>('assets.json'),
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
  if (timeseries) {
    renderIndexHistory(timeseries);
    renderAccountsChart(timeseries, summary);
  }
  if (weekly) renderWeekly(weekly);
  if (assets) renderAssets(assets);
  if (wallets) renderWallets(wallets);
  if (roadmap) renderRoadmap(roadmap);
}

void main();
