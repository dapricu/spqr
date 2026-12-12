/** Inclusive round ranges, kept sorted and merged. Pure, for gap tracking. */
export interface Range {
  start: number;
  end: number;
}

export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.filter((r) => r.end >= r.start).sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** Parts of [from, to] not covered by `covered` (merged), oldest first. */
export function gaps(covered: Range[], from: number, to: number): Range[] {
  const out: Range[] = [];
  let cursor = from;
  for (const r of mergeRanges(covered)) {
    if (r.end < cursor) continue;
    if (r.start > to) break;
    if (r.start > cursor) out.push({ start: cursor, end: Math.min(r.start - 1, to) });
    cursor = Math.max(cursor, r.end + 1);
    if (cursor > to) break;
  }
  if (cursor <= to) out.push({ start: cursor, end: to });
  return out;
}

export function coveredCount(covered: Range[], from: number, to: number): number {
  let n = 0;
  for (const r of mergeRanges(covered)) {
    const s = Math.max(r.start, from);
    const e = Math.min(r.end, to);
    if (e >= s) n += e - s + 1;
  }
  return n;
}
