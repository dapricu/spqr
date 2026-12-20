/**
 * Small interaction helpers. Each one answers something a visitor does, and all of them stand down when the system
 * asks for reduced motion (the CSS does the same for its own transitions).
 */

export const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Runs `fn` once, when `el` comes near the screen (charts are drawn only when someone may look at them). */
export function whenVisible(el: Element, fn: () => void, margin = '300px'): void {
  if (!('IntersectionObserver' in window)) return fn();
  const io = new IntersectionObserver(
    (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      fn();
    },
    { rootMargin: margin },
  );
  io.observe(el);
}

/** Elements with .reveal are wiped in by a mask the first time they enter the screen. */
export function initReveal(): void {
  const els = document.querySelectorAll<HTMLElement>('.reveal');
  if (reducedMotion() || !('IntersectionObserver' in window)) {
    els.forEach((el) => el.classList.add('in'));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add('in');
        io.unobserve(e.target);
      }
    },
    // Begin a little before the card enters, so it is never seen blank.
    { rootMargin: '0px 0px 12% 0px' },
  );
  els.forEach((el) => io.observe(el));
}

/** A short pulse on a control that has just been chosen. */
export function pulse(el: Element): void {
  if (reducedMotion()) return;
  el.classList.remove('pulse');
  void (el as HTMLElement).offsetWidth; // restart the animation
  el.classList.add('pulse');
  el.addEventListener('animationend', () => el.classList.remove('pulse'), { once: true });
}

/** Pulses every button in a group when it is pressed. */
export function pulseOnPress(root: ParentNode, selector = 'button'): void {
  root.addEventListener('click', (e) => {
    const b = (e.target as Element).closest(selector);
    if (b) pulse(b);
  });
}

/**
 * A button whose label crossfades, with a blur, to `text` for a moment and back (Copy → Copied). The two labels sit
 * in the same grid cell, so the button keeps its size.
 */
export function flash(btn: HTMLElement, text: string, ms = 1600): void {
  if (!btn.querySelector('.xf')) {
    const label = btn.textContent ?? '';
    btn.innerHTML = `<span class="xf"><span class="xf-a"></span><span class="xf-b" aria-hidden="true"></span></span>`;
    btn.querySelector('.xf-a')!.textContent = label;
  }
  const xf = btn.querySelector<HTMLElement>('.xf')!;
  xf.querySelector('.xf-b')!.textContent = text;
  xf.classList.add('alt');
  pulse(btn);
  clearTimeout(Number(btn.dataset.flash ?? 0));
  btn.dataset.flash = String(window.setTimeout(() => xf.classList.remove('alt'), ms));
}

/**
 * Rubber band: a horizontal scroller (a wide table on a phone) stretches a little past either end and springs back,
 * so the edge is felt instead of hit.
 */
export function rubberBand(el: HTMLElement): void {
  if (reducedMotion()) return;
  const inner = el.firstElementChild as HTMLElement | null;
  if (!inner) return;
  let over = 0;
  let timer = 0;
  const max = () => el.scrollWidth - el.clientWidth;
  const resist = (d: number) => d / (1 + Math.abs(d) / 90);
  const set = (px: number, spring = false) => {
    inner.style.transition = spring ? 'transform .45s cubic-bezier(.2,.9,.25,1.15)' : 'none';
    inner.style.transform = px ? `translateX(${px.toFixed(1)}px)` : '';
  };
  const release = () => {
    over = 0;
    set(0, true);
  };
  el.addEventListener(
    'wheel',
    (e) => {
      const dx = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      if (!dx || max() <= 0) return;
      const atStart = el.scrollLeft <= 0 && dx < 0;
      const atEnd = el.scrollLeft >= max() - 1 && dx > 0;
      if (!atStart && !atEnd) return;
      over = Math.max(-160, Math.min(160, over + dx));
      set(-resist(over));
      clearTimeout(timer);
      timer = window.setTimeout(release, 120);
    },
    { passive: true },
  );
  let x0 = 0;
  let y0 = 0;
  let pulling = false;
  el.addEventListener('touchstart', (e) => {
    x0 = e.touches[0]!.clientX;
    y0 = e.touches[0]!.clientY;
    pulling = false;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    const dx = e.touches[0]!.clientX - x0;
    if (!pulling && Math.abs(e.touches[0]!.clientY - y0) > Math.abs(dx)) return;
    const atStart = el.scrollLeft <= 0 && dx > 0;
    const atEnd = el.scrollLeft >= max() - 1 && dx < 0;
    if (!atStart && !atEnd) return;
    pulling = true;
    set(resist(dx));
  }, { passive: true });
  el.addEventListener('touchend', () => pulling && release());
}
