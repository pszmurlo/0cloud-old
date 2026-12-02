# 0Cloud

A zero-cloud semantic media vault and visual moodboard. Photos, design references, PDFs and voice notes are indexed **entirely on your device** and can be searched by concept, dominant color, extracted text or visual similarity. Nothing is ever uploaded.

## What it does

- **Open a folder** (File System Access API) or drop files. The folder handle is remembered, so new and changed files are picked up incrementally on the next visit.
- **Sees**: MobileCLIP-S0 image/text embeddings via Transformers.js, on WebGPU with an automatic WASM fallback.
- **Reads**: PDF text via pdf.js; OCR (Tesseract) for screenshots, posters and scans, triggered only when CLIP thinks an image contains text.
- **Listens**: Whisper (tiny) transcribes voice notes; the transcript is embedded into the same space.
- **Search**: one box for meaning ("foggy mountains", "invoice from Northwind"), exact words (SQLite FTS5) and colors (`#ff6a3d`, a palette picker or the EyeDropper). Scores are hubness-corrected so photos, PDFs and voice notes rank on one scale.
- **Constellation**: a physics-driven 2D canvas where items cluster by meaning (kNN graph + PCA + force layout), with auto-named clusters, drag-and-fling arranging and a "gravity lens" that pulls search hits into a spiral.
- **Masonry**: a virtualized grid with scroll-driven entrance animations.
- **Inspector**: thumbnails morph into a full-bleed sheet with the View Transitions API: palette, on-device tags, extracted text/transcript and "nearby in meaning".
- **Installable PWA** with offline support and OS file handling (open images/PDFs/audio with 0Cloud).

## Privacy model

Your files never leave the browser. The only network requests are one-time downloads of open model weights (Hugging Face) and engine binaries (ONNX Runtime and Tesseract from jsDelivr); they are cached and the app works offline afterwards. Thumbnails, previews and the SQLite database live in the Origin Private File System.

## Stack

Vite + TypeScript (no framework) · `@huggingface/transformers` · `@sqlite.org/sqlite-wasm` (OPFS SAH-pool VFS) · `pdfjs-dist` · `tesseract.js` · `vite-plugin-pwa`.

Two workers keep the UI at display refresh rate: `src/workers/ml.worker.ts` (models, thumbnails, palettes) and `src/workers/db.worker.ts` (SQLite, vector + color + FTS search, layout, clustering).

## Develop

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # outputs dist/
```

## Deploy (Cloudflare Pages)

Build command `npm run build`, output directory `dist`. `public/_headers` sets COOP/COEP (`credentialless`) for cross-origin isolation.

Best in Chromium-based browsers (WebGPU, File System Access, File Handling, EyeDropper). Firefox and Safari work with WASM inference and per-session folder picking.
