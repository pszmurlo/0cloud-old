// Full-bleed inspection sheet. Thumbnails morph into it via the View Transitions API.
import { db, mediaUrl, type Item, type ItemDetail } from '../lib/store';
import { originalFile } from '../lib/ingest';
import { fmtDur } from './masonry';

export interface InspectorOpts {
  sourceFor: (id: number) => { el?: HTMLElement | null; rect?: DOMRect | null };
  onSearchColor: (hex: string) => void;
  onSearchText: (q: string) => void;
  onSimilar: (id: number) => void;
  onShowInMap: (id: number) => void;
  neighbours: (id: number) => { prev: number | null; next: number | null };
}

const supportsVT = typeof (document as any).startViewTransition === 'function';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

function vt(update: () => Promise<void> | void) {
  if (!supportsVT || reduceMotion.matches) return Promise.resolve(update());
  return (document as any).startViewTransition(update).finished.catch(() => {});
}

export class Inspector {
  readonly el = document.createElement('section');
  private current: ItemDetail | null = null;
  private ghost: HTMLImageElement | null = null;
  private objectUrl: string | null = null;
  private lastFocus: HTMLElement | null = null;

  constructor(private opts: InspectorOpts) {
    this.el.className = 'inspector';
    this.el.setAttribute('role', 'dialog');
    this.el.setAttribute('aria-modal', 'true');
    this.el.hidden = true;
    document.body.appendChild(this.el);
    document.addEventListener('keydown', (e) => {
      if (this.el.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); this.close(); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        if ((e.target as HTMLElement).closest('input,textarea,audio')) return;
        const n = this.opts.neighbours(this.current!.id);
        const id = e.key === 'ArrowRight' ? n.next : n.prev;
        if (id != null) this.swap(id);
      }
    });
  }

  get isOpen() { return !this.el.hidden; }

  /** Place a temporary <img> exactly over a canvas node so it can be the transition's old state. */
  private async ghostAt(rect: DOMRect, id: number) {
    const url = await mediaUrl(id, 't');
    const g = document.createElement('img');
    g.className = 'vt-ghost';
    g.src = url ?? '';
    Object.assign(g.style, { left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px' });
    document.body.appendChild(g);
    try { await g.decode(); } catch {}
    return g;
  }

  async open(id: number) {
    this.lastFocus = document.activeElement as HTMLElement;
    const detail: ItemDetail = await db.call('item', { id });
    if (!detail) return;
    const thumb = await mediaUrl(id, 't');
    const src = this.opts.sourceFor(id);
    let srcEl: HTMLElement | null = src.el ?? null;
    if (!srcEl && src.rect) srcEl = this.ghost = await this.ghostAt(src.rect, id);
    if (srcEl) srcEl.style.viewTransitionName = 'hero';
    // Pre-decode the hero so the morph has pixels on both ends.
    const pre = new Image();
    pre.src = thumb ?? '';
    try { await pre.decode(); } catch {}
    await vt(() => {
      if (srcEl) srcEl.style.viewTransitionName = '';
      this.ghost?.remove();
      this.ghost = null;
      this.render(detail, thumb);
      this.el.hidden = false;
      document.documentElement.classList.add('inspecting');
    });
    (this.el.querySelector('.insp-close') as HTMLElement)?.focus({ preventScroll: true });
    this.upgrade(detail);
  }

  private async swap(id: number) {
    const detail: ItemDetail = await db.call('item', { id });
    const thumb = await mediaUrl(id, 't');
    const pre = new Image();
    pre.src = thumb ?? '';
    try { await pre.decode(); } catch {}
    await vt(() => this.render(detail, thumb));
    this.upgrade(detail);
  }

  async close() {
    if (!this.current) return;
    const id = this.current.id;
    const src = this.opts.sourceFor(id);
    const hero = this.el.querySelector<HTMLElement>('.insp-hero');
    let target: HTMLElement | null = src.el ?? null;
    if (!target && src.rect) {
      target = this.ghost = await this.ghostAt(src.rect, id);
      target.style.visibility = 'hidden';
    }
    await vt(() => {
      if (hero) hero.style.viewTransitionName = '';
      this.el.hidden = true;
      document.documentElement.classList.remove('inspecting');
      if (target) { target.style.visibility = ''; target.style.viewTransitionName = 'hero'; }
      this.el.querySelector('audio')?.pause();
    });
    if (target) target.style.viewTransitionName = '';
    this.ghost?.remove();
    this.ghost = null;
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
    this.current = null;
    this.el.replaceChildren();
    this.lastFocus?.focus?.({ preventScroll: true });
  }

  /** Swap the thumbnail for the 1600px preview once decoded, without a visible jump. */
  private async upgrade(d: ItemDetail) {
    const url = await mediaUrl(d.id, 'p');
    const hero = this.el.querySelector<HTMLImageElement>('.insp-hero');
    if (!url || !hero || this.current?.id !== d.id) return;
    const im = new Image();
    im.src = url;
    try { await im.decode(); } catch { return; }
    if (this.current?.id === d.id) hero.src = url;
  }

  private render(d: ItemDetail, thumb: string | null) {
    this.current = d;
    const kindLabel = d.kind === 'pdf' ? 'PDF document' : d.kind === 'audio' ? 'Voice note' : 'Image';
    const date = new Date(d.mtime).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    const facts = [
      kindLabel,
      d.kind === 'image' && d.width ? `${d.width} × ${d.height}` : '',
      d.kind === 'pdf' && d.pages ? `${d.pages} pages` : '',
      d.kind === 'audio' && d.duration ? fmtDur(d.duration) : '',
      fmtSize(d.size),
      date,
    ].filter(Boolean);
    const textTitle = d.kind === 'audio' ? 'Transcript' : d.kind === 'pdf' ? 'Extracted text' : 'Text in image';

    this.el.innerHTML = `
      <div class="insp-backdrop" style="--dom:${d.palette?.[0]?.hex ?? '#222'};--dom2:${d.palette?.[1]?.hex ?? '#111'}"><img class="insp-ambient" alt="" /></div>
      <div class="insp-stage">
        <img class="insp-hero" alt="" style="view-transition-name:hero" />
        ${d.kind === 'audio' ? `<div class="insp-audio"><audio controls preload="none"></audio><button class="btn ghost insp-load-audio">Load audio from folder</button></div>` : ''}
      </div>
      <aside class="insp-panel">
        <div class="insp-top">
          <span class="insp-kind">${kindLabel}</span>
          <button class="icon-btn insp-close" aria-label="Close (Esc)" title="Close (Esc)">✕</button>
        </div>
        <h2 class="insp-title"></h2>
        <p class="insp-facts">${facts.map((f) => `<span>${f}</span>`).join('')}</p>
        <p class="insp-path"></p>
        <div class="insp-section">
          <h3>Palette</h3>
          <div class="insp-palette">${(d.palette ?? []).map((s) => `<button class="swatch" style="--c:${s.hex};flex:${Math.max(0.35, s.w)}" data-hex="${s.hex}" title="Find ${s.hex}"><span>${s.hex}</span></button>`).join('')}</div>
        </div>
        ${d.tags?.length ? `<div class="insp-section"><h3>Seen on-device</h3><div class="chips">${d.tags.map((t) => `<button class="chip" data-q="${t}">${t}</button>`).join('')}</div></div>` : ''}
        ${d.body ? `<div class="insp-section"><h3>${textTitle} <button class="mini copy-text">Copy</button></h3><div class="insp-text"></div></div>` : ''}
        <div class="insp-actions">
          <button class="btn primary act-similar">✦ More like this</button>
          <button class="btn ghost act-map">Show in map</button>
          <button class="btn ghost act-open">Open original</button>
        </div>
        <div class="insp-section"><h3>Nearby in meaning</h3><div class="insp-similar"></div></div>
      </aside>`;
    const hero = this.el.querySelector<HTMLImageElement>('.insp-hero')!;
    hero.src = thumb ?? '';
    const ar = d.width && d.height ? d.width / d.height : 1;
    hero.style.setProperty('--ar', String(ar));
    hero.style.setProperty('--maxw', Math.max(d.width || 800, 600) + 'px');
    this.el.querySelector<HTMLImageElement>('.insp-ambient')!.src = thumb ?? '';
    this.el.querySelector('.insp-title')!.textContent = d.name;
    this.el.querySelector('.insp-path')!.textContent = d.path;
    const tx = this.el.querySelector('.insp-text');
    if (tx) tx.textContent = d.body;

    this.el.querySelector('.insp-close')!.addEventListener('click', () => this.close());
    this.el.querySelector('.insp-backdrop')!.addEventListener('click', () => this.close());
    this.el.querySelectorAll<HTMLElement>('.swatch').forEach((b) => b.addEventListener('click', () => { this.close(); this.opts.onSearchColor(b.dataset.hex!); }));
    this.el.querySelectorAll<HTMLElement>('.chip').forEach((b) => b.addEventListener('click', () => { this.close(); this.opts.onSearchText(b.dataset.q!); }));
    this.el.querySelector('.copy-text')?.addEventListener('click', (e) => {
      navigator.clipboard.writeText(d.body);
      (e.target as HTMLElement).textContent = 'Copied';
    });
    this.el.querySelector('.act-similar')!.addEventListener('click', () => { this.close(); this.opts.onSimilar(d.id); });
    this.el.querySelector('.act-map')!.addEventListener('click', () => { this.close(); this.opts.onShowInMap(d.id); });
    this.el.querySelector('.act-open')!.addEventListener('click', async () => {
      const f = await originalFile(d, true);
      if (!f) return toastMissing();
      const u = URL.createObjectURL(f);
      window.open(u, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(u), 60_000);
    });
    const loadAudio = this.el.querySelector<HTMLButtonElement>('.insp-load-audio');
    if (loadAudio) {
      const audio = this.el.querySelector('audio')!;
      const attach = async (prompt: boolean) => {
        const f = await originalFile(d, prompt);
        if (!f) return false;
        if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
        this.objectUrl = URL.createObjectURL(f);
        audio.src = this.objectUrl;
        loadAudio.remove();
        return true;
      };
      attach(false);
      loadAudio.addEventListener('click', async () => { if (await attach(true)) audio.play(); else toastMissing(); });
    }
    this.similar(d.id);
  }

  private async similar(id: number) {
    const r = await db.call('search', { similarTo: id });
    const box = this.el.querySelector('.insp-similar');
    if (!box || this.current?.id !== id) return;
    const ids: number[] = Array.from(r.ids as Int32Array).filter((x) => x !== id).slice(0, 12);
    for (const sid of ids) {
      const b = document.createElement('button');
      b.className = 'sim';
      const img = document.createElement('img');
      img.alt = '';
      mediaUrl(sid, 't').then((u) => u && (img.src = u));
      b.appendChild(img);
      b.addEventListener('click', () => {
        img.style.viewTransitionName = 'hero';
        (this.el.querySelector('.insp-hero') as HTMLElement).style.viewTransitionName = '';
        this.swap(sid);
      });
      box.appendChild(b);
    }
    if (!ids.length) box.textContent = 'Add more items to see neighbours.';
  }
}

function fmtSize(b: number) {
  if (!b) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (b >= 1024 && i < 3) { b /= 1024; i++; }
  return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`;
}

function toastMissing() {
  window.dispatchEvent(new CustomEvent('toast', { detail: 'The original file is not reachable. Re-open its folder to grant access.' }));
}

export type { Item };
