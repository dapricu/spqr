const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const fmtInt = (n: number) => int.format(n);

/** 3,412 · 41.2k · 2.71M · 1.2B */
export function fmtCompact(n: number): string {
  const a = Math.abs(n);
  // Trailing zeros are dropped only after a decimal point: 930 stays 930 (it once read 93), 1.50 becomes 1.5.
  const f = (v: number, s: string) => `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}`.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + s;
  if (a >= 1e9) return f(n / 1e9, 'B');
  if (a >= 1e6) return f(n / 1e6, 'M');
  if (a >= 1e4) return f(n / 1e3, 'k');
  return fmtInt(n);
}

export const algos = (micro: number) => micro / 1e6;

export function fmtPct(p: number | null): string {
  if (p === null || !Number.isFinite(p)) return '–';
  if (p === 0) return '0%';
  if (p < 0.01) return '<0.01%';
  return `${p < 1 ? p.toFixed(2) : p < 10 ? p.toFixed(1) : p.toFixed(0)}%`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]} ${y}`;
}
export function fmtShortDay(day: string, withDay: boolean): string {
  const [, m, d] = day.split('-').map(Number);
  return withDay ? `${d} ${MONTHS[(m ?? 1) - 1]}` : MONTHS[(m ?? 1) - 1]!;
}

export function fmtAgo(iso: string, now = Date.now()): string {
  const mins = Math.round((now - Date.parse(iso)) / 60_000);
  if (mins < 2) return 'just now';
  if (mins < 120) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

export function fmtEta(hours: number | null): string {
  if (hours === null) return 'estimating';
  if (hours < 1) return 'under an hour';
  if (hours < 48) return `about ${Math.round(hours)} h`;
  return `about ${Math.round(hours / 24)} days`;
}
