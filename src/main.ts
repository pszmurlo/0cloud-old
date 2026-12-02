import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles.css';
import { db, ml, forgetMedia, forgetBitmap, type Item } from './lib/store';
import {
  addDirectoryRoot, addSessionRoot, entriesFromFiles, forgetRoot, ingest, kindOf, rootHandle, scanRoot,
  settings, saveSettings, walk, type Entry, type Progress,
} from './lib/ingest';
import { VOCAB, promptFor } from './lib/vocab';
import { Constellation } from './ui/constellation';
import { Masonry } from './ui/masonry';
import { Inspector } from './ui/inspector';
import { set } from 'idb-keyval';

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const html = document.documentElement;

// ---------------- State ----------------
let items: Item[] = [];
let view: 'map' | 'grid' = (localStorage.getItem('0cloud.view') as any) || 'map';
const query = { text: '', color: '' as string, kinds: [] as string[], similarTo: null as number | null };
let lastResult: { ids: Int32Array; rel: Float32Array; active: boolean } | null = null;
let indexing = false;

// ---------------- Views ----------------
const mapHost = $('#map-host'), gridHost = $('#grid-host');
const tooltip = $('#tooltip');
const map = new Constellation(mapHost, {
  onOpen: (id) => inspector.open(id),
  onHover: (it, x, y) => {
    if (!it) { tooltip.classList.remove('on'); return; }
    tooltip.textContent = it.name;
    tooltip.style.transform = `translate(${x + 14}px, ${y + 16}px)`;
    tooltip.classList.add('on');
  },
});
const grid = new Masonry(gridHost, { onOpen: (id) => inspector.open(id) });

const inspector = new Inspector({
  sourceFor: (id) => {
    if (view === 'grid') return { el: grid.tileFor(id)?.querySelector('img') as HTMLElement | null };
    return { rect: map.rectOf(id) };
  },
  onSearchColor: (hex) => setColor(hex),
  onSearchText: (q) => { qInput.value = q; query.text = q; query.similarTo = null; runSearch(); },
  onSimilar: (id) => { query.similarTo = id; query.text = ''; qInput.value = ''; setSimilarChip(id); runSearch(); },
  onShowInMap: (id) => { setView('map'); setTimeout(() => map.focus(id), 50); },
  neighbours: (id) => {
    const order = currentOrder();
    const i = order.indexOf(id);
    return { prev: i > 0 ? order[i - 1] : null, next: i >= 0 && i < order.length - 1 ? order[i + 1] : null };
  },
});

function currentOrder(): number[] {
  if (lastResult?.active) return Array.from(lastResult.ids).filter((_, i) => lastResult!.rel[i] >= 0.55);
  return items.map((i) => i.id);
}

function setView(v: 'map' | 'grid') {
  view = v;
  localStorage.setItem('0cloud.view', v);
  const apply = () => {
    html.dataset.view = v;
    document.querySelectorAll<HTMLElement>('.toggle [role=tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === v)));
    map.setVisible(v === 'map');
    $('#map-hint').hidden = v !== 'map' || !items.length;
  };
  const d = document as any;
  if (d.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches) d.startViewTransition(apply);
  else apply();
}
document.querySelectorAll<HTMLElement>('.toggle [role=tab]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view as any)));

function refreshGrid() {
  if (lastResult?.active) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const rel = new Map<number, number>();
    const list: Item[] = [];
    lastResult.ids.forEach((id, i) => {
      const it = byId.get(id);
      if (it && lastResult!.rel[i] >= 0.5) { list.push(it); rel.set(id, lastResult!.rel[i]); }
    });
    grid.setItems(list, rel);
  } else {
    const kinds = query.kinds;
    grid.setItems(kinds.length ? items.filter((i) => kinds.includes(i.kind)) : items);
  }
}

function updateEmpty() {
  const empty = !items.length && !indexing;
  $('#empty').hidden = !empty;
  html.classList.toggle('is-empty', empty);
  $('#map-hint').hidden = empty || view !== 'map';
  const counts = items.reduce((m, i) => ((m[i.kind] = (m[i.kind] ?? 0) + 1), m), {} as Record<string, number>);
  $('#st-count').textContent = items.length
    ? [`${items.length} items`, counts.image && `${counts.image} images`, counts.pdf && `${counts.pdf} PDFs`, counts.audio && `${counts.audio} voice`].filter(Boolean).join(' · ')
    : 'Empty vault';
}

let layoutTimer = 0;
async function relayout() {
  const layout = await db.call('layout');
  map.setLayout(items, layout);
}
function scheduleLayout(delay = 600) {
  clearTimeout(layoutTimer);
  layoutTimer = window.setTimeout(relayout, delay);
}

// ---------------- Search ----------------
const qInput = $<HTMLInputElement>('#q');
let searchSeq = 0;
let searchTimer = 0;
const textVecCache = new Map<string, Float32Array>();

async function queryVector(text: string) {
  let v = textVecCache.get(text);
  if (!v) {
    const [a, b] = await ml.call<Float32Array[]>('embedTexts', { texts: [text, promptFor(text)] });
    v = new Float32Array(a.length);
    let s = 0;
    for (let i = 0; i < a.length; i++) { v[i] = a[i] + b[i]; s += v[i] * v[i]; }
    s = Math.sqrt(s);
    for (let i = 0; i < v.length; i++) v[i] /= s;
    textVecCache.set(text, v);
  }
  return v;
}

async function runSearch() {
  const seq = ++searchSeq;
  let text = query.text.trim();
  // inline #hex colours in the query
  const hex = text.match(/#([0-9a-f]{6}|[0-9a-f]{3})\b/i);
  if (hex) { setColor('#' + hex[1], false); text = text.replace(hex[0], '').trim(); }
  html.classList.toggle('searching', !!(text || query.color || query.similarTo != null || query.kinds.length));
  let vector: Float32Array | null = null;
  if (text) {
    html.classList.add('thinking');
    try { vector = await queryVector(text); } finally { html.classList.remove('thinking'); }
  }
  if (seq !== searchSeq) return;
  const res = await db.call('search', { vector, text: text || null, color: query.color || null, kinds: query.kinds, similarTo: query.similarTo });
  if (seq !== searchSeq) return;
  // A kind filter alone isn't a "relevance" search: just hide the others.
  const active = res.active || query.kinds.length > 0;
  if (!res.active && query.kinds.length) res.rel.fill(1);
  lastResult = { ids: res.ids, rel: res.rel, active };
  map.setRelevance(res.ids, res.rel, active);
  refreshGrid();
}

qInput.addEventListener('input', () => {
  query.text = qInput.value;
  if (query.text) { query.similarTo = null; clearSimilarChip(); }
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(runSearch, 160);
});
qInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { qInput.value = ''; query.text = ''; clearColor(); query.similarTo = null; clearSimilarChip(); runSearch(); qInput.blur(); }
});
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); qInput.focus(); qInput.select(); }
  else if (e.key === '/' && document.activeElement === document.body) { e.preventDefault(); qInput.focus(); }
});
if (!/Mac|iPhone|iPad/.test(navigator.platform)) $('.search-kbd').textContent = 'Ctrl K';

document.querySelectorAll<HTMLElement>('.filters .seg').forEach((b) =>
  b.addEventListener('click', () => {
    document.querySelectorAll('.filters .seg').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    query.kinds = b.dataset.kind ? [b.dataset.kind] : [];
    runSearch();
  }),
);

// Similar-to chip shown in the search field
function setSimilarChip(id: number) {
  const it = items.find((i) => i.id === id);
  qInput.placeholder = it ? `Similar to “${it.name}” · Esc to clear` : 'Similar items';
  html.classList.add('similar-mode');
}
function clearSimilarChip() {
  qInput.placeholder = 'Search by meaning, text or #color…';
  html.classList.remove('similar-mode');
}

// ---------------- Colour search ----------------
const SWATCHES = ['#e8443a', '#ff8a3d', '#f6c945', '#b5d33d', '#3fbf74', '#2bb5a8', '#38a6f0', '#3d5afe', '#7b5cff', '#c45cf2', '#ff6fb5', '#f2e6d8', '#c9a27e', '#7a5a43', '#8b9199', '#222428'];
const cpGrid = $('#cp-grid');
for (const c of SWATCHES) {
  const b = document.createElement('button');
  b.style.setProperty('--c', c);
  b.title = c;
  b.addEventListener('click', () => { setColor(c); ($('#color-pop') as any).hidePopover(); });
  cpGrid.appendChild(b);
}
$<HTMLInputElement>('#cp-input').addEventListener('change', (e) => setColor((e.target as HTMLInputElement).value));
if ('EyeDropper' in window) {
  const eye = $('#cp-eye');
  eye.hidden = false;
  eye.addEventListener('click', async () => {
    try {
      const r = await new (window as any).EyeDropper().open();
      setColor(r.sRGBHex);
      ($('#color-pop') as any).hidePopover();
    } catch {}
  });
}
function setColor(hex: string, run = true) {
  query.color = hex;
  const chip = $('#search-color');
  chip.hidden = false;
  (chip.querySelector('i') as HTMLElement).style.background = hex;
  chip.title = hex;
  if (run) runSearch();
}
function clearColor() {
  query.color = '';
  $('#search-color').hidden = true;
}
$('#search-color button').addEventListener('click', () => { clearColor(); runSearch(); });

// ---------------- Status / progress ----------------
const pg = { box: $('#st-progress'), title: $('#pg-title'), detail: $('#pg-detail'), bar: $('#pg-bar') };
const modelBytes = new Map<string, { loaded: number; total: number }>();
let modelShown = false;
ml.on('model-progress', (p) => {
  if (!p.file || !/\.onnx|\.onnx_data/.test(p.file)) return;
  modelBytes.set(p.scope + p.file, { loaded: p.loaded, total: p.total });
  let l = 0, t = 0;
  for (const v of modelBytes.values()) { l += v.loaded; t += v.total; }
  const done = l >= t - 1;
  if (!indexing) {
    pg.box.hidden = done;
    pg.title.textContent = 'Downloading on-device model';
    pg.detail.textContent = `${(l / 1e6).toFixed(0)} / ${(t / 1e6).toFixed(0)} MB · one time, then works offline`;
    pg.bar.style.width = `${(l / Math.max(1, t)) * 100}%`;
  } else if (!done) {
    pg.detail.textContent = `Fetching model ${(l / 1e6).toFixed(0)} / ${(t / 1e6).toFixed(0)} MB (one time)`;
  }
  modelShown = !done;
});
ml.on('device', (d) => setEngine(d.device));
function setEngine(device: string) {
  const el = $('#st-engine');
  el.textContent = device === 'webgpu' ? 'WebGPU' : 'WASM';
  el.className = `pill engine ${device}`;
  el.title = device === 'webgpu' ? 'AI runs on your GPU' : 'AI runs on your CPU (WebGPU unavailable)';
}

function onProgress(p: Progress) {
  pg.box.hidden = false;
  pg.title.textContent = p.done < p.total ? `Indexing ${p.done + 1} of ${p.total}` : `Indexed ${p.total - p.skipped - p.failed} new`;
  if (!modelShown) pg.detail.textContent = p.current ? `${p.stage ?? 'Reading'} · ${p.current}` : p.failed ? `${p.failed} could not be read` : 'Done';
  pg.bar.style.width = `${(p.done / Math.max(1, p.total)) * 100}%`;
}

function toast(msg: string, ms = 4200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}
window.addEventListener('toast', (e: any) => toast(e.detail));

// ---------------- Import ----------------
let vocabReady: Promise<void> | null = null;
function ensureVocab() {
  if (!vocabReady)
    vocabReady = (async () => {
      if (await db.call('hasVocab')) return;
      const vecs = await ml.call<Float32Array[]>('embedTexts', { texts: VOCAB.map(promptFor) });
      await db.call('setVocab', { words: VOCAB, vecs });
    })();
  return vocabReady;
}

const queue: Entry[][] = [];
async function runIngest(entries: Entry[]) {
  if (!entries.length) return toast('No supported files found (images, PDFs, audio).');
  queue.push(entries);
  if (indexing) return;
  indexing = true;
  updateEmpty();
  html.classList.add('indexing');
  ensureVocab();
  let sinceLayout = 0;
  try {
    while (queue.length) {
      const batch = queue.shift()!;
      await ingest(
        batch,
        (it) => {
          const i = items.findIndex((x) => x.id === it.id);
          forgetMedia(it.id); forgetBitmap(it.id);
          if (i >= 0) items[i] = it; else items.push(it);
          map.addItem(it);
          updateEmpty();
          if (++sinceLayout >= Math.max(12, items.length * 0.25)) { sinceLayout = 0; scheduleLayout(0); }
          if (!lastResult?.active) refreshGridSoon();
        },
        onProgress,
      );
    }
  } finally {
    indexing = false;
    html.classList.remove('indexing');
    await ensureVocab();
    await relayout();
    if (query.text || query.color || query.similarTo != null) runSearch(); else refreshGrid();
    updateEmpty();
    setTimeout(() => (pg.box.hidden = true), 2500);
  }
}
let gridSoon = 0;
function refreshGridSoon() {
  clearTimeout(gridSoon);
  gridSoon = window.setTimeout(refreshGrid, 400);
}

async function pickFolder() {
  if ('showDirectoryPicker' in window) {
    try {
      const h = await (window as any).showDirectoryPicker({ id: '0cloud', mode: 'read' });
      const root = await addDirectoryRoot(h);
      const entries: Entry[] = [];
      pg.box.hidden = false; pg.title.textContent = 'Scanning folder'; pg.detail.textContent = h.name; pg.bar.style.width = '0%';
      for await (const e of walk(h, root)) entries.push(e);
      runIngest(entries);
    } catch (err: any) {
      if (err?.name !== 'AbortError') toast(`Couldn't open folder: ${err?.message ?? err}`);
    }
  } else {
    $<HTMLInputElement>('#dir-input').click();
  }
}
$('#add-btn').addEventListener('click', pickFolder);
$('#empty-add').addEventListener('click', pickFolder);
$('#empty-files').addEventListener('click', () => $<HTMLInputElement>('#file-input').click());
for (const id of ['#dir-input', '#file-input']) {
  $<HTMLInputElement>(id).addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const files = [...(input.files ?? [])];
    if (!files.length) return;
    const name = (files[0] as any).webkitRelativePath?.split('/')[0] || 'Picked files';
    const root = await addSessionRoot(name);
    runIngest(entriesFromFiles(root, files));
    input.value = '';
  });
}

// Drag & drop (folders become persistent roots where the browser allows it)
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; html.classList.add('dropping'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; html.classList.remove('dropping'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  html.classList.remove('dropping');
  const dt = e.dataTransfer;
  if (!dt) return;
  const entries: Entry[] = [];
  const loose: File[] = [];
  const handles = await Promise.all(
    [...dt.items].filter((i) => i.kind === 'file').map((i) => ((i as any).getAsFileSystemHandle?.() as Promise<FileSystemHandle | null>) ?? null),
  );
  if (handles.some(Boolean)) {
    for (const h of handles) {
      if (!h) continue;
      if (h.kind === 'directory') {
        const root = await addDirectoryRoot(h as FileSystemDirectoryHandle);
        for await (const en of walk(h as FileSystemDirectoryHandle, root)) entries.push(en);
      } else if (kindOf(h.name)) {
        const root = crypto.randomUUID();
        await set(`root:${root}`, h);
        await db.call('addRoot', { id: root, name: h.name, kind: 'file' });
        entries.push({ root, path: h.name, handle: h as FileSystemFileHandle });
      }
    }
  } else {
    loose.push(...[...dt.files]);
  }
  if (loose.length) entries.push(...entriesFromFiles(await addSessionRoot('Dropped files'), loose));
  runIngest(entries);
});

// File Handling API: files opened with the installed app from the OS.
if ('launchQueue' in window) {
  (window as any).launchQueue.setConsumer(async (params: any) => {
    if (!params.files?.length) return;
    const entries: Entry[] = [];
    for (const h of params.files as FileSystemFileHandle[]) {
      const root = crypto.randomUUID();
      await set(`root:${root}`, h);
      await db.call('addRoot', { id: root, name: h.name, kind: 'file' });
      entries.push({ root, path: h.name, handle: h });
    }
    await runIngest(entries);
    const first = items.find((i) => i.root === entries[0].root);
    if (first) inspector.open(first.id);
  });
}

// ---------------- Settings ----------------
const dlg = $<HTMLDialogElement>('#settings');
$('#settings-btn').addEventListener('click', async () => {
  await renderRoots();
  const info = await ml.call('init');
  const st = await db.call('stats');
  let quota = '';
  try {
    const q = await navigator.storage.estimate();
    quota = `${((q.usage ?? 0) / 1e6).toFixed(0)} MB used`;
  } catch {}
  $('#engine-info').innerHTML = `
    <dt>Inference</dt><dd>${info.device === 'webgpu' ? 'WebGPU (GPU)' : 'WebAssembly (CPU)'}</dd>
    <dt>Vision model</dt><dd>MobileCLIP-S0 · Whisper tiny · Tesseract</dd>
    <dt>Database</dt><dd>SQLite WASM · ${st.persistent ? 'OPFS (persistent)' : 'memory (not persistent)'}</dd>
    <dt>Isolation</dt><dd>${crossOriginIsolated ? 'cross-origin isolated' : 'standard'}</dd>
    <dt>Storage</dt><dd>${quota}</dd>`;
  $<HTMLSelectElement>('#set-ocr').value = settings.ocr;
  $<HTMLInputElement>('#set-lang').value = settings.ocrLang;
  $<HTMLInputElement>('#set-asr').checked = settings.transcribe;
  $<HTMLSelectElement>('#set-asr-lang').value = settings.asrLang;
  dlg.showModal();
});
$('#set-ocr').addEventListener('change', (e) => { settings.ocr = (e.target as HTMLSelectElement).value as any; saveSettings(); });
$('#set-lang').addEventListener('change', (e) => { settings.ocrLang = (e.target as HTMLInputElement).value.trim() || 'eng'; saveSettings(); });
$('#set-asr-lang').addEventListener('change', (e) => { settings.asrLang = (e.target as HTMLSelectElement).value; saveSettings(); });
$('#set-asr').addEventListener('change', (e) => { settings.transcribe = (e.target as HTMLInputElement).checked; saveSettings(); });
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

async function renderRoots() {
  const roots: any[] = await db.call('roots');
  const ul = $('#roots');
  ul.replaceChildren();
  if (!roots.length) ul.innerHTML = '<li class="muted">No folders yet.</li>';
  for (const r of roots) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'root-name';
    name.textContent = r.name;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = `${r.count} items · ${r.kind === 'dir' ? 'folder' : r.kind === 'file' ? 'file' : 'this session only'}`;
    li.append(name, meta);
    if (r.kind === 'dir') {
      const rescan = document.createElement('button');
      rescan.type = 'button';
      rescan.className = 'mini';
      rescan.textContent = 'Rescan';
      rescan.addEventListener('click', async () => {
        const e = await scanRoot(r.id, true);
        if (e) { dlg.close(); runIngest(e); } else toast('Permission to read that folder was not granted.');
      });
      li.appendChild(rescan);
    }
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'mini danger';
    rm.textContent = 'Remove';
    rm.addEventListener('click', async () => {
      await forgetRoot(r.id);
      items = items.filter((i) => i.root !== r.id);
      map.removeAll();
      await relayout();
      refreshGrid(); updateEmpty(); renderRoots();
    });
    li.appendChild(rm);
    ul.appendChild(li);
  }
}

$('#wipe').addEventListener('click', async () => {
  if (!confirm('Erase the whole index, thumbnails and transcripts from this device? Your original files are not touched.')) return;
  await db.call('wipe');
  items = [];
  map.removeAll();
  refreshGrid(); updateEmpty();
  dlg.close();
  toast('Vault erased. Your original files were not touched.');
});

// ---------------- Boot ----------------
async function boot() {
  html.dataset.view = view;
  setView(view);
  const [opened, info] = await Promise.all([db.call('open'), ml.call('init')]);
  setEngine(info.device);
  if (!opened.persistent) toast('This browser cannot persist the vault (no OPFS). It will reset when you close the tab.', 7000);
  try { await navigator.storage.persist?.(); } catch {}
  items = await db.call('items');
  updateEmpty();
  if (items.length) {
    refreshGrid();
    await relayout();
  }
  // Warm the text model in the background so the first search is instant.
  if (items.length) setTimeout(() => ml.call('embedTexts', { texts: ['warm up'] }).catch(() => {}), 1500);

  // Quietly pick up new/changed files in folders that still have permission.
  const roots: any[] = await db.call('roots');
  for (const r of roots) {
    if (r.kind !== 'dir') continue;
    const h = await rootHandle(r.id);
    if (!h) continue;
    const entries = await scanRoot(r.id, false).catch(() => null);
    if (entries?.length) runIngest(entries);
  }
}
boot().catch((err) => {
  console.error(err);
  toast(`Startup failed: ${err?.message ?? err}`, 10000);
});

// ---------------- PWA ----------------
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  import('virtual:pwa-register').then(({ registerSW }) => registerSW({ immediate: true })).catch(() => {});
}
