/**
 * A chart as a PNG to post (X, Reddit, Discord): the chart's own SVG, with its styles written into it and the page's
 * fonts embedded, drawn on a card with SPQR's name, the title, the legend and the source. Everything happens in the
 * browser; nothing is sent anywhere.
 */

const PROPS = ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-family', 'font-size', 'font-weight', 'letter-spacing', 'text-transform', 'visibility'];
const FAMILIES = ['Cinzel', 'EB Garamond', 'JetBrains Mono'];

let fontCss: Promise<string> | null = null;

/** The page's Latin font files as data URLs, so the image keeps SPQR's lettering. */
function embeddedFonts(): Promise<string> {
  return (fontCss ??= (async () => {
    const rules: { family: string; weight: string; url: string }[] = [];
    for (const sheet of [...document.styleSheets]) {
      let list: CSSRuleList;
      try {
        list = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of [...list]) {
        if (!(rule instanceof CSSFontFaceRule)) continue;
        const family = rule.style.getPropertyValue('font-family').replace(/["']/g, '').trim();
        const range = rule.style.getPropertyValue('unicode-range');
        const m = /url\(["']?([^"')]+\.woff2)["']?\)/.exec(rule.style.getPropertyValue('src'));
        if (!FAMILIES.includes(family) || !m || (range && !/U\+0+-F?F/i.test(range))) continue;
        rules.push({ family, weight: rule.style.getPropertyValue('font-weight') || '400', url: new URL(m[1]!, sheet.href ?? location.href).href });
      }
    }
    const faces = await Promise.all(
      rules.map(async (r) => {
        const blob = await (await fetch(r.url)).blob();
        const data = await new Promise<string>((ok) => {
          const fr = new FileReader();
          fr.onload = () => ok(String(fr.result));
          fr.readAsDataURL(blob);
        });
        return `@font-face{font-family:'${r.family}';font-weight:${r.weight};src:url(${data}) format('woff2')}`;
      }),
    );
    return faces.join('');
  })());
}

/** A copy of the drawing with every computed style written on its elements (an SVG image sees no page CSS). */
function standalone(svg: SVGSVGElement, fonts: string, scale: number): { markup: string; w: number; h: number } {
  const [, , vw, vh] = (svg.getAttribute('viewBox') ?? '0 0 720 260').split(/\s+/).map(Number) as [number, number, number, number];
  const copy = svg.cloneNode(true) as SVGSVGElement;
  const from = [svg, ...svg.querySelectorAll('*')];
  const to = [copy, ...copy.querySelectorAll('*')];
  from.forEach((el, i) => {
    const cs = getComputedStyle(el);
    (to[i] as SVGElement).setAttribute('style', PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';'));
  });
  copy.querySelectorAll('.crosshair, .hover-dot, .veil').forEach((n) => n.remove());
  copy.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  copy.setAttribute('width', String(vw * scale));
  copy.setAttribute('height', String(vh * scale));
  copy.insertAdjacentHTML('afterbegin', `<style>${fonts}</style>`);
  return { markup: new XMLSerializer().serializeToString(copy), w: vw, h: vh };
}

const image = (src: string) =>
  new Promise<HTMLImageElement>((ok, fail) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => fail(new Error('image'));
    img.src = src;
  });

export async function downloadChart(svg: SVGSVGElement, opts: { title: string; subtitle?: string; legend?: { label: string; color: string }[]; file: string }): Promise<void> {
  const S = 2;
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const fonts = await embeddedFonts();
  await Promise.all(['700 20px Cinzel', '600 22px Cinzel', "16px 'EB Garamond'"].map((f) => document.fonts.load(f).catch(() => [])));
  const { markup, w, h } = standalone(svg, fonts, S);
  const chart = await image(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`);
  const logo = await image(new URL('./brand/spqr-logo-no-laurel-small.png', location.href).href).catch(() => null);

  const pad = 36;
  const legendH = opts.legend?.length ? 30 : 0;
  const top = 108 + legendH;
  const W = w + pad * 2;
  const H = top + h + 64;
  const canvas = document.createElement('canvas');
  canvas.width = W * S;
  canvas.height = H * S;
  const g = canvas.getContext('2d')!;
  g.scale(S, S);
  g.fillStyle = v('--surface');
  g.fillRect(0, 0, W, H);
  g.strokeStyle = v('--gold');
  g.lineWidth = 2;
  g.strokeRect(10, 10, W - 20, H - 20);

  if (logo) g.drawImage(logo, pad, 26, 40, 44);
  const x0 = pad + (logo ? 52 : 0);
  g.fillStyle = v('--crimson');
  g.font = "700 20px Cinzel, serif";
  g.fillText('SPQR', x0, 46);
  g.fillStyle = v('--ink');
  g.font = "600 22px Cinzel, serif";
  g.fillText(opts.title, x0, 74);
  if (opts.subtitle) {
    g.fillStyle = v('--ink-2');
    g.font = "16px 'EB Garamond', serif";
    g.fillText(opts.subtitle, x0, 96);
  }
  g.textAlign = 'right';
  g.fillStyle = v('--crimson');
  g.font = "700 14px Cinzel, serif";
  g.fillText('SPQR.LUMIROGUE.COM', W - pad, 46);
  g.textAlign = 'left';

  if (opts.legend?.length) {
    let x = pad;
    g.font = "15px 'EB Garamond', serif";
    for (const l of opts.legend) {
      const probe = document.createElement('i');
      probe.style.color = l.color;
      document.body.append(probe);
      g.fillStyle = getComputedStyle(probe).color;
      probe.remove();
      g.fillRect(x, top - legendH - 4, 12, 12);
      g.fillStyle = v('--ink-2');
      g.fillText(l.label, x + 18, top - legendH + 7);
      x += g.measureText(l.label).width + 40;
    }
  }
  g.drawImage(chart, pad, top, w, h);
  g.fillStyle = v('--ink-2');
  g.font = "14px 'EB Garamond', serif";
  const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  g.fillText(`Status of Post-Quantum Readiness · Algorand mainnet · data via Nodely · CC BY 4.0 · ${day}`, pad, H - 28);

  const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, 'image/png'));
  if (!blob) throw new Error('png');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = opts.file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
