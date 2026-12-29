/**
 * SPQR's charts, hand-made SVG with no library. Light on the page: one path per series (not one shape per bar), one
 * transparent layer that answers the pointer and the arrow keys, coordinates rounded to a tenth. Their own look: a
 * gold baseline, month names in small capitals, and the latest value on a small crimson plaque. Colours come from
 * CSS variables (light and dark), text always uses the text inks, and every chart has a table view beside it.
 */
import { esc, fmtCompact, fmtDay, fmtInt, fmtShortDay } from './format';
import { shareOfPeak } from './logic';

export interface Series {
  key: string;
  label: string;
  color: string; // CSS colour, e.g. var(--s-native)
}

const r = (n: number) => Math.round(n * 10) / 10;
const tooltip = () => document.getElementById('tooltip')!;

function showTooltip(html: string, x: number, y: number): void {
  const t = tooltip();
  // A modal dialog (the figure over time) sits in the top layer, above anything outside it, backdrop included:
  // while one is open the tooltip lives inside it, or it would be drawn behind and away from the cursor.
  const host = document.querySelector<HTMLDialogElement>('dialog[open]') ?? document.body;
  if (t.parentElement !== host) host.appendChild(t);
  t.innerHTML = html;
  t.hidden = false;
  const b = t.getBoundingClientRect();
  t.style.left = `${Math.min(window.innerWidth - b.width - 8, Math.max(8, x + 14))}px`;
  t.style.top = `${y - b.height - 12 < 8 ? y + 16 : y - b.height - 12}px`;
}

function hideTooltip(): void {
  tooltip().hidden = true;
}

function tooltipHtml(title: string, series: Series[], values: Record<string, number>, total: number | undefined, extra: string[] = [], fmt: (v: number) => string = fmtInt): string {
  const rows = series.length > 1
    ? [...series].reverse().map((s) => `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><span class="mono">${fmt(values[s.key] ?? 0)}</span></div>`).join('')
    : '';
  const tot = total === undefined ? '' : `<div class="row"><span>${series.length > 1 ? 'Total' : esc(series[0]?.label ?? '')}</span><span class="mono">${fmt(total)}</span></div>`;
  return `<b>${esc(title)}</b>${rows}${tot}${extra.map((e) => `<div class="row muted"><span>${esc(e)}</span></div>`).join('')}`;
}

/** Axis maximum that splits into `parts` round steps (1, 2, 2.5, 5 × 10^n), integers only. */
export function niceMax(v: number, parts = 4): number {
  if (v <= 0) return parts;
  const raw = v / parts;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) {
    const step = m * p;
    if (step >= raw && Number.isInteger(step)) return step * parts;
  }
  return Math.ceil(raw) * parts;
}

/** A round maximum for any positive value, fractions included (percentages under 1). */
function niceAny(v: number, parts: number): number {
  if (v >= parts) return niceMax(v, parts);
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v / parts));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p * parts >= v) return m * p * parts;
  return v;
}

export function legend(el: HTMLElement, series: Series[]): void {
  el.innerHTML = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('');
}

/** The latest value, on a crimson plaque at (x, y), kept inside the drawing. */
function plaque(text: string, x: number, y: number, W: number): string {
  const w = text.length * 6.8 + 14;
  const cx = Math.min(W - w / 2 - 1, Math.max(w / 2 + 1, x));
  return `<g class="plaque" transform="translate(${r(cx)} ${r(Math.max(10, y - 14))})"><rect x="${r(-w / 2)}" y="-10" width="${r(w)}" height="20" rx="3"/><text text-anchor="middle" y="4">${esc(text)}</text></g>`;
}

/** Month names along a daily x axis (and the first day), never closer than `gap`. */
function monthLabels(days: string[], x: (i: number) => number, y: number, gap = 44): string {
  const kept: number[] = [];
  days.forEach((d, i) => {
    if (i !== 0 && !d.endsWith('-01')) return;
    const prev = kept[kept.length - 1];
    if (prev === undefined || x(i) - x(prev) > (prev === 0 ? 80 : gap)) kept.push(i);
  });
  return kept.map((i) => `<text class="x" x="${r(x(i))}" y="${y}" text-anchor="${i === 0 ? 'start' : 'middle'}">${fmtShortDay(days[i]!, i === 0)}</text>`).join('');
}

/**
 * The pointer and the arrow keys over a chart with `n` slots: calls `show(i, x, y)` and `hide()`. One listener on the
 * whole drawing, whatever the number of bars or days.
 */
function track(svg: SVGSVGElement, n: number, slotAt: (svgX: number) => number, slotX: (i: number) => number, W: number, show: (i: number, x: number, y: number) => void, hide: () => void): void {
  let cur = n - 1;
  const at = (i: number, x: number, y: number) => show((cur = Math.max(0, Math.min(n - 1, i))), x, y);
  const fromPointer = (ev: PointerEvent) => {
    const b = svg.getBoundingClientRect();
    at(slotAt(((ev.clientX - b.left) / b.width) * W), ev.clientX, ev.clientY);
  };
  svg.addEventListener('pointermove', fromPointer);
  svg.addEventListener('pointerdown', fromPointer);
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const b = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, cur + (ev.key === 'ArrowRight' ? 1 : -1)));
    at(i, b.left + (slotX(i) / W) * b.width, b.top + b.height / 3);
  });
}

export interface AreaPoint {
  day: string;
  [key: string]: number | string;
}

export interface Marker {
  day: string;
  label: string;
}

/** Cumulative values by day, stacked, with a crosshair. */
export function stackedArea(el: HTMLElement, points: AreaPoint[], series: Series[], markers: Marker[]): void {
  const W = 720;
  const H = 260;
  const m = { l: 44, r: 12, t: 28, b: 26 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  if (points.length < 2) {
    el.innerHTML = '<p class="caveat">No data yet.</p>';
    return;
  }
  const totals = points.map((p) => series.reduce((n, s) => n + Number(p[s.key] ?? 0), 0));
  const ymax = niceMax(Math.max(...totals));
  const last = points.length - 1;
  const x = (i: number) => m.l + (iw * i) / last;
  const y = (v: number) => m.t + ih - (ih * v) / ymax;
  const base = points.map(() => 0);
  const layers = series.map((s) => {
    const lo = [...base];
    points.forEach((p, i) => (base[i] = base[i]! + Number(p[s.key] ?? 0)));
    const top = base.map((v, i) => `${r(x(i))},${r(y(v))}`);
    const bottom = lo.map((v, i) => `${r(x(i))},${r(y(v))}`).reverse();
    return { s, d: `M${top.join('L')}L${bottom.join('L')}Z`, edge: `M${top.join('L')}` };
  });
  const ticks = [0, 0.5, 1].map((f) => f * ymax);
  const idx = new Map(points.map((p, i) => [String(p.day), i]));
  const marks = markers
    .map((mk) => idx.get(mk.day))
    .map((i, k) => (i === undefined ? '' : `<g class="marker"><line x1="${r(x(i))}" x2="${r(x(i))}" y1="${m.t - 10}" y2="${m.t + ih}"/><text x="${r(x(i) + (x(i) > W - 160 ? -6 : 6))}" y="${m.t - 14 + k * 14}" text-anchor="${x(i) > W - 160 ? 'end' : 'start'}">${esc(markers[k]!.label)}</text></g>`))
    .join('');
  const desc = `Post-quantum accounts from ${fmtDay(String(points[0]!.day))} to ${fmtDay(String(points[last]!.day))}: ${series.map((s) => `${s.label} ${fmtInt(Number(points[last]![s.key] ?? 0))}`).join(', ')}`;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(desc)}" tabindex="0">
    <g class="grid">${ticks.slice(1).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${r(y(v))}" y2="${r(y(v))}"/>`).join('')}</g>
    ${layers.map((l) => `<path d="${l.d}" fill="${l.s.color}"/>`).join('')}
    <path class="seams" d="${layers.slice(0, -1).map((l) => l.edge).join('')}"/>
    <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
    ${marks}
    <g class="axis">${ticks.map((v) => `<text x="${m.l - 6}" y="${r(y(v) + 4)}" text-anchor="end">${fmtCompact(v)}</text>`).join('')}${monthLabels(points.map((p) => String(p.day)), x, H - 6)}</g>
    ${plaque(fmtInt(totals[last]!), x(last), y(totals[last]!), W)}
    <line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
  </svg>`;
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  track(
    svg,
    points.length,
    (sx) => Math.round(((sx - m.l) / iw) * last),
    x,
    W,
    (i, cx, cy) => {
      cross.setAttribute('x1', String(r(x(i))));
      cross.setAttribute('x2', String(r(x(i))));
      cross.setAttribute('visibility', 'visible');
      showTooltip(tooltipHtml(fmtDay(String(points[i]!.day)), series, Object.fromEntries(series.map((s) => [s.key, Number(points[i]![s.key] ?? 0)])), totals[i]), cx, cy);
    },
    () => {
      cross.setAttribute('visibility', 'hidden');
      hideTooltip();
    },
  );
}

export interface BarDatum {
  label: string; // tooltip title
  /** Extra tooltip lines (text, no colour). */
  extra?: string[];
  [key: string]: number | string | boolean | string[] | undefined;
}

/**
 * Stacked bars. Each series is one path holding all its segments; the bar under the pointer stays lit while a veil
 * dims the rest (the eye goes where the data is).
 */
export function stackedBars(
  el: HTMLElement,
  data: BarDatum[],
  series: Series[],
  axisLabels: [string, string],
  /** `format` replaces the plain numbers (percentages, say); `unit` is what the bars count. */
  opts: { width?: number; ariaLabel?: string; format?: (v: number) => string; unit?: string } = {},
): void {
  const W = opts.width ?? 340;
  const H = 260;
  const m = { l: 40, r: 6, t: 26, b: 26 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const axis = opts.format ?? fmtCompact;
  const totals = data.map((d) => series.reduce((n, s) => n + Number(d[s.key] ?? 0), 0));
  const ymax = opts.format ? niceAny(Math.max(0, ...totals), 2) : niceMax(Math.max(0, ...totals), 2);
  const slot = iw / Math.max(1, data.length);
  const bw = Math.min(28, Math.max(6, slot * 0.66));
  const y = (v: number) => m.t + ih - (ih * v) / ymax;
  const GAP = 2;
  const d: Record<string, string> = Object.fromEntries(series.map((s) => [s.key, '']));
  data.forEach((row, i) => {
    const x0 = r(m.l + i * slot + (slot - bw) / 2);
    const visible = series.filter((s) => Number(row[s.key] ?? 0) > 0);
    let acc = 0;
    visible.forEach((s, k) => {
      const v = Number(row[s.key]);
      const y1 = y(acc + v);
      const h = r(Math.max(1, y(acc) - y1 - (k > 0 ? GAP : 0)));
      acc += v;
      const yy = r(y1);
      if (k < visible.length - 1) d[s.key] += `M${x0} ${yy}h${r(bw)}v${h}h${r(-bw)}Z`;
      else {
        const c = Math.min(4, h, bw / 2);
        d[s.key] += `M${x0} ${r(yy + h)}V${r(yy + c)}Q${x0} ${yy} ${r(x0 + c)} ${yy}H${r(x0 + bw - c)}Q${r(x0 + bw)} ${yy} ${r(x0 + bw)} ${r(yy + c)}V${r(yy + h)}Z`;
      }
    });
  });
  const ticks = [0, 0.5, 1].map((f) => f * ymax);
  const lastI = data.length - 1;
  const slotX = (i: number) => m.l + i * slot + slot / 2;
  const end = totals.length ? plaque(axis(totals[lastI]!), slotX(lastI), y(totals[lastI]!), W) : '';
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(opts.ariaLabel ?? `Post-quantum transactions per week, last ${data.length} weeks`)}">
    <g class="grid">${ticks.slice(1).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${r(y(v))}" y2="${r(y(v))}"/>`).join('')}</g>
    ${series.map((s) => (d[s.key] ? `<path fill="${s.color}" d="${d[s.key]}"/>` : '')).join('')}
    <path class="veil" d=""/>
    <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
    <g class="axis">${ticks.map((v) => `<text x="${m.l - 6}" y="${r(y(v) + 4)}" text-anchor="end">${axis(v)}</text>`).join('')}
      <text class="x" x="${m.l}" y="${H - 6}">${esc(axisLabels[0])}</text><text class="x" x="${W - m.r}" y="${H - 6}" text-anchor="end">${esc(axisLabels[1])}</text></g>
    ${end}
  </svg>`;
  const svg = el.querySelector('svg')!;
  const veil = svg.querySelector<SVGPathElement>('.veil')!;
  const left = m.l, right = W - m.r, top = m.t - 18;
  track(
    svg,
    data.length,
    (sx) => Math.floor((sx - m.l) / slot),
    slotX,
    W,
    (i, cx, cy) => {
      const a = r(m.l + i * slot), b = r(m.l + (i + 1) * slot);
      veil.setAttribute('d', `M${left} ${top}H${a}V${m.t + ih}H${left}ZM${b} ${top}H${right}V${m.t + ih}H${b}Z`);
      const row = data[i]!;
      showTooltip(tooltipHtml(row.label, series, Object.fromEntries(series.map((s) => [s.key, Number(row[s.key] ?? 0)])), totals[i], row.extra, opts.format), cx, cy);
    },
    () => {
      veil.setAttribute('d', '');
      hideTooltip();
    },
  );
}

export function dataTable(el: HTMLElement, head: string[], rows: (string | number)[][]): void {
  el.innerHTML = `<div class="scroll"><table class="t"><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((row) => `<tr>${row.map((c, i) => (i === 0 ? `<th scope="row">${esc(String(c))}</th>` : `<td class="num">${typeof c === 'number' ? fmtInt(c) : esc(c)}</td>`)).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

export interface LinePoint {
  day: string;
  value: number;
}

/** One figure over time: a 2px line over a light wash, the latest value on a plaque, a crosshair. */
export function lineChart(el: HTMLElement, points: LinePoint[], opts: { label: string; color: string; format: (v: number) => string; height?: number; width?: number }): void {
  const W = opts.width ?? 720;
  const H = opts.height ?? 220;
  const m = { l: 52, r: 14, t: 30, b: 24 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  if (!points.length) {
    el.innerHTML = '<p class="caveat">No history yet.</p>';
    return;
  }
  if (points.length === 1) {
    // A figure recorded since today: its point on a week-wide axis, so there is something to see from day one.
    const p = points[0]!;
    const hi = niceAny(p.value, 2);
    const y = m.t + ih - (ih * p.value) / hi;
    const cx = W - m.r - 6;
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(`${opts.label}: ${opts.format(p.value)} on ${fmtDay(p.day)}, the first day recorded`)}">
      <g class="grid">${[hi / 2, hi].map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${r(m.t + ih - (ih * v) / hi)}" y2="${r(m.t + ih - (ih * v) / hi)}"/>`).join('')}</g>
      <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
      <line class="start" x1="${m.l}" x2="${r(cx)}" y1="${r(y)}" y2="${r(y)}"/>
      <g class="axis">${[0, hi / 2, hi].map((v) => `<text x="${m.l - 6}" y="${r(m.t + ih - (ih * v) / hi + 4)}" text-anchor="end">${esc(opts.format(v))}</text>`).join('')}
        <text class="x" x="${r(cx)}" y="${H - 6}" text-anchor="end">${esc(fmtShortDay(p.day, true))}</text>
        <text class="note" x="${m.l + 8}" y="${r(Math.max(m.t + 14, y - 10))}">Recorded from ${esc(fmtDay(p.day))}: one point a day from now on</text></g>
      <circle cx="${r(cx)}" cy="${r(y)}" r="5" fill="${opts.color}" stroke="var(--surface)" stroke-width="2"/>
      ${plaque(opts.format(p.value), cx, y, W)}
    </svg>`;
    return;
  }
  const vals = points.map((p) => p.value);
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  // From zero unless the values sit far from it, so small changes show without exaggerating them.
  const lo = min > max * 0.6 ? min - (max - min) * 0.25 : 0;
  // A round top when the axis starts at zero, so the ticks read 0, 25, 50 rather than 0, 39, 77.
  const hi = max === lo ? lo + 1 : lo === 0 ? niceAny(max, 2) : max + (max - lo) * 0.12;
  const last = points.length - 1;
  const x = (i: number) => m.l + (iw * i) / last;
  const y = (v: number) => m.t + ih - (ih * (v - lo)) / (hi - lo);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${r(x(i))},${r(y(p.value))}`).join('');
  const ticks = [lo, (lo + hi) / 2, hi];
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(`${opts.label} from ${fmtDay(points[0]!.day)} (${opts.format(points[0]!.value)}) to ${fmtDay(points[last]!.day)} (${opts.format(points[last]!.value)})`)}">
    <g class="grid">${ticks.slice(1).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${r(y(v))}" y2="${r(y(v))}"/>`).join('')}</g>
    <path d="${line}L${r(x(last))},${m.t + ih}L${m.l},${m.t + ih}Z" fill="${opts.color}" fill-opacity=".1"/>
    <path d="${line}" fill="none" stroke="${opts.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
    <g class="axis">${ticks.map((v) => `<text x="${m.l - 6}" y="${r(y(v) + 4)}" text-anchor="end">${esc(opts.format(v))}</text>`).join('')}${monthLabels(points.map((p) => p.day), x, H - 6)}</g>
    <circle cx="${r(x(last))}" cy="${r(y(points[last]!.value))}" r="4" fill="${opts.color}" stroke="var(--surface)" stroke-width="2"/>
    ${plaque(opts.format(points[last]!.value), x(last), y(points[last]!.value), W)}
    <line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
    <circle class="hover-dot" r="4" fill="${opts.color}" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>
  </svg>`;
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  const dot = svg.querySelector<SVGCircleElement>('.hover-dot')!;
  track(
    svg,
    points.length,
    (sx) => Math.round(((sx - m.l) / iw) * last),
    x,
    W,
    (i, cx, cy) => {
      const p = points[i]!;
      for (const k of ['x1', 'x2']) cross.setAttribute(k, String(r(x(i))));
      cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', String(r(x(i))));
      dot.setAttribute('cy', String(r(y(p.value))));
      dot.setAttribute('visibility', 'visible');
      showTooltip(`<b>${esc(fmtDay(p.day))}</b><div class="row"><span>${esc(opts.label)}</span><span class="mono">${esc(opts.format(p.value))}</span></div>`, cx, cy);
    },
    () => {
      cross.setAttribute('visibility', 'hidden');
      dot.setAttribute('visibility', 'hidden');
      hideTooltip();
    },
  );
}

/** A tiny line of the last values, for a tile: one path, stretched to its box, no axes. */
export function sparkline(values: number[]): string {
  if (values.length < 2) return '';
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const n = values.length - 1;
  const pts = values.map((v, i) => `${r((100 * i) / n)},${r(30 - (26 * (v - min)) / span)}`);
  return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path class="spark-area" d="M${pts.join('L')}L100,32L0,32Z"/><path class="spark-line" d="M${pts.join('L')}"/></svg>`;
}

export interface MultiSeries {
  key: string;
  label: string;
  color: string;
  points: LinePoint[];
  /** How a value of this series is written (tooltip and table). */
  format: (v: number) => string;
}

/**
 * Several figures on one chart, never on two axes. When they share a unit they are drawn on its scale; otherwise each
 * is drawn as a share of its own highest value in the period, which compares their shapes, while the tooltip still
 * gives the real values. Up to four lines are named at their ends.
 */
export function multiLineChart(el: HTMLElement, series: MultiSeries[], opts: { shared: boolean; axisFormat: (v: number) => string; width?: number; height?: number }): void {
  const W = opts.width ?? 720;
  const H = opts.height ?? 300;
  const named = series.length <= 4 && W >= 600;
  const m = { l: 56, r: named ? 150 : 16, t: 24, b: 26 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const withData = series.filter((s) => s.points.length);
  if (!withData.length) {
    el.innerHTML = '<p class="caveat">Pick at least one figure above.</p>';
    return;
  }
  const t = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  const t0 = Math.min(...withData.map((s) => t(s.points[0]!.day)));
  const t1 = Math.max(...withData.map((s) => t(s.points[s.points.length - 1]!.day)));
  const n = Math.max(1, t1 - t0);
  const x = (d: string) => m.l + (iw * (t(d) - t0)) / n;
  // Each series' values on the drawing: as they are, or as a share of its own peak (src/logic.ts, tested).
  const scaled = new Map(withData.map((s) => {
    const vals = s.points.map((p) => p.value);
    return [s.key, new Map(s.points.map((p, i) => [p.day, (opts.shared ? vals : shareOfPeak(vals))[i]!]))];
  }));
  const norm = (s: MultiSeries, day: string) => scaled.get(s.key)!.get(day)!;
  const hi = opts.shared ? niceAny(Math.max(...withData.flatMap((s) => s.points.map((p) => p.value))), 2) : 100;
  const y = (v: number) => m.t + ih - (ih * v) / hi;
  const lines = withData.map((s) => {
    let d = '';
    let prev = -2;
    for (const p of s.points) {
      const i = t(p.day);
      d += `${i === prev + 1 ? 'L' : 'M'}${r(x(p.day))},${r(y(norm(s, p.day)))}`;
      prev = i;
    }
    const last = s.points[s.points.length - 1]!;
    // The end dot also shows a figure recorded for a single day, which has no line yet.
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${r(x(last.day))}" cy="${r(y(norm(s, last.day)))}" r="3.5" fill="${s.color}" stroke="var(--surface)" stroke-width="1.5"/>`;
  });
  // End labels, pushed apart so they never overlap.
  let labels = '';
  if (named) {
    const ends = withData
      .map((s) => ({ s, y: y(norm(s, s.points[s.points.length - 1]!.day)) }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) ends[i]!.y = Math.max(ends[i]!.y, ends[i - 1]!.y + 15);
    labels = ends
      .map((e) => `<g class="end-label" transform="translate(${W - m.r + 8} ${r(e.y)})"><line x2="12" stroke="${e.s.color}" stroke-width="3" stroke-linecap="round"/><text x="17" y="4">${esc(e.s.label)}</text></g>`)
      .join('');
  }
  const days: string[] = [];
  for (let i = 0; i <= n; i++) days.push(new Date((t0 + i) * 86_400_000).toISOString().slice(0, 10));
  const ticks = [0, hi / 2, hi];
  const byDay = new Map(withData.map((s) => [s.key, new Map(s.points.map((p) => [p.day, p.value]))]));
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(`${withData.map((s) => s.label).join(', ')}, ${fmtDay(days[0]!)} to ${fmtDay(days[n]!)}`)}">
    <g class="grid">${ticks.slice(1).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${r(y(v))}" y2="${r(y(v))}"/>`).join('')}</g>
    ${lines.join('')}
    <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>
    <g class="axis">${ticks.map((v) => `<text x="${m.l - 6}" y="${r(y(v) + 4)}" text-anchor="end">${esc(opts.shared ? opts.axisFormat(v) : `${Math.round(v)}%`)}</text>`).join('')}${monthLabels(days, (i) => m.l + (iw * i) / n, H - 6)}</g>
    ${labels}
    <line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
  </svg>`;
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  const slotX = (i: number) => m.l + (iw * i) / n;
  track(
    svg,
    days.length,
    (sx) => Math.round(((sx - m.l) / iw) * n),
    slotX,
    W,
    (i, cx, cy) => {
      const day = days[i]!;
      for (const k of ['x1', 'x2']) cross.setAttribute(k, String(r(slotX(i))));
      cross.setAttribute('visibility', 'visible');
      const rows = withData
        .map((s) => ({ s, v: byDay.get(s.key)!.get(day) }))
        .filter((x): x is { s: MultiSeries; v: number } => x.v !== undefined)
        .sort((a, b) => norm(b.s, day) - norm(a.s, day))
        .map(({ s, v }) => `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><span class="mono">${esc(s.format(v))}</span></div>`)
        .join('');
      showTooltip(`<b>${esc(fmtDay(day))}</b>${rows || '<div class="row muted"><span>No data that day</span></div>'}`, cx, cy);
    },
    () => {
      cross.setAttribute('visibility', 'hidden');
      hideTooltip();
    },
  );
}

/**
 * The same figures one under another, each on its own scale, with one crosshair across all of them: the honest way to
 * compare figures in different units.
 */
export function smallMultiples(el: HTMLElement, series: MultiSeries[], opts: { width?: number; panel?: number } = {}): void {
  const W = opts.width ?? 900;
  const PH = opts.panel ?? 92;
  const GAP = 26;
  const m = { l: 56, r: 16, t: 26, b: 26 };
  const withData = series.filter((s) => s.points.length);
  if (!withData.length) {
    el.innerHTML = '<p class="caveat">Pick at least one figure above.</p>';
    return;
  }
  const iw = W - m.l - m.r;
  const H = m.t + withData.length * (PH + GAP) - GAP + m.b;
  const t = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  const t0 = Math.min(...withData.map((s) => t(s.points[0]!.day)));
  const n = Math.max(1, Math.max(...withData.map((s) => t(s.points[s.points.length - 1]!.day))) - t0);
  const x = (d: string) => m.l + (iw * (t(d) - t0)) / n;
  const panels = withData.map((s, k) => {
    const top = m.t + k * (PH + GAP);
    const vals = s.points.map((p) => p.value);
    const hi = niceAny(Math.max(...vals), 2);
    const y = (v: number) => top + PH - (PH * v) / hi;
    let d = '';
    let prev = -2;
    for (const p of s.points) {
      const i = t(p.day);
      d += `${i === prev + 1 ? 'L' : 'M'}${r(x(p.day))},${r(y(p.value))}`;
      prev = i;
    }
    const last = s.points[s.points.length - 1]!;
    return `<g class="panel">
      <text class="panel-name" x="${m.l}" y="${top - 8}">${esc(s.label)}</text>
      <text class="panel-last" x="${W - m.r}" y="${top - 8}" text-anchor="end">${esc(s.format(last.value))}</text>
      <line class="grid-line" x1="${m.l}" x2="${W - m.r}" y1="${r(y(hi))}" y2="${r(y(hi))}"/>
      <path d="${d}L${r(x(last.day))},${top + PH}L${r(x(s.points[0]!.day))},${top + PH}Z" fill="${s.color}" fill-opacity=".1"/>
      <path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${r(x(last.day))}" cy="${r(y(last.value))}" r="3.5" fill="${s.color}" stroke="var(--surface)" stroke-width="1.5"/>
      <line class="base" x1="${m.l}" x2="${W - m.r}" y1="${top + PH}" y2="${top + PH}"/>
      <g class="axis"><text x="${m.l - 6}" y="${r(y(hi) + 4)}" text-anchor="end">${esc(s.format(hi))}</text><text x="${m.l - 6}" y="${top + PH + 4}" text-anchor="end">0</text></g>
    </g>`;
  });
  const days: string[] = [];
  for (let i = 0; i <= n; i++) days.push(new Date((t0 + i) * 86_400_000).toISOString().slice(0, 10));
  const byDay = new Map(withData.map((s) => [s.key, new Map(s.points.map((p) => [p.day, p.value]))]));
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(`${withData.map((s) => s.label).join(', ')}, each on its own scale, ${fmtDay(days[0]!)} to ${fmtDay(days[n]!)}`)}">
    ${panels.join('')}
    <g class="axis">${monthLabels(days, (i) => m.l + (iw * i) / n, H - 6)}</g>
    <line class="crosshair" x1="0" x2="0" y1="${m.t - 4}" y2="${H - m.b}" visibility="hidden"/>
  </svg>`;
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  const slotX = (i: number) => m.l + (iw * i) / n;
  track(
    svg,
    days.length,
    (sx) => Math.round(((sx - m.l) / iw) * n),
    slotX,
    W,
    (i, cx, cy) => {
      for (const k of ['x1', 'x2']) cross.setAttribute(k, String(r(slotX(i))));
      cross.setAttribute('visibility', 'visible');
      const rows = withData
        .map((s) => {
          const v = byDay.get(s.key)!.get(days[i]!);
          return v === undefined ? '' : `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><span class="mono">${esc(s.format(v))}</span></div>`;
        })
        .join('');
      showTooltip(`<b>${esc(fmtDay(days[i]!))}</b>${rows || '<div class="row muted"><span>No data that day</span></div>'}`, cx, cy);
    },
    () => {
      cross.setAttribute('visibility', 'hidden');
      hideTooltip();
    },
  );
}
