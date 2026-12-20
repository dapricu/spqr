/**
 * Live badges: one small image per tracked token and NFT collection, showing its current status, for projects
 * to put on their own site, README or profile. Redrawn with each export, so a badge always tells the truth: if a
 * project stops being Ready, its badge says so.
 *
 *   data/badges/token-<asa>.svg|png        data/badges/collection-<statto id>.svg|png
 *
 * The SVG has the logo inside it (a data: URI, so it works as an <img> anywhere) and fixes each text's width
 * (textLength), so the layout holds with or without the site's fonts. The PNG (2x) is drawn from the same SVG
 * with those fonts, and only when the SVG changes.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { AssetStatus } from '../roles.js';
import { fonts } from './og.js';

export type BadgeKind = 'token' | 'collection';

export const BADGE_LABEL: Record<AssetStatus, { text: string; alt: string; bg: string }> = {
  ready: { text: 'QUANTUM READY', alt: 'quantum ready', bg: '#24502C' },
  partial: { text: 'PARTLY READY', alt: 'partly ready', bg: '#6B4A0B' },
  exposed: { text: 'NOT READY', alt: 'not ready', bg: '#7A1616' },
  check_contract: { text: 'UNDER REVIEW', alt: 'under review', bg: '#2B3B5E' },
  unknown: { text: 'NOT CHECKED', alt: 'not checked yet', bg: '#5E5548' },
};

// The logo (falcon on the SPQR plaque) carries the name, so the badge does not write "SPQR" again: logo, then
// the status.
export const BADGE_H = 44;
const SEG_X = 48;
const CHAR_W = 9.4; // Cinzel caps at 13 px with 1 px tracking

export function badgeWidth(status: AssetStatus): number {
  return Math.round(SEG_X + BADGE_LABEL[status].text.length * CHAR_W + 28 + 5);
}

export function badgeSvg(status: AssetStatus, logo?: string): string {
  const l = BADGE_LABEL[status];
  const w = badgeWidth(status);
  const H = BADGE_H;
  const textW = Math.round(l.text.length * CHAR_W);
  const segW = w - SEG_X - 5;
  const mark = logo
    ? `<image href="${logo}" x="7" y="3" width="35" height="38"/>`
    : `<circle cx="24" cy="22" r="15" fill="#8B1E1E"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${H}" viewBox="0 0 ${w} ${H}" role="img" aria-label="SPQR: ${l.alt}">
<title>SPQR: ${l.alt}</title>
<rect x="0.75" y="0.75" width="${w - 1.5}" height="${H - 1.5}" rx="6" fill="#F4EEE2" stroke="#A67C1E" stroke-width="1.5"/>
${mark}
<rect x="${SEG_X}" y="5" width="${segW}" height="${H - 10}" rx="4" fill="${l.bg}"/>
<text x="${SEG_X + segW / 2}" y="27" text-anchor="middle" textLength="${textW}" lengthAdjust="spacingAndGlyphs" font-family="Cinzel, Georgia, 'Times New Roman', serif" font-weight="700" font-size="13" fill="#F4EEE2">${l.text}</text>
</svg>
`;
}

/** The falcon on the SPQR plaque (config/brand-logo-small.png, 93x102, ~4 KB, about 3x its size here) as a data: URI. */
export function badgeLogo(logoPng: Buffer): string {
  return `data:image/png;base64,${logoPng.toString('base64')}`;
}

export interface BadgeItem {
  kind: BadgeKind;
  id: number;
  status: AssetStatus;
}

/** Write every badge whose image changed; returns how many were (re)drawn. */
export async function writeBadges(outDir: string, items: BadgeItem[], logo?: string): Promise<number> {
  const dir = join(outDir, 'badges');
  mkdirSync(dir, { recursive: true });
  const fontFiles = await fonts();
  let drawn = 0;
  for (const it of items) {
    const base = join(dir, `${it.kind}-${it.id}`);
    const svg = badgeSvg(it.status, logo);
    const same = existsSync(`${base}.svg`) && existsSync(`${base}.png`) && readFileSync(`${base}.svg`, 'utf8') === svg;
    if (same) continue;
    const png = new Resvg(svg, {
      font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Cinzel' },
      fitTo: { mode: 'width', value: badgeWidth(it.status) * 2 },
    })
      .render()
      .asPng();
    writeFileSync(`${base}.png.tmp`, png);
    renameSync(`${base}.png.tmp`, `${base}.png`);
    writeFileSync(`${base}.svg.tmp`, svg);
    renameSync(`${base}.svg.tmp`, `${base}.svg`);
    drawn++;
  }
  // The badges of what SPQR no longer tracks (a collection out of the top 1000, a token Pact dropped) go too.
  const keep = new Set(items.map((it) => `${it.kind}-${it.id}`));
  for (const f of readdirSync(dir)) {
    const m = /^((?:token|collection)-\d+)\.(svg|png)$/.exec(f);
    if (m && !keep.has(m[1]!)) unlinkSync(join(dir, f));
  }
  return drawn;
}
