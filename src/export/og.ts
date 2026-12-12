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

const require = createRequire(import.meta.url);

export interface OgFigures {
  sharePct: number | null;
  protectedAlgo: number;
  falconAccounts: number;
  pqTxns: number;
  assetsReady: number;
  assetsTracked: number;
  dataRound: number;
  day: string;
  partial: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const int = (n: number) => new Intl.NumberFormat('en-US').format(Math.round(n));
function compact(n: number): string {
  const f = (v: number, s: string) => `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)}`.replace(/\.?0+$/, '') + s;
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
    { v: int(f.falconAccounts), l: 'Falcon accounts' },
    { v: compact(f.pqTxns), l: 'post-quantum transactions' },
    { v: f.assetsTracked ? `${f.assetsReady} / ${f.assetsTracked}` : '–', l: 'major ASAs fully ready' },
  ];
  const barW = 1040;
  const fill = Math.max(10, Math.min(barW, (barW * (f.sharePct ?? 0)) / 100));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <rect width="1200" height="630" fill="#F5F0E6"/>
  <rect x="24" y="24" width="1152" height="582" fill="none" stroke="#A67C1E" stroke-width="3"/>
  <rect x="32" y="32" width="1136" height="566" fill="none" stroke="#A67C1E" stroke-width="1"/>
  <text x="80" y="140" font-family="Cinzel" font-weight="700" font-size="88" letter-spacing="7" fill="#8B1E1E">SPQR</text>
  <text x="80" y="186" font-family="Cinzel" font-weight="600" font-size="30" fill="#211C17">Status of Post-Quantum Readiness · Algorand</text>
  <text x="1120" y="100" text-anchor="end" font-family="Cinzel" font-weight="600" font-size="28" fill="#8B1E1E">spqr.lumirogue.com</text>
  <text x="1120" y="134" text-anchor="end" font-family="EB Garamond" font-size="24" fill="#5E5548">by lumirogue.algo</text>
  <text x="80" y="300" font-family="Cinzel" font-weight="700" font-size="96" fill="#8B1E1E">${esc(pct(f.sharePct))}</text>
  <text x="80" y="346" font-family="EB Garamond" font-size="34" fill="#5E5548">of all ALGO is controlled by a Falcon key (${esc(compact(f.protectedAlgo))} ALGO)</text>
  <rect x="80" y="372" width="${barW}" height="20" rx="3" fill="#EFE7D7" stroke="#D9CFBC"/>
  <rect x="80" y="372" width="${fill}" height="20" rx="3" fill="#B0362E"/>
  ${stats
    .map(
      (s, i) => `<text x="${80 + i * 360}" y="480" font-family="Cinzel" font-weight="600" font-size="52" fill="#211C17">${esc(s.v)}</text>
  <text x="${80 + i * 360}" y="516" font-family="EB Garamond" font-size="28" fill="#5E5548">${esc(s.l)}</text>`,
    )
    .join('\n  ')}
  <text x="80" y="572" font-family="EB Garamond" font-size="24" fill="#5E5548">Mainnet round ${esc(int(f.dataRound))} · ${esc(f.day)}${f.partial ? ' · history still filling in' : ''} · data via Nodely · CC BY 4.0</text>
</svg>`;
}

let fontCache: string[] | null = null;

async function fonts(): Promise<string[]> {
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
