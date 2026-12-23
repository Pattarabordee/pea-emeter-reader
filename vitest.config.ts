import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: { __BUILD__: JSON.stringify('test-build') },
  test: { include: ['src/**/*.test.ts'] },
});
