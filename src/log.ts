/** One line per event on stdout/stderr; systemd's journal adds timestamps, so do we for Docker/plain runs. */
type Fields = Record<string, string | number | boolean | null | undefined>;

function fmt(level: string, msg: string, fields?: Fields): string {
  const extra = fields
    ? Object.entries(fields)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v) : v}`)
        .join(' ')
    : '';
  return `${new Date().toISOString()} ${level} ${msg}${extra ? ' ' + extra : ''}`;
}

export const log = {
  info: (msg: string, f?: Fields) => console.log(fmt('INFO', msg, f)),
  warn: (msg: string, f?: Fields) => console.warn(fmt('WARN', msg, f)),
  error: (msg: string, f?: Fields) => console.error(fmt('ERROR', msg, f)),
};

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function fmtBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}kB`;
  return `${n}B`;
}

/** UTC day as YYYY-MM-DD. */
export function utcDay(ms: number = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function msUntilUtcMidnight(now: number = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now;
}
