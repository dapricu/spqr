import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { badgeSvg, badgeWidth, writeBadges } from '../src/export/badges.js';

describe('badges', () => {
  it('say the current status, with a title for screen readers and a fixed text width', () => {
    const ready = badgeSvg('ready');
    expect(ready).toContain('<title>SPQR: quantum ready</title>');
    expect(ready).toContain('>QUANTUM READY</text>');
    expect(ready).toContain('textLength=');
    expect(badgeSvg('exposed')).toContain('>NOT READY</text>');
    expect(badgeWidth('exposed')).toBeLessThan(badgeWidth('ready'));
  });

  it('do not write "SPQR" beside the logo, whose plaque already says it (owner, 2026-12-13)', () => {
    expect(badgeSvg('ready', 'data:image/png;base64,AA==')).not.toMatch(/>SPQR<\/text>/);
  });

  it('are written once and only redrawn when the status changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aqr-badges-'));
    expect(await writeBadges(dir, [{ kind: 'token', id: 1, status: 'ready' }])).toBe(1);
    expect(await writeBadges(dir, [{ kind: 'token', id: 1, status: 'ready' }])).toBe(0);
    expect(await writeBadges(dir, [{ kind: 'token', id: 1, status: 'exposed' }])).toBe(1);
    expect(readFileSync(join(dir, 'badges', 'token-1.svg'), 'utf8')).toContain('NOT READY');
    expect(readFileSync(join(dir, 'badges', 'token-1.png')).subarray(1, 4).toString()).toBe('PNG');
  }, 30_000);
});
