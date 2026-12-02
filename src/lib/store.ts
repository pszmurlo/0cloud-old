// Main-thread facade over the two workers + OPFS media reads.
import { RpcClient } from './rpc';
import type { Swatch } from './color';

export interface Item {
  id: number; root: string; path: string; name: string; kind: 'image' | 'pdf' | 'audio';
  mime: string; size: number; mtime: number; added: number; width: number; height: number;
  duration: number; pages: number; palette: Swatch[]; status: string; hasBody: boolean;
}
export interface ItemDetail extends Item { body: string; tags: string[] }

export const db = new RpcClient(new Worker(new URL('../workers/db.worker.ts', import.meta.url), { type: 'module' }));
export const ml = new RpcClient(new Worker(new URL('../workers/ml.worker.ts', import.meta.url), { type: 'module' }));

// ---- OPFS media (thumbnails/previews written by the db worker) ----
let mediaDir: Promise<FileSystemDirectoryHandle> | null = null;
const urlCache = new Map<string, Promise<string | null>>();

function dir() {
  if (!mediaDir) mediaDir = navigator.storage.getDirectory().then((r) => r.getDirectoryHandle('media', { create: true }));
  return mediaDir;
}

export function mediaUrl(id: number, variant: 't' | 'p' = 't'): Promise<string | null> {
  const key = `${id}.${variant}`;
  let p = urlCache.get(key);
  if (!p) {
    p = dir()
      .then((d) => d.getFileHandle(key))
      .then((h) => h.getFile())
      .then((f) => URL.createObjectURL(f))
      .catch(() => (variant === 'p' ? mediaUrl(id, 't') : null));
    urlCache.set(key, p);
  }
  return p;
}

export function forgetMedia(id: number) {
  for (const v of ['t', 'p']) {
    const k = `${id}.${v}`;
    urlCache.get(k)?.then((u) => u && URL.revokeObjectURL(u));
    urlCache.delete(k);
  }
}

const bitmapCache = new Map<number, Promise<ImageBitmap | null>>();
/** Rounded, pre-baked bitmap for the canvas renderer. */
export function thumbBitmap(id: number, size = 160): Promise<ImageBitmap | null> {
  let p = bitmapCache.get(id);
  if (!p) {
    p = (async () => {
      try {
        const d = await dir();
        const f = await (await d.getFileHandle(`${id}.t`)).getFile();
        const src = await createImageBitmap(f);
        const s = size / Math.max(src.width, src.height);
        const w = Math.max(1, Math.round(src.width * s)), h = Math.max(1, Math.round(src.height * s));
        const c = new OffscreenCanvas(w, h);
        const ctx = c.getContext('2d')!;
        const r = Math.min(w, h) * 0.08;
        ctx.beginPath();
        ctx.roundRect(0, 0, w, h, r);
        ctx.clip();
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(src, 0, 0, w, h);
        src.close();
        return c.transferToImageBitmap();
      } catch {
        return null;
      }
    })();
    bitmapCache.set(id, p);
  }
  return p;
}
export function forgetBitmap(id: number) { bitmapCache.delete(id); }
