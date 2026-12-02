import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
};

// ONNX Runtime's 27 MB WASM binary is loaded from jsdelivr (Transformers.js sets wasmPaths)
// and cached by the service worker, so drop the unused local copy: it exceeds
// Cloudflare Pages' 25 MiB per-file limit.
const dropOrtWasm = {
  name: 'drop-ort-wasm',
  enforce: 'post' as const,
  generateBundle(_: unknown, bundle: Record<string, unknown>) {
    for (const k of Object.keys(bundle)) if (/ort-wasm.*\.wasm$/.test(k)) delete bundle[k];
  },
};

export default defineConfig({
  base: './',
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm', '@huggingface/transformers'] },
  worker: { format: 'es', plugins: () => [dropOrtWasm] },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
  plugins: [
    dropOrtWasm,
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      includeAssets: ['icons/*.svg', 'icons/*.png'],
      manifest: {
        id: './',
        name: '0Cloud — Private Media Vault',
        short_name: '0Cloud',
        description: 'A zero-cloud semantic vault for photos, design references, PDFs and voice notes. Everything is indexed on your device.',
        start_url: './',
        scope: './',
        display: 'standalone',
        display_override: ['window-controls-overlay', 'standalone'],
        background_color: '#07070b',
        theme_color: '#07070b',
        categories: ['productivity', 'photo', 'utilities'],
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'icons/icon.svg', sizes: 'any', type: 'image/svg+xml' },
        ],
        // File Handling API: let the installed app open media directly from the OS.
        file_handlers: [
          {
            action: './',
            accept: {
              'image/*': ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.bmp'],
              'application/pdf': ['.pdf'],
              'audio/*': ['.mp3', '.m4a', '.wav', '.ogg', '.webm', '.flac', '.aac'],
            },
          },
        ],
        launch_handler: { client_mode: 'focus-existing' },
      } as any,
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,wasm,mjs}'],
        maximumFileSizeToCacheInBytes: 24 * 1024 * 1024,
        navigateFallback: 'index.html',
        runtimeCaching: [
          {
            // ONNX Runtime + tesseract engine binaries (code only, never your data).
            urlPattern: ({ url }) => url.hostname === 'cdn.jsdelivr.net',
            handler: 'CacheFirst',
            options: { cacheName: 'engine-cdn', expiration: { maxEntries: 60 } },
          },
        ],
      },
    }),
  ],
});
