import './style.css';
import { dataTable, legend, stackedArea, stackedBars, type Series } from './charts';
import { algos, esc, fmtAgo, fmtCompact, fmtDay, fmtEta, fmtInt, fmtPct } from './format';

interface Envelope {
  generated_at: string;
  data_round: number;
  partial: boolean;
}

interface Summary extends Envelope {
  accounts: { falcon_total: number; native: number; rekeyed: number; rekeyed_pending: number; reverted: number; new_this_week: number };
  algo: {
    protected_microalgos: number;
    total_supply_microalgos: number;
    share_of_supply_pct: number | null;
    week_delta_microalgos: number | null;
    balances_known: number;
    balances_total: number;
  };
  pq_txns: { total: number; native: number; rekeyed: number; delegated: number; last_7_days: number; previous_7_days: number };
  backfill: { percent: number; complete: boolean; eta_hours: number | null; oldest_missing_round: number | null };
  activation: { round: number; day: string };
  assets: { tracked: number; ready: number; exposed: number };
}

interface Timeseries extends Envelope {
  days: { day: string; native: number; rekeyed: number; new_native: number; new_rekeyed: number; pq_txns: { native: number; rekeyed: number; delegated: number } }[];
  first_rekeyed_day: string | null;
}

interface Weekly extends Envelope {
  weeks: { week_start: string; native: number; rekeyed: number; delegated: number; total: number; complete: boolean }[];
}

type RoleStatus = 'falcon' | 'ed25519' | 'contract' | 'empty' | 'unknown';
interface AssetRow {
  id: number;
  label: string;
  name: string | null;
  unit: string | null;
  category: string;
  holders: number | null;
  holders_capped: boolean;
  status: 'ready' | 'partial' | 'exposed' | 'check_contract' | 'unknown';
  roles: Record<'manager' | 'clawback' | 'freeze' | 'reserve', { status: RoleStatus; address: string | null; detail: string | null }>;
}
interface Assets extends Envelope {
  assets: AssetRow[];
  updated_at: string | null;
}

interface Wallets {
  updated: string;
  note: string;
  tools: { name: string; create_falcon: string; rekey_to_falcon: string; multisig: string; source?: string }[];
}
interface Roadmap {
  items: { label: string; date: string; status: 'done' | 'planned' | 'research'; text: string }[];
}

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
];
const SERIES_TXNS: Series[] = [
  { key: 'native', label: 'Native', color: 'var(--s-native)' },
  { key: 'rekeyed', label: 'Rekeyed', color: 'var(--s-rekeyed)' },
  { key: 'delegated', label: 'LogicSig (delegated)', color: 'var(--s-delegated)' },
];

function delta(el: HTMLElement, text: string, tone: 'up' | 'bad' | 'none' = 'up'): void {
  el.textContent = text;
  el.className = `tile-delta ${tone === 'none' ? '' : tone}`;
}

function renderHeader(s: Summary): void {
  $('data-round').textContent = `Round ${fmtInt(s.data_round)} · updated ${fmtAgo(s.generated_at)}`;
  $('data-round').title = new Date(s.generated_at).toUTCString();
  const badge = $('partial-badge');
  if (s.partial) {
    badge.hidden = false;
    badge.textContent = `HISTORY BACKFILL: ${s.backfill.percent.toFixed(1)}% COMPLETE`;
    badge.title = `Figures before round ${s.backfill.oldest_missing_round ? fmtInt(s.backfill.oldest_missing_round) : '?'} are partial. Estimated time left: ${fmtEta(s.backfill.eta_hours)}.`;
  }
}

function renderTiles(s: Summary): void {
  const p = s.partial ? ' (partial history)' : '';
  $('t-accounts').textContent = fmtInt(s.accounts.falcon_total);
  $('t-accounts-sub').textContent = `${fmtInt(s.accounts.native)} native · ${fmtInt(s.accounts.rekeyed + s.accounts.rekeyed_pending)} rekeyed`;
  delta($('t-accounts-delta'), `▲ ${fmtInt(s.accounts.new_this_week)} this week${p}`, s.accounts.new_this_week > 0 ? 'up' : 'none');

  $('t-algo').textContent = fmtCompact(algos(s.algo.protected_microalgos));
  const balancesNote = s.algo.balances_known < s.algo.balances_total ? ` · ${fmtInt(s.algo.balances_known)} of ${fmtInt(s.algo.balances_total)} balances read` : '';
  $('t-algo-sub').textContent = `${fmtPct(s.algo.share_of_supply_pct)} of supply${balancesNote}`;
  if (s.algo.week_delta_microalgos === null) delta($('t-algo-delta'), 'weekly change after 7 days of data', 'none');
  else {
    const d = algos(s.algo.week_delta_microalgos);
    delta($('t-algo-delta'), `${d >= 0 ? '▲' : '▼'} ${fmtCompact(Math.abs(d))} this week`, d >= 0 ? 'up' : 'bad');
  }

  $('t-txns').textContent = fmtCompact(s.pq_txns.total);
  $('t-txns-sub').textContent = `since ${fmtDay(s.activation.day)}${p}`;
  delta($('t-txns-delta'), `▲ ${fmtCompact(s.pq_txns.last_7_days)} in the last 7 days`, s.pq_txns.last_7_days > 0 ? 'up' : 'none');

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

function renderAccountsChart(t: Timeseries, s: Summary | null): void {
  legend($('accounts-legend'), SERIES_ACCOUNTS);
  const markers = [{ day: t.days[0]?.day ?? '', label: 'v5.0.0 · native Falcon-1024' }];
  if (t.first_rekeyed_day && t.first_rekeyed_day !== markers[0]!.day) markers.push({ day: t.first_rekeyed_day, label: 'First rekey to Falcon' });
  stackedArea($('accounts-chart'), t.days.map((d) => ({ day: d.day, native: d.native, rekeyed: d.rekeyed })), SERIES_ACCOUNTS, markers);
  $('accounts-caveat').textContent = t.partial
    ? `Partial: history is still being filled in${s ? ` (${s.backfill.percent.toFixed(1)}%)` : ''}. Accounts are dated by the first Falcon signature found so far.`
    : 'Accounts by the day of their first Falcon signature; reverted accounts are excluded.';
  const rows = t.days.filter((d, i) => i === t.days.length - 1 || d.new_native + d.new_rekeyed > 0).map((d) => [d.day, d.native, d.rekeyed, d.native + d.rekeyed]);
  dataTable($('accounts-table'), ['Day', 'Native', 'Rekeyed', 'Total'], rows);
}

function renderWeekly(w: Weekly): void {
  legend($('weekly-legend'), SERIES_TXNS);
  const data = w.weeks.map((wk) => ({
    label: `Week of ${fmtDay(wk.week_start)}${wk.complete ? '' : ' (so far)'}`,
    native: wk.native,
    rekeyed: wk.rekeyed,
    delegated: wk.delegated,
  }));
  stackedBars($('weekly-chart'), data, SERIES_TXNS, [`${w.weeks.length} wk ago`, 'this wk']);
  $('weekly-caveat').textContent = `Weeks start on Monday (UTC); the last bar is the current week so far.${w.partial ? ' Earlier weeks are partial until the history backfill completes.' : ''}`;
  dataTable(
    $('weekly-table'),
    ['Week of', 'Native', 'Rekeyed', 'LogicSig', 'Total'],
    w.weeks.map((wk) => [wk.week_start, wk.native, wk.rekeyed, wk.delegated, wk.total]),
  );
}

const ROLE_LABEL: Record<RoleStatus, string> = { falcon: 'Falcon', ed25519: 'Ed25519', contract: 'Contract', empty: 'Empty', unknown: 'Unknown' };
const STATUS_LABEL: Record<AssetRow['status'], [string, string]> = {
  ready: ['READY', 'pill-ready'],
  partial: ['PARTIAL', 'pill-partial'],
  exposed: ['EXPOSED', 'pill-exposed'],
  check_contract: ['CHECK CONTRACT', 'pill-contract'],
  unknown: ['UNKNOWN', 'pill-unknown'],
};

function renderAssets(a: Assets): void {
  const tbody = document.querySelector('#assets-table tbody')!;
  if (!a.assets.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">The first on-chain check of the curated assets has not run yet.</td></tr>';
    return;
  }
  $('assets-count').textContent = `${a.assets.length} major ASAs`;
  tbody.innerHTML = a.assets
    .map((r) => {
      const role = (k: keyof AssetRow['roles']) => {
        const x = r.roles[k];
        const addr = x.address ? `<small title="${esc(x.address)}">${esc(x.address.slice(0, 6))}…${esc(x.address.slice(-4))}</small>` : '';
        const detail = x.detail ? ` title="${esc(x.detail)}"` : '';
        return `<td class="role role-${x.status}"${detail}>${ROLE_LABEL[x.status]}${addr}</td>`;
      };
      const [label, cls] = STATUS_LABEL[r.status];
      const holders = r.holders === null ? '–' : `${r.holders_capped ? '≥' : ''}${fmtCompact(r.holders)}`;
      return `<tr>
        <th scope="row"><a href="https://allo.info/asset/${r.id}" rel="noopener">${esc(r.label)}</a><span class="sub">${esc(r.unit ?? '')} · ASA ${r.id}</span></th>
        <td class="num">${holders}</td>${role('manager')}${role('clawback')}${role('freeze')}${role('reserve')}
        <td><span class="pill ${cls}">${label}</span></td></tr>`;
    })
    .join('');
  $('assets-date').textContent = a.updated_at ? `Roles read on-chain ${fmtAgo(a.updated_at)} (round ${fmtInt(a.data_round)}). Each asset links to its on-chain record.` : '';
}

const WALLET_VALUE: Record<string, string> = { yes: 'Yes', no: 'No', not_yet: 'Not yet', planned: 'Planned', not_advised: 'Not advised', unverified: 'Unverified' };

function renderWallets(w: Wallets): void {
  const cell = (v: string) => `<td class="v-${esc(v)}">${esc(WALLET_VALUE[v] ?? v)}</td>`;
  document.querySelector('#wallets-table tbody')!.innerHTML = w.tools
    .map((t) => `<tr><th scope="row">${t.source ? `<a href="${esc(t.source)}" rel="noopener">${esc(t.name)}</a>` : esc(t.name)}</th>${cell(t.create_falcon)}${cell(t.rekey_to_falcon)}${cell(t.multisig)}</tr>`)
    .join('');
  $('wallets-note').textContent = `Hand-maintained, last reviewed ${fmtDay(w.updated)}. Corrections welcome by pull request.`;
}

function renderRoadmap(r: Roadmap): void {
  $('roadmap').innerHTML = r.items
    .map((i) => `<li><span class="when ${i.status}">${esc(i.label)}${i.status === 'done' ? ' ✓' : ''}</span><span>${esc(i.text)}</span></li>`)
    .join('');
}

async function main(): Promise<void> {
  const [summary, timeseries, weekly, assets, wallets, roadmap] = await Promise.all([
    load<Summary>('summary.json'),
    load<Timeseries>('timeseries.json'),
    load<Weekly>('weekly_txns.json'),
    load<Assets>('assets.json'),
    load<Wallets>('wallets.json'),
    load<Roadmap>('roadmap.json'),
  ]);
  if (summary) {
    renderHeader(summary);
    renderTiles(summary);
  } else {
    $('data-round').textContent = 'Data unavailable right now';
  }
  if (timeseries) renderAccountsChart(timeseries, summary);
  if (weekly) renderWeekly(weekly);
  if (assets) renderAssets(assets);
  if (wallets) renderWallets(wallets);
  if (roadmap) renderRoadmap(roadmap);
}

void main();
