/// <reference lib="webworker" />
// Storage + retrieval worker: SQLite WASM on OPFS (SAH pool VFS), vector index,
// color index, FTS5 full-text, layout + clustering for the constellation canvas.
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { expose, emit, transfer } from '../lib/rpc';
import { hexToOklab, labDist, type Swatch } from '../lib/color';

let db: any;
let persistent = false;

export interface ItemRow {
  id: number; root: string; path: string; name: string; kind: string; mime: string;
  size: number; mtime: number; added: number; width: number; height: number;
  duration: number; pages: number; palette: Swatch[]; status: string; hasBody: boolean;
}

const items = new Map<number, ItemRow>();
const embs = new Map<number, Float32Array>();
let vocab: { words: string[]; vecs: Float32Array[] } | null = null;

// ---------- OPFS media store (thumbnails + previews) ----------
let mediaDir: FileSystemDirectoryHandle | null = null;
async function media() {
  if (!mediaDir) {
    const root = await navigator.storage.getDirectory();
    mediaDir = await root.getDirectoryHandle('media', { create: true });
  }
  return mediaDir;
}
async function writeMedia(name: string, data: ArrayBuffer) {
  const dir = await media();
  const fh = await dir.getFileHandle(name, { create: true });
  const h = await (fh as any).createSyncAccessHandle();
  try {
    h.truncate(0);
    h.write(new Uint8Array(data), { at: 0 });
    h.flush();
  } finally {
    h.close();
  }
}
async function removeMedia(name: string) {
  try { await (await media()).removeEntry(name); } catch {}
}

// ---------- SQLite ----------
async function open() {
  const sqlite3 = await sqlite3InitModule();
  try {
    const pool = await sqlite3.installOpfsSAHPoolVfs({ name: '0cloud-pool', initialCapacity: 8 });
    db = new pool.OpfsSAHPoolDb('/vault.sqlite3');
    persistent = true;
  } catch (err) {
    console.warn('OPFS unavailable, using in-memory database', err);
    db = new sqlite3.oo1.DB(':memory:', 'c');
  }
  db.exec(`
    PRAGMA journal_mode=TRUNCATE;
    PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS items(
      id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL, name TEXT, kind TEXT, mime TEXT,
      size INTEGER, mtime INTEGER, added INTEGER, width INTEGER, height INTEGER, duration REAL, pages INTEGER,
      palette TEXT, body TEXT, emb BLOB, status TEXT DEFAULT 'pending', UNIQUE(root, path));
    CREATE INDEX IF NOT EXISTS items_kind ON items(kind);
    CREATE TABLE IF NOT EXISTS roots(id TEXT PRIMARY KEY, name TEXT, kind TEXT, added INTEGER);
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v BLOB);
    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(name, body, tokenize='unicode61 remove_diacritics 2');
  `);
  const rows = db.selectObjects(`SELECT id, root, path, name, kind, mime, size, mtime, added, width, height, duration,
      pages, palette, status, emb, length(coalesce(body,'')) > 0 AS hasBody FROM items`);
  for (const r of rows) {
    if (r.emb) embs.set(r.id, toF32(r.emb));
    delete r.emb;
    r.palette = r.palette ? JSON.parse(r.palette) : [];
    r.hasBody = !!r.hasBody;
    items.set(r.id, r as ItemRow);
  }
  const v = db.selectValue(`SELECT v FROM meta WHERE k='vocab'`);
  if (v) vocab = unpackVocab(v);
}

const toF32 = (u8: Uint8Array) => new Float32Array(u8.slice().buffer);
const toU8 = (f: Float32Array) => new Uint8Array(f.buffer, f.byteOffset, f.byteLength);

function packVocab(words: string[], vecs: Float32Array[]) {
  const header = new TextEncoder().encode(JSON.stringify(words));
  const d = vecs[0].length;
  const buf = new ArrayBuffer(8 + header.length + ((4 - (header.length % 4)) % 4) + vecs.length * d * 4);
  const dv = new DataView(buf);
  dv.setUint32(0, header.length, true);
  dv.setUint32(4, d, true);
  new Uint8Array(buf, 8, header.length).set(header);
  const off = 8 + header.length + ((4 - (header.length % 4)) % 4);
  const f = new Float32Array(buf, off, vecs.length * d);
  vecs.forEach((v, i) => f.set(v, i * d));
  return new Uint8Array(buf);
}
function unpackVocab(u8: Uint8Array) {
  const buf = u8.slice().buffer;
  const dv = new DataView(buf);
  const hl = dv.getUint32(0, true), d = dv.getUint32(4, true);
  const words = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl)));
  const off = 8 + hl + ((4 - (hl % 4)) % 4);
  const vecs = words.map((_: string, i: number) => new Float32Array(buf, off + i * d * 4, d));
  return { words, vecs };
}

const dot = (a: Float32Array, b: Float32Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

// Hubness correction (CSLS-style): text-derived embeddings (transcripts, OCR) sit closer
// to *every* text query than photos do. Subtracting each item's mean similarity to its
// nearest vocabulary concepts puts photos, PDFs and voice notes on one comparable scale.
const hub = new Map<number, number>();
function hubOf(id: number) {
  let h = hub.get(id);
  if (h === undefined) {
    const e = embs.get(id);
    if (!e || !vocab) return 0;
    const sims = vocab.vecs.map((v) => dot(e, v)).sort((a, b) => b - a);
    h = sims.slice(0, 10).reduce((a, b) => a + b, 0) / 10;
    hub.set(id, h);
  }
  return h;
}

function tagsFor(e: Float32Array, n = 4) {
  if (!vocab) return [];
  const scored = vocab.words.map((w, i) => ({ w, s: dot(e, vocab!.vecs[i]) })).sort((a, b) => b.s - a.s);
  const top = scored[0].s;
  return scored.filter((x) => x.s > top - 0.035).slice(0, n).map((x) => x.w);
}

// ---------- Search ----------
interface SearchArgs {
  vector?: Float32Array | null;
  similarTo?: number | null;
  text?: string | null;
  color?: string | null;
  kinds?: string[] | null;
}

function ftsQuery(text: string) {
  const terms = text
    .toLowerCase()
    .replace(/["'*^():]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"*`).join(' OR ');
}

function search(a: SearchArgs) {
  const kinds = a.kinds && a.kinds.length ? new Set(a.kinds) : null;
  const pool = [...items.values()].filter((r) => r.status === 'done' && (!kinds || kinds.has(r.kind)));
  const score = new Map<number, number>();
  pool.forEach((r) => score.set(r.id, 0));
  let active = false;

  // 1. Semantic (CLIP joint space). Scores are z-normalised per media kind, because
  //    text->image and text->text cosine similarities live on very different scales.
  let q = a.vector ?? null;
  if (a.similarTo != null) q = embs.get(a.similarTo) ?? null;
  if (q) {
    active = true;
    const textQuery = a.similarTo == null;
    const raw: { id: number; s: number }[] = [];
    for (const r of pool) {
      const e = embs.get(r.id);
      if (!e) continue;
      raw.push({ id: r.id, s: dot(q, e) - (textQuery ? hubOf(r.id) : 0) });
    }
    const mean = raw.reduce((m, x) => m + x.s, 0) / Math.max(1, raw.length);
    const sd = Math.sqrt(raw.reduce((m, x) => m + (x.s - mean) ** 2, 0) / Math.max(1, raw.length)) || 0.02;
    for (const x of raw) score.set(x.id, (x.s - mean) / Math.max(sd, 0.012));
    if (a.similarTo != null) score.set(a.similarTo, (score.get(a.similarTo) ?? 0) + 50);
  }

  // 2. Exact words in filenames, OCR text, PDF text and transcripts (FTS5 + bm25).
  if (a.text) {
    const fq = ftsQuery(a.text);
    if (fq) {
      try {
        const hits = db.selectObjects(`SELECT rowid AS id, bm25(fts, 4.0, 1.0) AS r FROM fts WHERE fts MATCH ? ORDER BY r LIMIT 500`, [fq]);
        if (hits.length) active = true;
        for (const h of hits) if (score.has(h.id)) score.set(h.id, score.get(h.id)! + 2.2 + Math.min(2, -h.r / 4));
      } catch (err) {
        console.warn('fts', err);
      }
    }
  }

  // 3. Dominant colour proximity in OKLab.
  if (a.color) {
    active = true;
    const target = hexToOklab(a.color);
    for (const r of pool) {
      let best = 0;
      for (const sw of r.palette) {
        const d = labDist(target, sw);
        const s = Math.exp(-((d / 0.11) ** 2)) * Math.pow(Math.min(1, sw.w * 2.2), 0.6);
        if (s > best) best = s;
      }
      score.set(r.id, score.get(r.id)! + best * 5);
    }
  }

  const ranked = [...score.entries()].sort((x, y) => y[1] - x[1]);
  const ids = new Int32Array(ranked.length);
  const rel = new Float32Array(ranked.length);
  if (!active) {
    ranked.forEach(([id], i) => { ids[i] = id; rel[i] = 1; });
  } else {
    const top = ranked[0]?.[1] ?? 1;
    const k = Math.min(ranked.length, Math.max(8, Math.round(ranked.length * 0.12)));
    const cut = ranked[k - 1]?.[1] ?? 0;
    ranked.forEach(([id, s], i) => {
      ids[i] = id;
      // relevance in [0,1]: top hits ~1, cutoff ~0.5, tail fades out
      const t = (s - cut) / Math.max(0.5, top - cut);
      rel[i] = Math.max(0, Math.min(1, 0.5 + t * 0.5));
    });
  }
  return transfer({ ids, rel, active }, [ids.buffer, rel.buffer]);
}

// ---------- Layout (constellation) ----------
function layout() {
  const list = [...items.values()].filter((r) => r.status === 'done' && embs.has(r.id));
  const n = list.length;
  if (!n) return { nodes: [], clusters: [] };
  const E = list.map((r) => embs.get(r.id)!);
  const d = E[0].length;

  // kNN graph (brute force; fine up to a few thousand items).
  const K = Math.min(8, n - 1);
  const knn: { j: number; s: number }[][] = [];
  const sims = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) sims[j] = i === j ? -2 : dot(E[i], E[j]);
    const idx = Array.from({ length: n }, (_, j) => j).sort((a, b) => sims[b] - sims[a]).slice(0, K);
    knn.push(idx.map((j) => ({ j, s: sims[j] })));
    if (i % 200 === 0) emit('layout-progress', i / n);
  }

  // PCA (power iteration) for a globally meaningful starting arrangement.
  const mean = new Float32Array(d);
  E.forEach((e) => e.forEach((v, i) => (mean[i] += v / n)));
  const comps: Float32Array[] = [];
  for (let c = 0; c < 2; c++) {
    let v = new Float32Array(d).map((_, i) => Math.sin(i * (c + 1) * 1.7) + 0.01);
    for (let it = 0; it < 30; it++) {
      const nv = new Float32Array(d);
      for (const e of E) {
        let p = 0;
        for (let i = 0; i < d; i++) p += (e[i] - mean[i]) * v[i];
        for (let i = 0; i < d; i++) nv[i] += p * (e[i] - mean[i]);
      }
      for (const pc of comps) {
        const p = dot(nv, pc);
        for (let i = 0; i < d; i++) nv[i] -= p * pc[i];
      }
      let s = 0;
      for (let i = 0; i < d; i++) s += nv[i] * nv[i];
      s = Math.sqrt(s) || 1;
      v = nv.map((x) => x / s);
    }
    comps.push(v);
  }
  const spread = Math.sqrt(n) * 120;
  const P = E.map((e) => {
    let x = 0, y = 0;
    for (let i = 0; i < d; i++) {
      const c = e[i] - mean[i];
      x += c * comps[0][i];
      y += c * comps[1][i];
    }
    return [x, y];
  });
  const maxR = Math.max(1e-6, ...P.map(([x, y]) => Math.hypot(x, y)));
  const X = new Float32Array(n), Y = new Float32Array(n);
  P.forEach(([x, y], i) => { X[i] = (x / maxR) * spread; Y[i] = (y / maxR) * spread; });

  // Force-directed refinement: kNN springs + short-range repulsion (spatial hash).
  const rest = 160, cell = 220;
  for (let it = 0; it < 260; it++) {
    const cool = 1 - it / 260;
    const FX = new Float32Array(n), FY = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      for (const { j, s } of knn[i]) {
        const dx = X[j] - X[i], dy = Y[j] - Y[i];
        const dist = Math.hypot(dx, dy) || 1;
        const w = Math.max(0.05, s) * 0.06;
        const f = (dist - rest * (1.3 - s)) * w;
        FX[i] += (dx / dist) * f; FY[i] += (dy / dist) * f;
      }
      FX[i] -= X[i] * 0.002; FY[i] -= Y[i] * 0.002;
    }
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const key = `${Math.floor(X[i] / cell)},${Math.floor(Y[i] / cell)}`;
      (grid.get(key) ?? grid.set(key, []).get(key)!).push(i);
    }
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(X[i] / cell), cy = Math.floor(Y[i] / cell);
      for (let gx = cx - 1; gx <= cx + 1; gx++)
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const cellList = grid.get(`${gx},${gy}`);
          if (!cellList) continue;
          for (const j of cellList) {
            if (j === i) continue;
            const dx = X[i] - X[j], dy = Y[i] - Y[j];
            const d2 = dx * dx + dy * dy + 0.01;
            if (d2 > cell * cell) continue;
            const f = 1800 / d2;
            FX[i] += dx * f * 0.05; FY[i] += dy * f * 0.05;
          }
        }
    }
    const maxStep = 40 * cool + 2;
    for (let i = 0; i < n; i++) {
      const m = Math.hypot(FX[i], FY[i]);
      const s = m > maxStep ? maxStep / m : 1;
      X[i] += FX[i] * s; Y[i] += FY[i] * s;
    }
  }

  // Final de-overlap pass so every thumbnail has room to breathe.
  const minD = 138;
  for (let it = 0; it < 80; it++) {
    let moved = false;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const key = `${Math.floor(X[i] / minD)},${Math.floor(Y[i] / minD)}`;
      (grid.get(key) ?? grid.set(key, []).get(key)!).push(i);
    }
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(X[i] / minD), cy = Math.floor(Y[i] / minD);
      for (let gx = cx - 1; gx <= cx + 1; gx++)
        for (let gy = cy - 1; gy <= cy + 1; gy++)
          for (const j of grid.get(`${gx},${gy}`) ?? []) {
            if (j <= i) continue;
            let dx = X[j] - X[i], dy = Y[j] - Y[i];
            let d = Math.hypot(dx, dy);
            if (d >= minD) continue;
            if (d < 0.01) { dx = Math.cos(i + j); dy = Math.sin(i + j); d = 1; }
            const push = (minD - d) / 2;
            X[i] -= (dx / d) * push; Y[i] -= (dy / d) * push;
            X[j] += (dx / d) * push; Y[j] += (dy / d) * push;
            moved = true;
          }
    }
    if (!moved) break;
  }

  // Clusters: spherical k-means, named by the closest vocabulary concept.
  const k = Math.max(1, Math.min(18, Math.round(Math.sqrt(n / 2.5))));
  const cents: Float32Array[] = [];
  const step = n / k;
  for (let c = 0; c < k; c++) cents.push(Float32Array.from(E[Math.floor(c * step)]));
  const assign = new Int32Array(n);
  for (let it = 0; it < 15; it++) {
    for (let i = 0; i < n; i++) {
      let b = 0, bs = -9;
      for (let c = 0; c < k; c++) {
        const s = dot(E[i], cents[c]);
        if (s > bs) { bs = s; b = c; }
      }
      assign[i] = b;
    }
    for (let c = 0; c < k; c++) {
      const acc = new Float32Array(d);
      let cnt = 0;
      for (let i = 0; i < n; i++) if (assign[i] === c) { cnt++; for (let t = 0; t < d; t++) acc[t] += E[i][t]; }
      if (!cnt) continue;
      let s = 0;
      for (let t = 0; t < d; t++) s += acc[t] * acc[t];
      s = Math.sqrt(s) || 1;
      cents[c] = acc.map((x) => x / s);
    }
  }
  const used = new Set<string>();
  const clusters = cents.map((c, ci) => {
    const members = list.filter((_, i) => assign[i] === ci);
    let label = '';
    if (vocab && members.length) {
      const ranked = vocab.words.map((w, i) => ({ w, s: dot(c, vocab!.vecs[i]) })).sort((a, b) => b.s - a.s);
      label = (ranked.find((r) => !used.has(r.w)) ?? ranked[0]).w;
      used.add(label);
    }
    // Average dominant colour of the cluster, for its nebula glow.
    let L = 0, A = 0, B = 0, w = 0;
    for (const m of members) for (const sw of m.palette.slice(0, 2)) { L += sw.L * sw.w; A += sw.a * sw.w; B += sw.b * sw.w; w += sw.w; }
    return { id: ci, label, size: members.length, lab: w ? [L / w, A / w, B / w] : [0.6, 0, 0] };
  });

  const nodes = list.map((r, i) => ({ id: r.id, x: X[i], y: Y[i], c: assign[i] }));
  emit('layout-progress', 1);
  return { nodes, clusters };
}

// ---------- API ----------
expose({
  async open() {
    await open();
    let quota: any = null;
    try { quota = await navigator.storage.estimate(); } catch {}
    return { persistent, count: items.size, hasVocab: !!vocab, quota };
  },

  addRoot({ id, name, kind }: { id: string; name: string; kind: string }) {
    db.exec({ sql: `INSERT OR REPLACE INTO roots(id, name, kind, added) VALUES(?,?,?,?)`, bind: [id, name, kind, Date.now()] });
    return true;
  },
  roots() {
    return db.selectObjects(`SELECT r.*, (SELECT count(*) FROM items i WHERE i.root = r.id) AS count FROM roots r ORDER BY added`);
  },

  /** Register a file; returns {id, skip} where skip means it's already indexed & unchanged. */
  register(f: { root: string; path: string; name: string; kind: string; mime: string; size: number; mtime: number }) {
    const ex = db.selectObject(`SELECT id, size, mtime, status FROM items WHERE root=? AND path=?`, [f.root, f.path]);
    if (ex && ex.size === f.size && ex.mtime === f.mtime && ex.status === 'done') return { id: ex.id, skip: true };
    if (ex) {
      db.exec({ sql: `UPDATE items SET size=?, mtime=?, status='pending' WHERE id=?`, bind: [f.size, f.mtime, ex.id] });
      const r = items.get(ex.id);
      if (r) Object.assign(r, { size: f.size, mtime: f.mtime, status: 'pending' });
      return { id: ex.id, skip: false };
    }
    db.exec({
      sql: `INSERT INTO items(root, path, name, kind, mime, size, mtime, added, status) VALUES(?,?,?,?,?,?,?,?, 'pending')`,
      bind: [f.root, f.path, f.name, f.kind, f.mime, f.size, f.mtime, Date.now()],
    });
    const id = db.selectValue('SELECT last_insert_rowid()') as number;
    items.set(id, { ...f, id, added: Date.now(), width: 0, height: 0, duration: 0, pages: 0, palette: [], status: 'pending', hasBody: false });
    return { id, skip: false };
  },

  async complete(a: {
    id: number; width?: number; height?: number; duration?: number; pages?: number; palette?: Swatch[];
    body?: string; emb?: Float32Array | null; thumb?: ArrayBuffer; preview?: ArrayBuffer;
  }) {
    if (a.thumb) await writeMedia(`${a.id}.t`, a.thumb);
    if (a.preview) await writeMedia(`${a.id}.p`, a.preview);
    db.exec({
      sql: `UPDATE items SET width=?, height=?, duration=?, pages=?, palette=?, body=?, emb=?, status='done' WHERE id=?`,
      bind: [a.width ?? 0, a.height ?? 0, a.duration ?? 0, a.pages ?? 0, JSON.stringify(a.palette ?? []), a.body ?? '', a.emb ? toU8(a.emb) : null, a.id],
    });
    const r = items.get(a.id)!;
    db.exec({ sql: `DELETE FROM fts WHERE rowid=?`, bind: [a.id] });
    db.exec({ sql: `INSERT INTO fts(rowid, name, body) VALUES(?,?,?)`, bind: [a.id, r.name.replace(/[._-]+/g, ' '), a.body ?? ''] });
    Object.assign(r, { width: a.width ?? 0, height: a.height ?? 0, duration: a.duration ?? 0, pages: a.pages ?? 0, palette: a.palette ?? [], status: 'done', hasBody: !!a.body });
    if (a.emb) embs.set(a.id, a.emb);
    hub.delete(a.id);
    return r;
  },

  fail({ id, error }: { id: number; error: string }) {
    db.exec({ sql: `UPDATE items SET status='error', body=? WHERE id=?`, bind: [error, id] });
    const r = items.get(id);
    if (r) r.status = 'error';
    return true;
  },

  items() {
    return [...items.values()].filter((r) => r.status === 'done');
  },

  item({ id }: { id: number }) {
    const r = items.get(id);
    if (!r) return null;
    const body = db.selectValue(`SELECT body FROM items WHERE id=?`, [id]) ?? '';
    const e = embs.get(id);
    return { ...r, body, tags: e ? tagsFor(e) : [] };
  },

  hasVocab: () => !!vocab,
  setVocab({ words, vecs }: { words: string[]; vecs: Float32Array[] }) {
    vocab = { words, vecs };
    hub.clear();
    db.exec({ sql: `INSERT OR REPLACE INTO meta(k, v) VALUES('vocab', ?)`, bind: [packVocab(words, vecs)] });
    return true;
  },

  search,
  layout,

  stats() {
    const byKind: Record<string, number> = {};
    for (const r of items.values()) if (r.status === 'done') byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
    return { total: items.size, byKind, persistent };
  },

  async removeRoot({ id }: { id: string }) {
    const ids = db.selectObjects(`SELECT id FROM items WHERE root=?`, [id]).map((r: any) => r.id);
    db.exec({ sql: `DELETE FROM items WHERE root=?`, bind: [id] });
    db.exec({ sql: `DELETE FROM roots WHERE id=?`, bind: [id] });
    for (const i of ids) {
      db.exec({ sql: `DELETE FROM fts WHERE rowid=?`, bind: [i] });
      items.delete(i); embs.delete(i);
      await removeMedia(`${i}.t`); await removeMedia(`${i}.p`);
    }
    return ids.length;
  },

  async wipe() {
    db.exec(`DELETE FROM items; DELETE FROM roots; DELETE FROM fts;`);
    items.clear(); embs.clear();
    const root = await navigator.storage.getDirectory();
    try { await root.removeEntry('media', { recursive: true }); } catch {}
    mediaDir = null;
    return true;
  },
});
