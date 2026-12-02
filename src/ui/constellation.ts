// Physics-driven 2D spatial canvas. Items settle into semantic clusters
// (layout computed in the DB worker) and stay alive with springs, collisions,
// drag-and-fling, and a "gravity lens" that pulls search hits into a spiral.
import { thumbBitmap, type Item } from '../lib/store';
import { oklabToRgb } from '../lib/color';

interface Node {
  id: number; item: Item; x: number; y: number; vx: number; vy: number; tx: number; ty: number;
  hx: number; hy: number; // home position from the layout
  c: number; w: number; h: number; bmp: ImageBitmap | null; rel: number; relA: number;
  hover: number; appear: number; pinned: boolean; color: string;
}
interface Cluster { id: number; label: string; size: number; lab: number[]; cx: number; cy: number; r: number; rgb: string }

export interface ConstellationOpts {
  onOpen: (id: number, rect: DOMRect) => void;
  onHover?: (item: Item | null, x: number, y: number) => void;
}

const BASE = 112;

export class Constellation {
  private canvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d', { alpha: true })!;
  private nodes: Node[] = [];
  private byId = new Map<number, Node>();
  private clusters: Cluster[] = [];
  private cam = { x: 0, y: 0, z: 0.6 };
  private camT = { x: 0, y: 0, z: 0.6 };
  private W = 0; private H = 0; private dpr = 1;
  private hovered: Node | null = null;
  private drag: { node: Node | null; sx: number; sy: number; lx: number; ly: number; moved: boolean; t: number; vx: number; vy: number } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch: { d: number; z: number } | null = null;
  private searchActive = false;
  private running = false;
  private visible = true;
  private fitted = false;
  private userMoved = false;
  private time = 0;

  constructor(private host: HTMLElement, private opts: ConstellationOpts) {
    this.canvas.className = 'constellation-canvas';
    this.canvas.setAttribute('aria-label', 'Semantic map of your vault. Similar items cluster together.');
    this.canvas.tabIndex = 0;
    host.appendChild(this.canvas);
    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
    this.bind();
  }

  setVisible(v: boolean) {
    this.visible = v;
    if (v) this.start();
  }

  private resize() {
    const r = this.host.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = r.width; this.H = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.canvas.style.width = r.width + 'px';
    this.canvas.style.height = r.height + 'px';
  }

  private makeNode(item: Item, x: number, y: number, c: number): Node {
    const ar = item.width && item.height ? item.width / item.height : 1;
    const w = ar >= 1 ? BASE : BASE * ar, h = ar >= 1 ? BASE / ar : BASE;
    const sw = item.palette?.[0];
    const n: Node = {
      id: item.id, item, x, y, vx: 0, vy: 0, tx: x, ty: y, hx: x, hy: y, c, w, h, bmp: null,
      rel: 1, relA: 1, hover: 0, appear: 0, pinned: false, color: sw?.hex ?? '#555',
    };
    thumbBitmap(item.id).then((b) => (n.bmp = b));
    return n;
  }

  /** Replace layout. Existing nodes glide to their new homes. */
  setLayout(items: Item[], layout: { nodes: { id: number; x: number; y: number; c: number }[]; clusters: any[] }) {
    const itemById = new Map(items.map((i) => [i.id, i]));
    const next: Node[] = [];
    for (const ln of layout.nodes) {
      const item = itemById.get(ln.id);
      if (!item) continue;
      let n = this.byId.get(ln.id);
      if (!n) {
        n = this.makeNode(item, ln.x + (Math.random() - 0.5) * 40, ln.y + (Math.random() - 0.5) * 40, ln.c);
        this.byId.set(n.id, n);
      }
      n.item = item;
      n.hx = n.tx = ln.x; n.hy = n.ty = ln.y; n.c = ln.c; n.pinned = false;
      next.push(n);
    }
    // keep items not yet in the layout (just imported) floating around
    for (const n of this.nodes) if (!layout.nodes.find((l) => l.id === n.id) && itemById.has(n.id)) next.push(n);
    this.nodes = next;
    this.byId = new Map(next.map((n) => [n.id, n]));
    this.clusters = layout.clusters.map((c) => {
      const [r, g, b] = oklabToRgb(Math.min(0.75, Math.max(0.55, c.lab[0])), c.lab[1] * 1.6, c.lab[2] * 1.6);
      return { ...c, cx: 0, cy: 0, r: 0, rgb: `${r},${g},${b}` };
    });
    this.applySearchTargets();
    if (next.length && (!this.fitted || !this.userMoved)) { this.fit(!this.fitted); this.fitted = true; }
    this.start();
  }

  /** A freshly indexed item drops in near the centre and floats until the next layout pass. */
  addItem(item: Item) {
    if (this.byId.has(item.id)) return;
    const a = Math.random() * Math.PI * 2, r = 60 + Math.random() * 200;
    const n = this.makeNode(item, this.cam.x + Math.cos(a) * r, this.cam.y + Math.sin(a) * r, -1);
    n.tx = n.hx = n.x; n.ty = n.hy = n.y;
    this.nodes.push(n);
    this.byId.set(n.id, n);
    this.start();
  }

  removeAll() {
    this.nodes = []; this.byId.clear(); this.clusters = []; this.fitted = false; this.userMoved = false;
  }

  setRelevance(ids: Int32Array | null, rel: Float32Array | null, active: boolean) {
    this.searchActive = active;
    if (!ids || !rel) {
      for (const n of this.nodes) n.rel = 1;
    } else {
      for (const n of this.nodes) n.rel = 0;
      for (let i = 0; i < ids.length; i++) {
        const n = this.byId.get(ids[i]);
        if (n) n.rel = active ? rel[i] : 1;
      }
      // rank for spiral
      this.rank = Array.from(ids).filter((id, i) => active && rel[i] >= 0.72).slice(0, 64);
    }
    if (!active) this.rank = [];
    if (active && this.rank.length) {
      if (!this.preSearchCam) this.preSearchCam = { ...this.camT };
      const R = 74 * Math.sqrt(this.rank.length) + BASE;
      this.camT.z = Math.min(1.5, Math.max(0.25, (0.42 * Math.min(this.W, this.H - 140)) / R));
    } else if (!active && this.preSearchCam) {
      if (this.userMoved) this.camT = { ...this.preSearchCam };
      else this.fit();
      this.preSearchCam = null;
    }
    this.applySearchTargets();
    this.start();
  }
  private rank: number[] = [];
  private preSearchCam: { x: number; y: number; z: number } | null = null;

  private applySearchTargets() {
    for (const n of this.nodes) { n.tx = n.hx; n.ty = n.hy; }
    if (!this.searchActive || !this.rank.length) return;
    // Phyllotaxis spiral around the current view centre: best hit in the middle.
    const golden = Math.PI * (3 - Math.sqrt(5));
    const cx = this.camT.x, cy = this.camT.y;
    this.rank.forEach((id, i) => {
      const n = this.byId.get(id);
      if (!n) return;
      const r = 74 * Math.sqrt(i + 0.6);
      n.tx = cx + Math.cos(i * golden) * r;
      n.ty = cy + Math.sin(i * golden) * r;
    });
  }

  fit(instant = false) {
    if (!this.nodes.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) {
      x0 = Math.min(x0, n.hx - n.w); x1 = Math.max(x1, n.hx + n.w);
      y0 = Math.min(y0, n.hy - n.h); y1 = Math.max(y1, n.hy + n.h);
    }
    const z = Math.min(1.6, Math.max(0.08, Math.min(this.W / (x1 - x0 + 160), (this.H - 120) / (y1 - y0 + 160))));
    this.camT = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 + 20 / z, z };
    if (instant) this.cam = { ...this.camT };
    this.start();
  }

  focus(id: number) {
    const n = this.byId.get(id);
    if (!n) return;
    this.camT = { x: n.x, y: n.y, z: Math.max(this.camT.z, 1.4) };
    this.start();
  }

  private toWorld(sx: number, sy: number) {
    return { x: (sx - this.W / 2) / this.cam.z + this.cam.x, y: (sy - this.H / 2) / this.cam.z + this.cam.y };
  }
  private toScreen(wx: number, wy: number) {
    return { x: (wx - this.cam.x) * this.cam.z + this.W / 2, y: (wy - this.cam.y) * this.cam.z + this.H / 2 };
  }

  private pick(sx: number, sy: number): Node | null {
    const p = this.toWorld(sx, sy);
    for (let i = this.drawOrder.length - 1; i >= 0; i--) {
      const n = this.drawOrder[i];
      if (n.relA < 0.3) continue;
      const s = this.nodeScale(n);
      if (Math.abs(p.x - n.x) <= (n.w * s) / 2 && Math.abs(p.y - n.y) <= (n.h * s) / 2) return n;
    }
    return null;
  }

  /** Screen rect of a node (for View Transition hand-off). */
  rectOf(id: number): DOMRect | null {
    const n = this.byId.get(id);
    if (!n) return null;
    const s = this.nodeScale(n) * this.cam.z;
    const p = this.toScreen(n.x, n.y);
    const hb = this.host.getBoundingClientRect();
    return new DOMRect(hb.left + p.x - (n.w * s) / 2, hb.top + p.y - (n.h * s) / 2, n.w * s, n.h * s);
  }

  private nodeScale(n: Node) {
    return (0.55 + 0.45 * n.relA) * (1 + 0.28 * n.hover) * (0.4 + 0.6 * easeOut(n.appear));
  }

  private bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: this.camT.z };
        this.drag = null;
        return;
      }
      const node = this.pick(e.offsetX, e.offsetY);
      this.drag = { node, sx: e.offsetX, sy: e.offsetY, lx: e.offsetX, ly: e.offsetY, moved: false, t: performance.now(), vx: 0, vy: 0 };
      this.start();
    });
    c.addEventListener('pointermove', (e) => {
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
      if (this.pinch && this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        this.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, (this.pinch.z * d) / this.pinch.d / this.camT.z, true);
        return;
      }
      const d = this.drag;
      if (d) {
        const dx = e.offsetX - d.lx, dy = e.offsetY - d.ly;
        if (Math.hypot(e.offsetX - d.sx, e.offsetY - d.sy) > 4) d.moved = true;
        const now = performance.now(), dt = Math.max(1, now - d.t);
        d.vx = (dx / this.cam.z / dt) * 16; d.vy = (dy / this.cam.z / dt) * 16;
        d.t = now; d.lx = e.offsetX; d.ly = e.offsetY;
        if (d.node) {
          const w = this.toWorld(e.offsetX, e.offsetY);
          d.node.x = d.node.tx = w.x; d.node.y = d.node.ty = w.y; d.node.vx = d.node.vy = 0;
        } else {
          this.userMoved = true;
          this.camT.x -= dx / this.cam.z; this.camT.y -= dy / this.cam.z;
          this.cam.x = this.camT.x; this.cam.y = this.camT.y;
        }
        this.start();
        return;
      }
      const n = this.pick(e.offsetX, e.offsetY);
      if (n !== this.hovered) {
        this.hovered = n;
        c.style.cursor = n ? 'pointer' : 'grab';
        this.start();
      }
      this.opts.onHover?.(n?.item ?? null, e.clientX, e.clientY);
    });
    const end = (e: PointerEvent) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      const d = this.drag;
      this.drag = null;
      if (!d) return;
      if (d.node) {
        if (!d.moved) {
          const r = this.rectOf(d.node.id);
          if (r) this.opts.onOpen(d.node.id, r);
        } else {
          // fling: keep momentum, then make the drop point its new home (moodboard arranging)
          d.node.vx = d.vx * 1.2; d.node.vy = d.vy * 1.2;
          d.node.pinned = true;
        }
      } else if (d.moved) {
        this.camT.x -= d.vx * 8; this.camT.y -= d.vy * 8; // inertial pan
      }
      this.start();
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => { this.hovered = null; this.opts.onHover?.(null, 0, 0); });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.userMoved = true;
      if (e.ctrlKey || Math.abs(e.deltaY) > 40 || e.deltaMode === 1) {
        this.zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0018)));
      } else {
        this.camT.x += e.deltaX / this.cam.z; this.camT.y += e.deltaY / this.cam.z;
      }
      this.start();
    }, { passive: false });
    c.addEventListener('dblclick', (e) => { if (!this.pick(e.offsetX, e.offsetY)) { this.userMoved = false; this.fit(); } });
    c.addEventListener('keydown', (e) => {
      const step = 80 / this.camT.z;
      if (e.key === 'ArrowLeft') this.camT.x -= step;
      else if (e.key === 'ArrowRight') this.camT.x += step;
      else if (e.key === 'ArrowUp') this.camT.y -= step;
      else if (e.key === 'ArrowDown') this.camT.y += step;
      else if (e.key === '+' || e.key === '=') this.camT.z *= 1.2;
      else if (e.key === '-') this.camT.z /= 1.2;
      else if (e.key === '0') this.fit();
      else return;
      this.start();
    });
  }

  private zoomAt(sx: number, sy: number, f: number, instant = false) {
    const before = { x: (sx - this.W / 2) / this.camT.z + this.camT.x, y: (sy - this.H / 2) / this.camT.z + this.camT.y };
    this.camT.z = Math.min(4, Math.max(0.05, this.camT.z * f));
    this.camT.x = before.x - (sx - this.W / 2) / this.camT.z;
    this.camT.y = before.y - (sy - this.H / 2) / this.camT.z;
    if (instant) this.cam = { ...this.camT };
  }

  start() {
    if (this.running || !this.visible) return;
    this.running = true;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(2.5, (now - last) / 16.67);
      last = now;
      this.time = now;
      const energy = this.step(dt);
      this.draw();
      if (this.visible && (energy > 0.02 || this.drag || this.pointers.size)) requestAnimationFrame(tick);
      else this.running = false;
    };
    requestAnimationFrame(tick);
  }

  private drawOrder: Node[] = [];

  private step(dt: number) {
    let energy = 0;
    const k = 1 - Math.pow(1 - 0.16, dt);
    const cz = this.cam.z;
    this.cam.x += (this.camT.x - this.cam.x) * k;
    this.cam.y += (this.camT.y - this.cam.y) * k;
    this.cam.z += (this.camT.z - this.cam.z) * k;
    energy += Math.abs(this.camT.x - this.cam.x) * cz + Math.abs(this.camT.y - this.cam.y) * cz + Math.abs(this.camT.z - this.cam.z) * 100;

    const N = this.nodes;
    // springs toward home/targets
    const damp = Math.pow(0.8, dt);
    for (const n of N) {
      const isDragged = this.drag?.node === n;
      if (!isDragged) {
        const ks = n.pinned ? 0 : 0.012;
        n.vx += (n.tx - n.x) * ks * dt;
        n.vy += (n.ty - n.y) * ks * dt;
      }
      const tRel = n.rel, a = 1 - Math.pow(0.86, dt);
      n.relA += (tRel - n.relA) * a;
      const th = n === this.hovered ? 1 : 0;
      n.hover += (th - n.hover) * (1 - Math.pow(0.75, dt));
      if (n.appear < 1) n.appear = Math.min(1, n.appear + 0.025 * dt);
      energy += Math.abs(tRel - n.relA) * 20 + Math.abs(th - n.hover) * 20 + (n.appear < 1 ? 1 : 0);
    }
    // collisions (spatial hash)
    const cell = BASE * 1.3;
    const grid = new Map<number, Node[]>();
    const key = (x: number, y: number) => (Math.floor(x / cell) + 32768) * 65536 + (Math.floor(y / cell) + 32768);
    for (const n of N) {
      const kk = key(n.x, n.y);
      let l = grid.get(kk);
      if (!l) grid.set(kk, (l = []));
      l.push(n);
    }
    for (const n of N) {
      if (n.relA < 0.35 && this.searchActive) continue;
      const gx = Math.floor(n.x / cell), gy = Math.floor(n.y / cell);
      const sn = this.nodeScale(n);
      for (let ix = gx - 1; ix <= gx + 1; ix++)
        for (let iy = gy - 1; iy <= gy + 1; iy++) {
          const l = grid.get((ix + 32768) * 65536 + (iy + 32768));
          if (!l) continue;
          for (const m of l) {
            if (m === n || (m.relA < 0.35 && this.searchActive)) continue;
            const sm = this.nodeScale(m);
            const minX = ((n.w * sn + m.w * sm) / 2) * 1.06 + 6, minY = ((n.h * sn + m.h * sm) / 2) * 1.06 + 6;
            const dx = n.x - m.x, dy = n.y - m.y;
            const ox = minX - Math.abs(dx), oy = minY - Math.abs(dy);
            if (ox > 0 && oy > 0) {
              // push along the axis of least overlap
              if (ox < oy) n.vx += Math.sign(dx || Math.random() - 0.5) * ox * 0.05 * dt;
              else n.vy += Math.sign(dy || Math.random() - 0.5) * oy * 0.05 * dt;
            }
          }
        }
    }
    for (const n of N) {
      if (this.drag?.node === n) continue;
      n.vx *= damp; n.vy *= damp;
      n.x += n.vx * dt; n.y += n.vy * dt;
      if (n.pinned && Math.hypot(n.vx, n.vy) < 0.05) { n.tx = n.hx = n.x; n.ty = n.hy = n.y; n.pinned = false; }
      energy += (Math.abs(n.vx) + Math.abs(n.vy)) * cz;
    }
    return energy;
  }

  private draw() {
    const { ctx, W, H, dpr, cam } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.scale(cam.z, cam.z);
    ctx.translate(-cam.x, -cam.y);

    // Nebulae: soft glow per cluster in its averaged dominant colour.
    for (const c of this.clusters) { c.cx = 0; c.cy = 0; c.r = 0; (c as any).n = 0; }
    for (const n of this.nodes) {
      const c = this.clusters[n.c];
      if (!c) continue;
      c.cx += n.hx; c.cy += n.hy; (c as any).n++;
    }
    for (const c of this.clusters) if ((c as any).n) { c.cx /= (c as any).n; c.cy /= (c as any).n; }
    for (const n of this.nodes) {
      const c = this.clusters[n.c];
      if (c) c.r = Math.max(c.r, Math.hypot(n.hx - c.cx, n.hy - c.cy));
    }
    const dim = this.searchActive ? 0.35 : 1;
    ctx.globalCompositeOperation = 'lighter';
    for (const c of this.clusters) {
      if (!(c as any).n) continue;
      const R = c.r + 160;
      const g = ctx.createRadialGradient(c.cx, c.cy, 0, c.cx, c.cy, R);
      g.addColorStop(0, `rgba(${c.rgb},${0.3 * dim})`);
      g.addColorStop(0.55, `rgba(${c.rgb},${0.11 * dim})`);
      g.addColorStop(1, `rgba(${c.rgb},0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(c.cx, c.cy, R, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';

    // Visible-only, low relevance first, hovered last.
    const pad = BASE * 2;
    const vx0 = cam.x - W / 2 / cam.z - pad, vx1 = cam.x + W / 2 / cam.z + pad;
    const vy0 = cam.y - H / 2 / cam.z - pad, vy1 = cam.y + H / 2 / cam.z + pad;
    this.drawOrder = this.nodes.filter((n) => n.x > vx0 && n.x < vx1 && n.y > vy0 && n.y < vy1);
    this.drawOrder.sort((a, b) => a.relA + a.hover * 2 - (b.relA + b.hover * 2));

    for (const n of this.drawOrder) {
      const s = this.nodeScale(n);
      const w = n.w * s, h = n.h * s;
      const x = n.x - w / 2, y = n.y - h / 2;
      const alpha = (0.1 + 0.9 * Math.pow(n.relA, 1.6)) * easeOut(n.appear);
      ctx.globalAlpha = alpha;
      if (n.hover > 0.02 || (this.searchActive && n.relA > 0.8)) {
        ctx.shadowColor = n.color;
        ctx.shadowBlur = (18 + 22 * n.hover) * cam.z;
      } else if (this.drawOrder.length < 180) {
        ctx.shadowColor = 'rgba(0,0,0,.55)';
        ctx.shadowBlur = 14 * cam.z;
      }
      if (n.bmp) ctx.drawImage(n.bmp, x, y, w, h);
      else {
        ctx.fillStyle = n.color;
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, Math.min(w, h) * 0.08);
        ctx.fill();
      }
      ctx.shadowBlur = 0;
      ctx.shadowColor = 'transparent';
      if (n.item.kind !== 'image' && cam.z > 0.35) {
        const r = 9;
        ctx.fillStyle = 'rgba(8,8,14,.72)';
        ctx.beginPath();
        ctx.arc(x + w - r - 5, y + r + 5, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.font = '600 10px Inter Variable, system-ui';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(n.item.kind === 'pdf' ? 'PDF' : '♪', x + w - r - 5, y + r + 5.5);
      }
      if (n.hover > 0.02) {
        ctx.globalAlpha = n.hover;
        ctx.strokeStyle = 'rgba(255,255,255,.85)';
        ctx.lineWidth = 1.5 / cam.z;
        ctx.beginPath();
        ctx.roundRect(x - 1, y - 1, w + 2, h + 2, Math.min(w, h) * 0.08 + 1);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();

    // Cluster labels (screen space, crisp at any zoom).
    if (cam.z < 2.2) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '600 11px Inter Variable, system-ui';
      const la = Math.min(1, (2.2 - cam.z) / 0.8) * (this.searchActive ? 0.25 : 1);
      for (const c of this.clusters) {
        if ((c as any).n < 3 || !c.label) continue;
        const p = this.toScreen(c.cx, c.cy);
        if (p.x < -100 || p.x > W + 100 || p.y < -40 || p.y > H + 40) continue;
        const text = c.label.toUpperCase();
        (ctx as any).letterSpacing = '2px';
        const tw = ctx.measureText(text).width + 22;
        ctx.globalAlpha = la;
        ctx.fillStyle = 'rgba(10,10,18,.55)';
        ctx.beginPath();
        ctx.roundRect(p.x - tw / 2, p.y - 12, tw, 24, 12);
        ctx.fill();
        ctx.strokeStyle = `rgba(${c.rgb},.6)`;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = `rgba(255,255,255,.92)`;
        ctx.fillText(text, p.x, p.y + 0.5);
        (ctx as any).letterSpacing = '0px';
      }
      ctx.globalAlpha = 1;
    }
  }
}

const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
