import { defineConfig } from 'vite';
import { VitePWA, type VitePWAOptions } from 'vite-plugin-pwa';

// Repo name on GitHub Pages; dev server stays at '/'.
const BASE = '/pea-emeter-reader/';
export const pwa: Partial<VitePWAOptions> = {
  registerType: 'prompt', // an update must not reload the page in the middle of a read (src/ui/pwa.ts)
  includeAssets: ['icon.svg'],
  workbox: { importScripts: ['sw-takeover.js'] },
  manifest: {
    name: 'PEA E-Meter Reader',
    short_name: 'E-Meter',
    description: 'อ่านมิเตอร์ กฟภ. ผ่าน Bluetooth (อ่านอย่างเดียว)',
    lang: 'th',
    theme_color: '#0e7d70',
    background_color: '#ffffff',
    display: 'standalone',
    start_url: BASE,
    scope: BASE,
    icons: [
      { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  },
};
export default defineConfig(({ command }) => ({
  base: command === 'build' ? BASE : '/',
  // bench.html is the T1 timing test page; a phone can only open it from the published site
  define: { __BUILD__: JSON.stringify(new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')) },
  build: { rollupOptions: { input: ['index.html', 'bench.html'] } },
  plugins: [VitePWA(pwa)],
}));
