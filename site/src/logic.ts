/** The site's small pure rules, kept apart so they can be tested without a page. */

export interface Point {
  day: string;
  value: number;
}

/** A trailing average over the last `n` points (days that have a value). */
export function smooth(pts: Point[], n = 7): Point[] {
  let sum = 0;
  return pts.map((p, i) => {
    sum += p.value;
    if (i >= n) sum -= pts[i - n]!.value;
    return { day: p.day, value: sum / Math.min(i + 1, n) };
  });
}

/** A daily series stored as a first day and one value a day (null for none), as day-value points. */
export function pointsOf(s: { from: string | null; values: (number | null)[] }): Point[] {
  if (!s.from) return [];
  const t0 = Date.parse(`${s.from}T00:00:00Z`);
  return s.values.flatMap((v, i) => (v === null ? [] : [{ day: new Date(t0 + i * 86_400_000).toISOString().slice(0, 10), value: v }]));
}

/** Page buttons to show: the first, the last and those next to the current one; null for a gap. */
export function pageNumbers(page: number, pages: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let i = 0; i < pages; i++) {
    if (i === 0 || i === pages - 1 || Math.abs(i - page) <= 1) out.push(i);
    else if (out[out.length - 1] !== null) out.push(null);
  }
  return out;
}

/** What a shared link carries: the Forum's figures, period, view and averaging, or one figure open over time. */
export interface ShareState {
  figures?: string[];
  days?: number;
  view?: 'together' | 'separate';
  smooth?: boolean;
  trend?: string;
}

const PERIODS = new Set([0, 30, 90]);

export function readState(search: string, known: (key: string) => boolean): ShareState {
  const q = new URLSearchParams(search);
  const st: ShareState = {};
  const f = q.get('f')?.split(',').filter(known);
  if (f?.length) st.figures = [...new Set(f)].slice(0, 6);
  const d = Number(q.get('d'));
  if (q.has('d') && PERIODS.has(d)) st.days = d;
  if (q.get('v') === 'sep') st.view = 'separate';
  else if (q.get('v') === 'tog') st.view = 'together';
  if (q.get('s') === '0') st.smooth = false;
  const t = q.get('trend');
  if (t && known(t)) st.trend = t;
  return st;
}

export function writeState(st: ShareState): string {
  const q = new URLSearchParams();
  if (st.trend) q.set('trend', st.trend);
  if (st.figures?.length) q.set('f', st.figures.join(','));
  if (st.days !== undefined) q.set('d', String(st.days));
  if (st.view) q.set('v', st.view === 'separate' ? 'sep' : 'tog');
  if (st.smooth === false) q.set('s', '0');
  const s = q.toString().replace(/%2C/g, ',');
  return s ? `?${s}` : '';
}

/** Each value as a percentage of the series' highest one (how figures in different units are compared on one axis). */
export function shareOfPeak(values: number[]): number[] {
  const peak = Math.max(...values);
  return peak > 0 ? values.map((v) => (100 * v) / peak) : values.map(() => 0);
}

/** A change: points for shares, a percentage for the rest; null when there is nothing to compare with. */
export function change(unit: 'count' | 'algo' | 'pct' | 'usd', now: number, then: number | undefined): { text: string; sign: number } | null {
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
