/**
 * Two small hand-made SVG charts (no chart library): a stacked area of
 * cumulative Falcon accounts with a crosshair tooltip, and stacked weekly bars
 * with a per-bar tooltip. Colours come from CSS variables (validated palettes
 * for light and dark), text always uses text inks, and each chart has a table.
 */
import { esc, fmtInt, fmtCompact, fmtDay, fmtShortDay } from './format';

export interface Series {
  key: string;
  label: string;
  color: string; // CSS colour, e.g. var(--s-native)
}

const tooltip = () => document.getElementById('tooltip')!;

function showTooltip(html: string, x: number, y: number): void {
  const t = tooltip();
  t.innerHTML = html;
  t.hidden = false;
  const r = t.getBoundingClientRect();
  const left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14));
  const top = y - r.height - 12 < 8 ? y + 16 : y - r.height - 12;
  t.style.left = `${left}px`;
  t.style.top = `${top}px`;
}

function hideTooltip(): void {
  tooltip().hidden = true;
}

function tooltipHtml(title: string, series: Series[], values: Record<string, number>, total?: number, extra: string[] = []): string {
  const rows = [...series]
    .reverse() // same order as the stack, top first
    .map((s) => `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><span class="mono">${fmtInt(values[s.key] ?? 0)}</span></div>`)
    .join('');
  const tot = total === undefined ? '' : `<div class="row"><span>Total</span><span class="mono">${fmtInt(total)}</span></div>`;
  const more = extra.map((e) => `<div class="row muted"><span>${esc(e)}</span></div>`).join('');
  return `<b>${esc(title)}</b>${rows}${tot}${more}`;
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

export function legend(el: HTMLElement, series: Series[]): void {
  el.innerHTML = series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('');
}

export interface AreaPoint {
  day: string;
  [key: string]: number | string;
}

export interface Marker {
  day: string;
  label: string;
}

export function stackedArea(el: HTMLElement, points: AreaPoint[], series: Series[], markers: Marker[]): void {
  const W = 720;
  const H = 260;
  const m = { l: 44, r: 12, t: 28, b: 26 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  if (points.length < 2) {
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="No data yet"><text class="empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">No data yet</text></svg>`;
    return;
  }
  const totals = points.map((p) => series.reduce((n, s) => n + Number(p[s.key] ?? 0), 0));
  const ymax = niceMax(Math.max(...totals));
  const x = (i: number) => m.l + (iw * i) / (points.length - 1);
  const y = (v: number) => m.t + ih - (ih * v) / ymax;

  // stacked layers
  const base = points.map(() => 0);
  const layers = series.map((s) => {
    const lo = [...base];
    points.forEach((p, i) => (base[i] = base[i]! + Number(p[s.key] ?? 0)));
    const hi = [...base];
    const top = hi.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
    const bottom = lo.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).reverse();
    return { s, d: `M${top.join(' L')} L${bottom.join(' L')} Z`, edge: `M${top.join(' L')}` };
  });

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * ymax);
  const grid = ticks
    .map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`)
    .join('');
  const yLabels = ticks
    .map((v) => `<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtCompact(v)}</text>`)
    .join('');
  // month labels on the 1st of each month (plus the first day)
  const kept: { p: AreaPoint; i: number }[] = [];
  for (const c of points.map((p, i) => ({ p, i })).filter(({ p, i }) => i === 0 || String(p.day).endsWith('-01'))) {
    const prev = kept[kept.length - 1];
    if (!prev || x(c.i) - x(prev.i) > (prev.i === 0 ? 80 : 44)) kept.push(c);
  }
  const xLabels = kept
    .map(({ p, i }) => `<text x="${x(i)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : 'middle'}">${fmtShortDay(String(p.day), i === 0)}</text>`)
    .join('');
  const idxOf = (day: string) => points.findIndex((p) => p.day === day);
  const marks = markers
    .map((mk) => ({ mk, i: idxOf(mk.day) }))
    .filter(({ i }) => i >= 0)
    .map(({ mk, i }, k) => {
      const anchor = x(i) > W - 160 ? 'end' : 'start';
      const dx = anchor === 'end' ? -6 : 6;
      return `<g class="marker"><line x1="${x(i)}" x2="${x(i)}" y1="${m.t - 10}" y2="${m.t + ih}"/><text x="${x(i) + dx}" y="${m.t - 14 + k * 14}" text-anchor="${anchor}">${esc(mk.label)}</text></g>`;
    })
    .join('');

  const last = points.length - 1;
  const desc = `Cumulative Falcon accounts from ${fmtDay(String(points[0]!.day))} to ${fmtDay(String(points[last]!.day))}: ` +
    series.map((s) => `${s.label} ${fmtInt(Number(points[last]![s.key] ?? 0))}`).join(', ');

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(desc)}" tabindex="0">
    <g class="grid">${grid}</g>
    ${layers.map((l) => `<path d="${l.d}" fill="${l.s.color}"/>`).join('')}
    ${layers.slice(0, -1).map((l) => `<path d="${l.edge}" fill="none" stroke="var(--surface)" stroke-width="2"/>`).join('')}
    ${marks}
    <g class="axis">${yLabels}${xLabels}</g>
    <line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
    <rect class="hit" x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent"/>
  </svg>`;

  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  let cur = last;
  const show = (i: number, cx: number, cy: number) => {
    cur = Math.max(0, Math.min(last, i));
    const p = points[cur]!;
    cross.setAttribute('x1', String(x(cur)));
    cross.setAttribute('x2', String(x(cur)));
    cross.setAttribute('visibility', 'visible');
    const vals = Object.fromEntries(series.map((s) => [s.key, Number(p[s.key] ?? 0)]));
    showTooltip(tooltipHtml(fmtDay(String(p.day)), series, vals, totals[cur]), cx, cy);
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    hideTooltip();
  };
  const fromPointer = (ev: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    const sx = ((ev.clientX - r.left) / r.width) * W;
    show(Math.round(((sx - m.l) / iw) * last), ev.clientX, ev.clientY);
  };
  svg.addEventListener('pointermove', fromPointer);
  svg.addEventListener('pointerdown', fromPointer);
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const r = svg.getBoundingClientRect();
    const i = cur + (ev.key === 'ArrowRight' ? 1 : -1);
    const clamped = Math.max(0, Math.min(last, i));
    show(clamped, r.left + (x(clamped) / W) * r.width, r.top + r.height / 3);
  });
}

export interface BarDatum {
  label: string; // tooltip title
  /** Extra tooltip lines (text, no colour). */
  extra?: string[];
  [key: string]: number | string | boolean | string[] | undefined;
}

export function stackedBars(
  el: HTMLElement,
  data: BarDatum[],
  series: Series[],
  axisLabels: [string, string],
  opts: { width?: number; ariaLabel?: string } = {},
): void {
  const W = opts.width ?? 340;
  const H = 260;
  const m = { l: 40, r: 6, t: 22, b: 26 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const totals = data.map((d) => series.reduce((n, s) => n + Number(d[s.key] ?? 0), 0));
  const ymax = niceMax(Math.max(0, ...totals), 2);
  const slot = iw / Math.max(1, data.length);
  const bw = Math.max(6, slot * 0.66);
  const y = (v: number) => m.t + ih - (ih * v) / ymax;
  const GAP = 2;

  const bars = data
    .map((d, i) => {
      const x0 = m.l + i * slot + (slot - bw) / 2;
      let acc = 0;
      const visible = series.filter((s) => Number(d[s.key] ?? 0) > 0);
      const segs = visible
        .map((s, k) => {
          const v = Number(d[s.key]);
          const y1 = y(acc + v);
          const y0 = y(acc);
          acc += v;
          const isTop = k === visible.length - 1;
          const h = Math.max(1, y0 - y1 - (k > 0 ? GAP : 0));
          const yy = y1;
          if (!isTop) return `<rect x="${x0}" y="${yy}" width="${bw}" height="${h}" fill="${s.color}"/>`;
          const r = Math.min(4, h, bw / 2);
          return `<path d="M${x0},${yy + h} V${yy + r} Q${x0},${yy} ${x0 + r},${yy} H${x0 + bw - r} Q${x0 + bw},${yy} ${x0 + bw},${yy + r} V${yy + h} Z" fill="${s.color}"/>`;
        })
        .join('');
      return `<rect class="bar-hit" data-i="${i}" x="${m.l + i * slot}" y="${m.t}" width="${slot}" height="${ih}" tabindex="0" aria-label="${esc(`${d.label}: ${fmtInt(totals[i]!)} transactions`)}"/><g>${segs}</g>`;
    })
    .join('');

  const ticks = [0, 0.5, 1].map((f) => f * ymax);
  const grid = ticks.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`).join('');
  const yLabels = ticks.map((v) => `<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtCompact(v)}</text>`).join('');
  const lastI = data.length - 1;
  const lastX = m.l + lastI * slot + slot / 2;
  const lastLabel = totals.length ? `<text x="${lastX}" y="${y(totals[lastI]!) - 6}" text-anchor="middle">${fmtCompact(totals[lastI]!)}</text>` : '';

  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.ariaLabel ?? `Post-quantum transactions per week, last ${data.length} weeks`)}">
    <g class="grid">${grid}</g>
    ${bars}
    <g class="axis">${yLabels}${lastLabel}
      <text x="${m.l}" y="${H - 6}">${esc(axisLabels[0])}</text>
      <text x="${W - m.r}" y="${H - 6}" text-anchor="end">${esc(axisLabels[1])}</text>
    </g>
  </svg>`;

  el.querySelectorAll<SVGRectElement>('.bar-hit').forEach((hit) => {
    const i = Number(hit.dataset.i);
    const d = data[i]!;
    const vals = Object.fromEntries(series.map((s) => [s.key, Number(d[s.key] ?? 0)]));
    const html = tooltipHtml(d.label, series, vals, totals[i], d.extra);
    hit.addEventListener('pointermove', (ev) => showTooltip(html, ev.clientX, ev.clientY));
    hit.addEventListener('pointerdown', (ev) => showTooltip(html, ev.clientX, ev.clientY));
    hit.addEventListener('pointerleave', hideTooltip);
    hit.addEventListener('focus', () => {
      const r = hit.getBoundingClientRect();
      showTooltip(html, r.left + r.width / 2, r.top + r.height / 3);
    });
    hit.addEventListener('blur', hideTooltip);
  });
}

export function dataTable(el: HTMLElement, head: string[], rows: (string | number)[][]): void {
  el.innerHTML = `<div class="scroll"><table class="t"><thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c, i) => (i === 0 ? `<th scope="row">${esc(String(c))}</th>` : `<td class="num">${typeof c === 'number' ? fmtInt(c) : esc(c)}</td>`)).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

export interface LinePoint {
  day: string;
  value: number;
}

/**
 * One series over time: a 2px line with a light area under it, a crosshair and
 * tooltip, keyboard arrows. With fewer than two points it says when the history
 * starts instead of drawing a lone dot.
 */
export function lineChart(el: HTMLElement, points: LinePoint[], opts: { label: string; color: string; format: (v: number) => string; height?: number }): void {
  const W = 720;
  const H = opts.height ?? 160;
  const m = { l: 52, r: 12, t: 12, b: 24 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  if (points.length < 2) {
    const first = points[0];
    const msg = first ? `History starts ${fmtDay(first.day)} (${opts.format(first.value)}); the line grows one point a day.` : 'No history yet.';
    el.innerHTML = `<p class="caveat">${esc(msg)}</p>`;
    return;
  }
  const max = Math.max(...points.map((p) => p.value));
  const min = Math.min(...points.map((p) => p.value));
  // Start the axis at zero unless the values are far from it, so small changes stay visible but honest.
  const lo = min > max * 0.5 ? min * 0.9 : 0;
  const hi = max === lo ? lo + 1 : max + (max - lo) * 0.1;
  const x = (i: number) => m.l + (iw * i) / (points.length - 1);
  const y = (v: number) => m.t + ih - (ih * (v - lo)) / (hi - lo);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  const area = `${path} L${x(points.length - 1).toFixed(1)},${m.t + ih} L${m.l},${m.t + ih} Z`;
  const ticks = [lo, (lo + hi) / 2, hi];
  const last = points.length - 1;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" tabindex="0" aria-label="${esc(`${opts.label} from ${fmtDay(points[0]!.day)} (${opts.format(points[0]!.value)}) to ${fmtDay(points[last]!.day)} (${opts.format(points[last]!.value)})`)}">
    <g class="grid">${ticks.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>`).join('')}</g>
    <path d="${area}" fill="${opts.color}" fill-opacity="0.12"/>
    <path d="${path}" fill="none" stroke="${opts.color}" stroke-width="2" stroke-linejoin="round"/>
    <circle cx="${x(last)}" cy="${y(points[last]!.value)}" r="4" fill="${opts.color}" stroke="var(--surface)" stroke-width="2"/>
    <g class="axis">
      ${ticks.map((v) => `<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${esc(opts.format(v))}</text>`).join('')}
      <text x="${m.l}" y="${H - 6}">${esc(fmtShortDay(points[0]!.day, true))}</text>
      <text x="${W - m.r}" y="${H - 6}" text-anchor="end">${esc(fmtShortDay(points[last]!.day, true))}</text>
    </g>
    <line class="crosshair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>
    <circle class="hover-dot" r="4" fill="${opts.color}" stroke="var(--surface)" stroke-width="2" visibility="hidden"/>
  </svg>`;
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.crosshair')!;
  const dot = svg.querySelector<SVGCircleElement>('.hover-dot')!;
  let cur = last;
  const show = (i: number, cx: number, cy: number) => {
    cur = Math.max(0, Math.min(last, i));
    const p = points[cur]!;
    for (const [k, v] of [['x1', x(cur)], ['x2', x(cur)]] as const) cross.setAttribute(k, String(v));
    cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', String(x(cur)));
    dot.setAttribute('cy', String(y(p.value)));
    dot.setAttribute('visibility', 'visible');
    showTooltip(`<b>${esc(fmtDay(p.day))}</b><div class="row"><span>${esc(opts.label)}</span><span class="mono">${esc(opts.format(p.value))}</span></div>`, cx, cy);
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    hideTooltip();
  };
  const fromPointer = (ev: PointerEvent) => {
    const r = svg.getBoundingClientRect();
    show(Math.round(((((ev.clientX - r.left) / r.width) * W - m.l) / iw) * last), ev.clientX, ev.clientY);
  };
  svg.addEventListener('pointermove', fromPointer);
  svg.addEventListener('pointerdown', fromPointer);
  svg.addEventListener('pointerleave', hide);
  svg.addEventListener('blur', hide);
  svg.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(last, cur + (ev.key === 'ArrowRight' ? 1 : -1)));
    show(i, r.left + (x(i) / W) * r.width, r.top + r.height / 3);
  });
}
