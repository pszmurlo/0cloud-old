// Virtualized masonry grid: only tiles in (or near) the viewport exist in the DOM.
import { mediaUrl, type Item } from '../lib/store';

export interface MasonryOpts { onOpen: (id: number, el: HTMLElement) => void }

interface Slot { x: number; y: number; w: number; h: number; item: Item; rel: number }

export class Masonry {
  readonly el = document.createElement('div');
  private inner = document.createElement('div');
  private slots: Slot[] = [];
  private live = new Map<number, HTMLElement>();
  private order: Item[] = [];
  private rel = new Map<number, number>();
  private width = 0;
  private raf = 0;

  constructor(host: HTMLElement, private opts: MasonryOpts) {
    this.el.className = 'masonry';
    this.inner.className = 'masonry-inner';
    this.el.appendChild(this.inner);
    host.appendChild(this.el);
    this.el.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => { if (this.el.clientWidth !== this.width) this.layout(); }).observe(this.el);
    this.inner.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('.tile');
      if (t) this.opts.onOpen(Number(t.dataset.id), t);
    });
    this.inner.addEventListener('keydown', (e) => {
      const t = (e.target as HTMLElement).closest<HTMLElement>('.tile');
      if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); this.opts.onOpen(Number(t.dataset.id), t); }
    });
  }

  setItems(items: Item[], rel?: Map<number, number>) {
    this.order = items;
    this.rel = rel ?? new Map();
    this.layout();
  }

  tileFor(id: number) { return this.live.get(id) ?? null; }

  scrollToItem(id: number) {
    const s = this.slots.find((x) => x.item.id === id);
    if (s) this.el.scrollTo({ top: s.y - 120 });
  }

  private layout() {
    this.width = this.el.clientWidth;
    const gap = 14, pad = 24;
    const avail = Math.max(200, this.width - pad * 2);
    const cols = Math.max(2, Math.round(avail / 260));
    const cw = (avail - gap * (cols - 1)) / cols;
    const heights = new Array(cols).fill(pad + 76);
    this.slots = this.order.map((item) => {
      const ar = item.width && item.height ? item.height / item.width : 1;
      const h = Math.min(cw * 2.2, Math.max(cw * 0.45, cw * ar));
      let c = 0;
      for (let i = 1; i < cols; i++) if (heights[i] < heights[c] - 1) c = i;
      const s = { x: pad + c * (cw + gap), y: heights[c], w: cw, h, item, rel: this.rel.get(item.id) ?? 1 };
      heights[c] += h + gap;
      return s;
    });
    this.inner.style.height = Math.max(...heights) + 140 + 'px';
    // drop everything so ordering changes re-render cleanly
    for (const [, el] of this.live) el.remove();
    this.live.clear();
    this.render();
  }

  private schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  private render() {
    const top = this.el.scrollTop, bottom = top + this.el.clientHeight;
    const margin = this.el.clientHeight * 0.8;
    const want = new Set<number>();
    for (const s of this.slots) {
      if (s.y + s.h < top - margin || s.y > bottom + margin) continue;
      want.add(s.item.id);
      let el = this.live.get(s.item.id);
      if (!el) {
        el = this.makeTile(s);
        this.inner.appendChild(el);
        this.live.set(s.item.id, el);
      }
    }
    for (const [id, el] of this.live) if (!want.has(id)) { el.remove(); this.live.delete(id); }
  }

  private makeTile(s: Slot) {
    const it = s.item;
    const el = document.createElement('div');
    el.className = `tile kind-${it.kind}` + (s.rel < 0.55 ? ' faded' : '');
    el.dataset.id = String(it.id);
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', it.name);
    el.style.cssText = `transform:translate(${s.x}px,${s.y}px);width:${s.w}px;height:${s.h}px;--dom:${it.palette?.[0]?.hex ?? '#222'}`;
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    mediaUrl(it.id, 't').then((u) => { if (u) img.src = u; });
    img.onload = () => el.classList.add('loaded');
    const meta = document.createElement('div');
    meta.className = 'tile-meta';
    const name = document.createElement('span');
    name.className = 'tile-name';
    name.textContent = it.name;
    const dots = document.createElement('span');
    dots.className = 'tile-dots';
    for (const sw of (it.palette ?? []).slice(0, 5)) {
      const d = document.createElement('i');
      d.style.background = sw.hex;
      dots.appendChild(d);
    }
    meta.append(name, dots);
    el.append(img, meta);
    if (it.kind !== 'image') {
      const b = document.createElement('span');
      b.className = 'tile-badge';
      b.textContent = it.kind === 'pdf' ? `PDF${it.pages ? ' · ' + it.pages + 'p' : ''}` : `♪ ${fmtDur(it.duration)}`;
      el.appendChild(b);
    }
    return el;
  }
}

export function fmtDur(s: number) {
  if (!s) return '';
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}
