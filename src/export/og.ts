/**
 * Social preview card (1200×630 PNG), regenerated with each export so a shared
 * link shows today's figures. Drawn as SVG and rasterised with resvg, using the
 * site's own fonts (fontsource woff2, decompressed once to TTF with wawoff2 into
 * a temporary folder, because resvg loads fonts from files).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
// wawoff2 ships CommonJS without types.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import wawoff2 from 'wawoff2';
import { markSvg } from './mark.js';

const require = createRequire(import.meta.url);

export interface OgFigures {
  sharePct: number | null;
  protectedAlgo: number;
  falconAccounts: number;
  pqTxns: number;
  assetsReady: number;
  assetsTracked: number;
  collectionsReady?: number;
  collectionsTracked?: number;
  /** The SPQR logo without the laurel (config/brand-logo.png, 270x298) as a data: URI; without it the drawn emblem is used. */
  logo?: string;
  dataRound: number;
  day: string;
  partial: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const int = (n: number) => new Intl.NumberFormat('en-US').format(Math.round(n));
function compact(n: number): string {
  // Zeros dropped only after a decimal point (100 once read 1).
  const f = (v: number, s: string) => `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}`.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') + s;
  if (n >= 1e9) return f(n / 1e9, 'B');
  if (n >= 1e6) return f(n / 1e6, 'M');
  if (n >= 1e4) return f(n / 1e3, 'k');
  return int(n);
}
function pct(p: number | null): string {
  if (p === null) return '–';
  if (p > 0 && p < 0.01) return '<0.01%';
  return `${p < 1 ? p.toFixed(2) : p < 10 ? p.toFixed(1) : p.toFixed(0)}%`;
}

export function ogSvg(f: OgFigures): string {
  const stats = [
    { v: int(f.falconAccounts), l: 'Post-quantum accounts' },
    { v: compact(f.pqTxns), l: 'Post-quantum transactions' },
    { v: f.assetsTracked ? `${f.assetsReady} / ${f.assetsTracked}` : '–', l: 'Tokens quantum-ready' },
    ...(f.collectionsTracked ? [{ v: `${f.collectionsReady ?? 0} / ${f.collectionsTracked}`, l: 'Collections quantum-ready' }] : []),
  ];
  const colW = 1040 / stats.length;
  const barW = 1040;
  const fill = Math.max(12, Math.min(barW, (barW * (f.sharePct ?? 0)) / 100));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <pattern id="lattice" width="26" height="26" patternUnits="userSpaceOnUse"><circle cx="13" cy="13" r="1.6" fill="#A67C1E" opacity="0.32"/></pattern>
    <radialGradient id="fade" cx="0.82" cy="0.3" r="0.62"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
    <mask id="fadeMask"><rect width="1200" height="630" fill="url(#fade)"/></mask>
    <linearGradient id="bar" x1="0" x2="1"><stop offset="0" stop-color="#6A1414"/><stop offset="1" stop-color="#B0362E"/></linearGradient>
  </defs>
  <rect width="1200" height="630" fill="#F4EEE2"/>
  <rect width="1200" height="630" fill="url(#lattice)" mask="url(#fadeMask)"/>
  <rect x="22" y="22" width="1156" height="586" rx="6" fill="none" stroke="#A67C1E" stroke-width="3"/>
  <rect x="31" y="31" width="1138" height="568" rx="3" fill="none" stroke="#A67C1E" stroke-width="1"/>
  ${f.logo ? `<image href="${f.logo}" x="76" y="34" width="141" height="156"/>` : `<g transform="translate(76 58) scale(2.05)">${markSvg()}</g>`}
  <text x="250" y="128" font-family="Cinzel" font-weight="700" font-size="82" letter-spacing="9" fill="#8B1E1E">SPQR</text>
  <text x="252" y="172" font-family="Cinzel" font-weight="600" font-size="26" letter-spacing="1" fill="#1F1A15">Status of Post-Quantum Readiness · Algorand</text>
  <text x="1124" y="96" text-anchor="end" font-family="Cinzel" font-weight="600" font-size="26" fill="#8B1E1E">spqr.lumirogue.com</text>
  <text x="1124" y="130" text-anchor="end" font-family="EB Garamond" font-size="25" fill="#5E5548">by lumirogue.algo</text>
  <text x="80" y="306" font-family="Cinzel" font-weight="700" font-size="104" fill="#8B1E1E">${esc(pct(f.sharePct))}</text>
  <text x="80" y="352" font-family="EB Garamond" font-size="34" fill="#5E5548">of all ALGO is controlled by a post-quantum key (${esc(compact(f.protectedAlgo))} ALGO)</text>
  <rect x="80" y="376" width="${barW}" height="18" rx="9" fill="#ECE3D1" stroke="#DACFBA"/>
  <rect x="80" y="376" width="${fill}" height="18" rx="9" fill="url(#bar)"/>
  <rect x="80" y="430" width="1040" height="1" fill="#DACFBA"/>
  ${stats
    .map(
      (s, i) => `<text x="${80 + i * colW}" y="494" font-family="Cinzel" font-weight="600" font-size="${stats.length > 3 ? 46 : 52}" fill="#1F1A15">${esc(s.v)}</text>
  <text x="${80 + i * colW}" y="530" font-family="EB Garamond" font-size="${stats.length > 3 ? 23 : 26}" fill="#5E5548">${esc(s.l)}</text>`,
    )
    .join('\n  ')}
  <text x="80" y="580" font-family="EB Garamond" font-size="22" fill="#5E5548">Mainnet round ${esc(int(f.dataRound))} · ${esc(f.day)}${f.partial ? ' · history still filling in' : ''} · data via Nodely · CC BY 4.0</text>
</svg>`;
}

let fontCache: string[] | null = null;

/** The site's fonts as TTF files for resvg (also used by the badges). */
export async function fonts(): Promise<string[]> {
  if (fontCache) return fontCache;
  const cacheDir = join(tmpdir(), 'aqr-fonts');
  mkdirSync(cacheDir, { recursive: true });
  const files = [
    ['@fontsource/cinzel', 'cinzel-latin-600-normal.woff2'],
    ['@fontsource/cinzel', 'cinzel-latin-700-normal.woff2'],
    ['@fontsource/eb-garamond', 'eb-garamond-latin-400-normal.woff2'],
  ];
  const out: string[] = [];
  for (const [pkg, file] of files) {
    const target = join(cacheDir, file!.replace(/\.woff2$/, '.ttf'));
    if (!existsSync(target)) {
      const dir = dirname(require.resolve(`${pkg}/package.json`));
      const ttf: Uint8Array = await wawoff2.decompress(readFileSync(join(dir, 'files', file!)));
      writeFileSync(target, ttf);
    }
    out.push(target);
  }
  fontCache = out;
  return out;
}

export async function ogPng(f: OgFigures): Promise<Buffer> {
  const resvg = new Resvg(ogSvg(f), {
    font: { fontFiles: await fonts(), loadSystemFonts: false, defaultFontFamily: 'EB Garamond' },
    fitTo: { mode: 'width', value: 1200 },
  });
  return Buffer.from(resvg.render().asPng());
}
