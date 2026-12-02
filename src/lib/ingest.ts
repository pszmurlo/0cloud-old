// Import pipeline: enumerate local files and index them fully on-device.
import { get, set, del, keys } from 'idb-keyval';
import { db, ml, type Item } from './store';

export type Kind = 'image' | 'pdf' | 'audio';
const EXT: Record<string, Kind> = {
  jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image', avif: 'image', bmp: 'image', svg: 'image',
  pdf: 'pdf',
  mp3: 'audio', m4a: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', webm: 'audio', flac: 'audio', aac: 'audio',
};
export const kindOf = (name: string): Kind | null => EXT[name.split('.').pop()?.toLowerCase() ?? ''] ?? null;

export interface Entry { root: string; path: string; file?: File; handle?: FileSystemFileHandle }
export interface Progress { done: number; total: number; current?: string; stage?: string; skipped: number; failed: number }

const sessionFiles = new Map<string, File>();
type Settings = { ocr: 'smart' | 'always' | 'off'; transcribe: boolean; ocrLang: string; asrLang: string };
export const settings: Settings = Object.assign(
  { ocr: 'smart', transcribe: true, ocrLang: 'eng', asrLang: 'english' },
  JSON.parse(localStorage.getItem('0cloud.settings') || '{}'),
);
export const saveSettings = () => localStorage.setItem('0cloud.settings', JSON.stringify(settings));

// ---------- Roots ----------
export async function addDirectoryRoot(handle: FileSystemDirectoryHandle) {
  // Re-use the root if this folder was already added.
  for (const k of await keys()) {
    if (typeof k === 'string' && k.startsWith('root:')) {
      const h = await get(k);
      if (h && h.kind === 'directory' && (await h.isSameEntry(handle))) return k.slice(5);
    }
  }
  const id = crypto.randomUUID();
  await set(`root:${id}`, handle);
  await db.call('addRoot', { id, name: handle.name, kind: 'dir' });
  return id;
}

export async function addSessionRoot(name: string, kind = 'session') {
  const id = crypto.randomUUID();
  await db.call('addRoot', { id, name, kind });
  return id;
}

export async function rootHandle(id: string): Promise<FileSystemDirectoryHandle | FileSystemFileHandle | undefined> {
  return get(`root:${id}`);
}
export async function forgetRoot(id: string) {
  await del(`root:${id}`);
  await db.call('removeRoot', { id });
}

async function ensurePermission(h: FileSystemHandle, prompt: boolean) {
  const opts = { mode: 'read' } as any;
  if ((await (h as any).queryPermission?.(opts)) === 'granted') return true;
  if (!prompt) return false;
  return (await (h as any).requestPermission?.(opts)) === 'granted';
}

export async function* walk(dir: FileSystemDirectoryHandle, root: string, prefix = ''): AsyncGenerator<Entry> {
  for await (const [name, h] of (dir as any).entries() as AsyncIterable<[string, FileSystemHandle]>) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    if (h.kind === 'directory') yield* walk(h as FileSystemDirectoryHandle, root, `${prefix}${name}/`);
    else if (kindOf(name)) yield { root, path: `${prefix}${name}`, handle: h as FileSystemFileHandle };
  }
}

export async function scanRoot(id: string, prompt = false): Promise<Entry[] | null> {
  const h = await rootHandle(id);
  if (!h || h.kind !== 'directory') return null;
  if (!(await ensurePermission(h, prompt))) return null;
  const out: Entry[] = [];
  for await (const e of walk(h as FileSystemDirectoryHandle, id)) out.push(e);
  return out;
}

/** Resolve an indexed item back to its original file (needs folder permission). */
export async function originalFile(item: Item, prompt = true): Promise<File | null> {
  const s = sessionFiles.get(`${item.root}/${item.path}`);
  if (s) return s;
  const h = await rootHandle(item.root);
  if (!h) return null;
  if (!(await ensurePermission(h, prompt))) return null;
  try {
    if (h.kind === 'file') return await (h as FileSystemFileHandle).getFile();
    let cur: FileSystemDirectoryHandle = h as FileSystemDirectoryHandle;
    const parts = item.path.split('/');
    for (const p of parts.slice(0, -1)) cur = await cur.getDirectoryHandle(p);
    return await (await cur.getFileHandle(parts[parts.length - 1])).getFile();
  } catch {
    return null;
  }
}

// ---------- Per-kind processing ----------
let pdfjs: typeof import('pdfjs-dist') | null = null;
async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import('pdfjs-dist');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).href;
  }
  return pdfjs;
}

let ocrWorker: Promise<any> | null = null;
async function ocr(blob: Blob): Promise<string> {
  if (!ocrWorker) {
    ocrWorker = import('tesseract.js').then((T) => T.createWorker(settings.ocrLang || 'eng', 1, { logger: () => {} }));
  }
  const w = await ocrWorker;
  const { data } = await w.recognize(blob);
  // Keep confident words only; tesseract hallucinates on photos.
  const words = (data.text || '').split(/\s+/).filter((t: string) => /[\p{L}\p{N}]{2,}/u.test(t));
  return words.length >= 3 ? data.text.replace(/\s+/g, ' ').trim() : '';
}

let textProbe: Float32Array[] | null = null;
async function looksLikeText(e: Float32Array) {
  if (!textProbe)
    textProbe = await ml.call('embedTexts', {
      texts: ['a screenshot of text', 'a document with printed text', 'a poster with typography and words', 'a photo of a scene', 'a picture of objects', 'an abstract image'],
    });
  const s = textProbe!.map((p) => p.reduce((acc, v, i) => acc + v * e[i], 0));
  return Math.max(s[0], s[1], s[2]) > Math.max(s[3], s[4], s[5]) + 0.005;
}

function blend(a: Float32Array | null, b: Float32Array | null, wa = 0.5) {
  if (!a) return b;
  if (!b) return a;
  const out = new Float32Array(a.length);
  let s = 0;
  for (let i = 0; i < a.length; i++) { out[i] = a[i] * wa + b[i] * (1 - wa); s += out[i] * out[i]; }
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < a.length; i++) out[i] /= s;
  return out;
}

async function rasterizeSvg(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || 1024, h = img.naturalHeight || 1024;
    const s = 1600 / Math.max(w, h);
    const c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(h * s);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function processImageFile(file: File, stage: (s: string) => void) {
  stage('Seeing');
  const blob = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg') ? await rasterizeSvg(file) : file;
  const r = await ml.call('processImage', { blob });
  let body = '';
  if (settings.ocr !== 'off' && r.embedding && (settings.ocr === 'always' || (await looksLikeText(r.embedding)))) {
    stage('Reading text');
    try { body = await ocr(r.preview); } catch (err) { console.warn('ocr failed', err); }
  }
  let emb = r.embedding;
  if (body.length > 40) emb = blend(emb, await ml.call('embedLongText', { text: body }), 0.75);
  return { width: r.width, height: r.height, palette: r.palette, thumb: r.thumb, preview: r.preview, emb, body };
}

async function processPdfFile(file: File, stage: (s: string) => void) {
  stage('Opening PDF');
  const lib = await loadPdfjs();
  const task = lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false } as any);
  const doc = await task.promise;
  try {
    const page = await doc.getPage(1);
    const vp0 = page.getViewport({ scale: 1 });
    const scale = 1400 / Math.max(vp0.width, vp0.height);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, canvas } as any).promise;
    const blob: Blob = await new Promise((r) => canvas.toBlob((b) => r(b!), 'image/png'));
    stage('Seeing');
    const r = await ml.call('processImage', { blob });
    stage('Reading text');
    let text = '';
    for (let p = 1; p <= Math.min(doc.numPages, 30) && text.length < 60000; p++) {
      const pg = p === 1 ? page : await doc.getPage(p);
      const tc = await pg.getTextContent();
      text += tc.items.map((i: any) => i.str).join(' ') + '\n';
    }
    text = text.replace(/[ \t]+/g, ' ').trim();
    if (text.length < 20 && settings.ocr !== 'off') {
      stage('OCR (scanned PDF)');
      try { text = await ocr(blob); } catch {}
    }
    const temb = text ? await ml.call('embedLongText', { text: `${file.name.replace(/\.pdf$/i, '')}. ${text}` }) : null;
    return {
      width: r.width, height: r.height, palette: r.palette, thumb: r.thumb, preview: r.preview,
      pages: doc.numPages, body: text, emb: blend(r.embedding, temb, 0.45),
    };
  } finally {
    task.destroy();
  }
}

function hashHue(s: string) {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

/** Generative waveform artwork used as the audio thumbnail. */
async function waveformArt(pcm: Float32Array, name: string): Promise<Blob> {
  const W = 800, H = 800;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  const hue = hashHue(name);
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, `hsl(${hue} 70% 14%)`);
  g.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 8%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W * 0.5, H * 0.5, 10, W * 0.5, H * 0.5, W * 0.6);
  glow.addColorStop(0, `hsla(${hue} 90% 60% / .35)`);
  glow.addColorStop(1, 'transparent');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  const bars = 72, cx = W / 2, cy = H / 2, R = 150;
  const seg = Math.max(1, Math.floor(pcm.length / bars));
  for (let i = 0; i < bars; i++) {
    let m = 0;
    for (let j = i * seg; j < (i + 1) * seg && j < pcm.length; j += 8) m = Math.max(m, Math.abs(pcm[j]));
    const len = 20 + Math.pow(m, 0.6) * 200;
    const a = (i / bars) * Math.PI * 2 - Math.PI / 2;
    ctx.strokeStyle = `hsl(${(hue + (i / bars) * 90) % 360} 95% 68%)`;
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R);
    ctx.lineTo(cx + Math.cos(a) * (R + len), cy + Math.sin(a) * (R + len));
    ctx.stroke();
  }
  ctx.fillStyle = 'rgba(255,255,255,.92)';
  ctx.beginPath();
  ctx.arc(cx, cy, 26, 0, Math.PI * 2);
  ctx.fill();
  return new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
}

async function processAudioFile(file: File, stage: (s: string) => void) {
  stage('Listening');
  const ac = new AudioContext({ sampleRate: 16000 });
  let pcm: Float32Array, duration: number;
  try {
    const buf = await ac.decodeAudioData(await file.arrayBuffer());
    duration = buf.duration;
    pcm = new Float32Array(buf.length);
    for (let ch = 0; ch < buf.numberOfChannels; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < d.length; i++) pcm[i] += d[i] / buf.numberOfChannels;
    }
  } finally {
    ac.close();
  }
  const art = await waveformArt(pcm, file.name);
  const r = await ml.call('processImage', { blob: art, wantEmbedding: false });
  let body = '';
  if (settings.transcribe) {
    stage('Transcribing');
    const clip = pcm.subarray(0, 16000 * 60 * 10); // first 10 minutes
    try {
      body = (await ml.call('transcribe', { pcm: clip.slice(), language: settings.asrLang })).text;
    } catch (err) {
      console.warn('transcription failed', err);
    }
  }
  const emb = await ml.call('embedLongText', { text: body || file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ') });
  return { width: r.width, height: r.height, palette: r.palette, thumb: r.thumb, preview: r.preview, duration, body, emb };
}

// ---------- Queue ----------
export async function ingest(entries: Entry[], onItem: (it: Item) => void, onProgress: (p: Progress) => void) {
  const p: Progress = { done: 0, total: entries.length, skipped: 0, failed: 0 };
  onProgress(p);
  for (const e of entries) {
    try {
      const file = e.file ?? (await e.handle!.getFile());
      if (e.file) sessionFiles.set(`${e.root}/${e.path}`, e.file);
      const kind = kindOf(file.name)!;
      p.current = file.name;
      const reg = await db.call('register', {
        root: e.root, path: e.path, name: file.name, kind, mime: file.type, size: file.size, mtime: file.lastModified,
      });
      if (reg.skip) {
        p.skipped++;
      } else {
        const stage = (s: string) => { p.stage = s; onProgress(p); };
        try {
          const r: any =
            kind === 'image' ? await processImageFile(file, stage)
            : kind === 'pdf' ? await processPdfFile(file, stage)
            : await processAudioFile(file, stage);
          const thumb = await (r.thumb as Blob).arrayBuffer();
          const preview = r.preview === r.thumb ? undefined : await (r.preview as Blob).arrayBuffer();
          const rec = await db.call('complete', {
            id: reg.id, width: r.width, height: r.height, duration: r.duration, pages: r.pages,
            palette: r.palette, body: r.body, emb: r.emb, thumb, preview,
          }, [thumb, ...(preview ? [preview] : [])]);
          onItem(rec);
        } catch (err: any) {
          console.warn('failed to index', file.name, err);
          p.failed++;
          await db.call('fail', { id: reg.id, error: String(err?.message ?? err) });
        }
      }
    } catch (err) {
      console.warn('read failed', e.path, err);
      p.failed++;
    }
    p.done++;
    onProgress(p);
  }
  p.current = undefined;
  onProgress(p);
  return p;
}

export function entriesFromFiles(root: string, files: File[]): Entry[] {
  return files
    .filter((f) => kindOf(f.name))
    .map((f) => ({ root, path: (f as any).webkitRelativePath || f.name, file: f }));
}
