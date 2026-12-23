import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: { __BUILD__: JSON.stringify('test-build') },
  resolve: { alias: { 'virtual:pwa-register': '/src/pwaStub.ts' } },
  test: { include: ['src/**/*.test.ts'] },
});
