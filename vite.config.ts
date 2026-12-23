import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// Repo name on GitHub Pages; dev server stays at '/'.
const BASE = '/pea-emeter-reader/';
export default defineConfig(({ command }) => ({
  base: command === 'build' ? BASE : '/',
  // bench.html is the T1 timing test page; a phone can only open it from the published site
  define: { __BUILD__: JSON.stringify(new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')) },
  build: { rollupOptions: { input: ['index.html', 'bench.html'] } },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'PEA E-Meter Reader',
        short_name: 'E-Meter',
        description: 'Read PEA e-meters over Web Bluetooth (read-only)',
        theme_color: '#5b2a86',
        background_color: '#ffffff',
        display: 'standalone',
        start_url: BASE,
        scope: BASE,
        // shortcut: SVG only; add PNG 192/512 (maskable) if Android install requires them
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
    }),
  ],
}));
