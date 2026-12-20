import { describe, expect, it } from 'vitest';
import { fmtCompact } from '../site/src/format.js';

describe('fmtCompact', () => {
  it('keeps the zeros of whole numbers and drops them only after a decimal point', () => {
    expect(fmtCompact(929_616)).toBe('930k');
    expect(fmtCompact(519_898)).toBe('520k');
    expect(fmtCompact(100_000)).toBe('100k');
    expect(fmtCompact(200_000_000)).toBe('200M');
    expect(fmtCompact(1_500_000)).toBe('1.5M');
    expect(fmtCompact(10_000_000)).toBe('10M');
    expect(fmtCompact(59_400_000)).toBe('59.4M');
    expect(fmtCompact(1_357_143)).toBe('1.36M');
    expect(fmtCompact(20_000)).toBe('20k');
    expect(fmtCompact(9_999)).toBe('9,999');
  });
});
