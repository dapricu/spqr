/**
 * Mini mode (owner, 2026-12-29: "llámalo modo mini"): every figure of SPQR on one screen, laid out like an exchange's
 * markets page. One chart on top (the SPQR index, or the figure picked in the table), then a table with each
 * figure's value and its change over 1, 7 and 30 days, and a sparkline of its last 30 days. Dark by default, with
 * its own colour choice; the Censor comes along without its explanations. Its own link: ?mini (the address follows
 * the picked figure and period, so a copied link opens the same view).
 */
import { lineChart, sparkline } from './charts';
import { esc, fmtCompact, fmtDay, fmtInt, fmtPct } from './format';
import { pointsOf } from './logic';

type Unit = 'count' | 'algo' | 'pct' | 'usd';
interface Series { label: string; unit: Unit; def: string; from: string | null; values: (number | null)[] }
export interface MiniHistory { series: Record<string, Series> }
type Split = { accounts: number; microalgos: number; txns: number };
export interface MiniSummary {
  data_round: number;
  generated_at: string;
  pq_txns: { total: number };
  assets: { tracked: number };
  collections?: { tracked: number };
  by_type?: Partial<Record<'falcon' | 'ml-dsa' | 'multisig', Split>>;
}

const $ = (id: string) => document.getElementById(id)!;
const DAY = 86_400_000;

/** The table, by group: a history key, its short name, and whether lower is better (the colour of a change). */
const GROUPS: { name: string; rows: { key: string; name: string; lowerIsBetter?: boolean; sub?: boolean }[] }[] = [
  { name: 'Accounts', rows: [
    { key: 'accounts', name: 'Post-quantum accounts' },
    { key: 'native', name: 'Native', sub: true },
    { key: 'rekeyed', name: 'Rekeyed', sub: true },
    { key: 'new', name: 'New, per day' },
    { key: 'signers', name: 'Signed, per day' },
    { key: 'active', name: 'In use, 30 days' },
  ] },
  { name: 'ALGO', rows: [
    { key: 'index', name: 'SPQR index' },
    { key: 'algo', name: 'ALGO on PQ keys' },
    { key: 'consensus', name: 'Stake in consensus' },
    { key: 'large', name: 'Large holders' },
    { key: 'dormant', name: 'Dormant ALGO', lowerIsBetter: true },
  ] },
  { name: 'Network', rows: [
    { key: 'txns', name: 'PQ transactions, per day' },
    { key: 'network', name: 'Share of the network, per day' },
  ] },
  { name: 'Assets', rows: [
    { key: 'tokens', name: 'Tokens quantum-ready' },
    { key: 'collections', name: 'Collections quantum-ready' },
    { key: 'value', name: 'Value of quantum-ready tokens' },
  ] },
];

const value = (unit: Unit, v: number) =>
  unit === 'pct' ? fmtPct(v) : unit === 'usd' ? `$${fmtCompact(v)}` : unit === 'algo' ? fmtCompact(v) : Math.abs(v) >= 10_000 ? fmtCompact(v) : fmtInt(Math.round(v));

/** A change: points for shares, a percentage for the rest; null when there is nothing to compare with. */
export function change(unit: Unit, now: number, then: number | undefined): { text: string; sign: number } | null {
  if (then === undefined) return null;
  // A change that rounds to nothing is written without a sign, and counts as none.
  const signed = (d: number, digits: string, unitText: string) =>
    Number(digits) === 0 ? { text: `${digits}${unitText}`, sign: 0 } : { text: `${d > 0 ? '+' : '−'}${digits}${unitText}`, sign: Math.sign(d) };
  if (unit === 'pct') {
    const d = now - then;
    const a = Math.abs(d);
    return signed(d, a < 1 ? a.toFixed(2) : a.toFixed(1), '');
  }
  if (!then) return now ? { text: 'new', sign: 1 } : { text: '0%', sign: 0 };
  const p = (100 * (now - then)) / then;
  const a = Math.abs(p);
  return signed(p, a < 10 ? a.toFixed(1) : String(Math.round(a)), '%');
}

/** The value on the day `n` days before the last one, or the closest one before it. */
function ago(points: { day: string; value: number }[], n: number): number | undefined {
  const last = points[points.length - 1];
  if (!last) return undefined;
  const target = Date.parse(`${last.day}T00:00:00Z`) - n * DAY;
  for (let i = points.length - 1; i >= 0; i--) if (Date.parse(`${points[i]!.day}T00:00:00Z`) <= target) return points[i]!.value;
  return undefined;
}

const tone = (c: { sign: number } | null, lowerIsBetter?: boolean) => (!c || !c.sign ? 'flat' : (c.sign > 0) !== !!lowerIsBetter ? 'up' : 'dn');
const cell = (c: { text: string; sign: number } | null, lowerIsBetter?: boolean) => `<span class="mk ${tone(c, lowerIsBetter)}">${c ? esc(c.text) : '–'}</span>`;

export function isMini(): boolean {
  return document.documentElement.classList.contains('mini');
}

/** The state mini mode keeps in the address: the figure on the chart and its period. */
export interface MiniState { pick?: string; days?: number }

export function initMini(h: MiniHistory, s: MiniSummary | null, opts: { setUrl: (st: MiniState) => void; initial: MiniState }): void {
  let pick = opts.initial.pick && h.series[opts.initial.pick] ? opts.initial.pick : 'index';
  let days = opts.initial.days ?? 90;
  const range = $('mini-range');

  const draw = () => {
    const sr = h.series[pick]!;
    const all = pointsOf(sr);
    const pts = days ? all.slice(-days) : all;
    const last = all[all.length - 1];
    $('mini-label').textContent = GROUPS.flatMap((g) => g.rows).find((r) => r.key === pick)?.name ?? sr.label;
    $('mini-value').textContent = last ? value(sr.unit, last.value) : '–';
    const c7 = last ? change(sr.unit, last.value, ago(all, 7)) : null;
    const row = GROUPS.flatMap((g) => g.rows).find((r) => r.key === pick);
    $('mini-change').className = `mini-change mk ${tone(c7, row?.lowerIsBetter)}`;
    $('mini-change').textContent = c7 ? `${c7.text} 7d` : '';
    $('mini-day').textContent = last ? fmtDay(last.day) : '';
    const chart = $('mini-chart');
    lineChart(chart, pts, { label: sr.label, color: 'var(--mini-line)', format: (v) => value(sr.unit, v), width: chart.clientWidth < 480 ? 360 : 860, height: chart.clientWidth < 480 ? 220 : 260 });
    range.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === days)));
    $('mini-table').querySelectorAll<HTMLElement>('[data-pick]').forEach((r) => r.setAttribute('aria-pressed', String(r.dataset.pick === pick)));
    opts.setUrl({ pick: pick === 'index' ? undefined : pick, days: days === 90 ? undefined : days });
  };

  // The table, built once: the figures move only when the page is loaded again.
  const head = `<div class="mini-row mini-th"><span>Figure</span><span>Value</span><span>1d</span><span>7d</span><span>30d</span><span>30 days</span></div>`;
  const rows = GROUPS.map((g) => {
    const lines = g.rows.map((r) => {
      const sr = h.series[r.key];
      if (!sr) return '';
      const pts = pointsOf(sr);
      const last = pts[pts.length - 1];
      if (!last) return '';
      let shown = value(sr.unit, last.value);
      if (r.key === 'tokens' && s?.assets.tracked) shown = `${fmtInt(last.value)} / ${fmtInt(s.assets.tracked)}`;
      if (r.key === 'collections' && s?.collections?.tracked) shown = `${fmtInt(last.value)} / ${fmtInt(s.collections.tracked)}`;
      const c = (n: number) => change(sr.unit, last.value, ago(pts, n));
      const c30 = c(30);
      return `<button type="button" class="mini-row ${r.sub ? 'sub' : ''} t-${tone(c30, r.lowerIsBetter)}" data-pick="${esc(r.key)}" aria-pressed="false">
        <span>${esc(r.name)}</span><span class="mk">${esc(shown)}</span>${cell(c(1), r.lowerIsBetter)}${cell(c(7), r.lowerIsBetter)}${cell(c30, r.lowerIsBetter)}<span class="mini-spark">${sparkline(pts.slice(-30).map((p) => p.value))}</span></button>`;
    });
    // The split by type of key, and every post-quantum transaction so far: figures of today, without a history.
    if (g.name === 'Accounts' && s?.by_type) {
      const t = s.by_type;
      const types: [keyof typeof t, string][] = [['falcon', 'Falcon'], ['ml-dsa', 'ML-DSA'], ['multisig', 'Multisig']];
      const typeRows = types
        .filter(([k]) => t[k] && (k !== 'multisig' || t[k]!.accounts > 0))
        .map(([k, n]) => `<div class="mini-row sub static"><span>${n}</span><span class="mk">${fmtInt(t[k]!.accounts)}</span><span></span><span></span><span></span><span></span></div>`);
      lines.splice(1, 0, ...typeRows);
    }
    if (g.name === 'Network' && s) {
      const tx = h.series.txns ? pointsOf(h.series.txns) : [];
      const sumLast = (n: number) => tx.slice(-n).reduce((a, p) => a + p.value, 0);
      const c = (n: number) => change('count', s.pq_txns.total, s.pq_txns.total - sumLast(n));
      lines.push(`<div class="mini-row static"><span>PQ transactions, all time</span><span class="mk">${esc(fmtCompact(s.pq_txns.total))}</span>${cell(c(1))}${cell(c(7))}${cell(c(30))}<span></span></div>`);
    }
    return `<div class="mini-group">${esc(g.name)}</div>${lines.join('')}`;
  }).join('');
  $('mini-table').innerHTML = head + rows;
  if (s) $('mini-round').textContent = `Round ${fmtInt(s.data_round)}`;

  $('mini-table').addEventListener('click', (e) => {
    const r = (e.target as Element).closest<HTMLElement>('[data-pick]');
    if (!r) return;
    pick = r.dataset.pick!;
    draw();
    $('mini-chart').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  range.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>('button[data-days]');
    if (!b) return;
    days = Number(b.dataset.days);
    draw();
  });
  let drawn = false;
  const show = () => {
    if (!isMini()) return;
    draw();
    drawn = true;
  };
  show();
  document.addEventListener('spqr:mini', () => (drawn ? draw() : show()));
  let w = window.innerWidth;
  window.addEventListener('resize', () => {
    if (isMini() && Math.abs(window.innerWidth - w) > 40) {
      w = window.innerWidth;
      draw();
    }
  });
}
