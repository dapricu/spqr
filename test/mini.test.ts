/** Mini mode's changes (site/src/logic.ts, used by site/src/mini.ts): points for shares, percentages for the rest, no sign when nothing moved. */
import { describe, expect, it } from 'vitest';
import { change } from '../site/src/logic.js';

describe('mini mode changes', () => {
  it('writes shares in points and the rest in percent', () => {
    expect(change('pct', 2.0, 2.29)).toEqual({ text: '\u22120.29', sign: -1 });
    expect(change('pct', 12, 2)).toEqual({ text: '+10.0', sign: 1 });
    expect(change('count', 6372, 6200)).toEqual({ text: '+2.8%', sign: 1 });
    expect(change('algo', 63.9e6, 32.3e6)).toEqual({ text: '+98%', sign: 1 });
  });
  it('says nothing moved when the change rounds to zero, and has no change without a past value', () => {
    expect(change('pct', 0.93, 0.931)).toEqual({ text: '0.00', sign: 0 });
    expect(change('count', 431, 431)).toEqual({ text: '0.0%', sign: 0 });
    expect(change('count', 5, 0)).toEqual({ text: 'new', sign: 1 });
    expect(change('count', 5, undefined)).toBeNull();
  });
});
