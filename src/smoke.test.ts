import { expect, test, vi } from 'vitest';

test('start asks once for storage the browser will not evict, and a refusal or a missing API is fine', async () => {
  const persist = vi.fn(async () => { throw new Error('refused'); });
  vi.stubGlobal('navigator', { storage: { persist } });
  const { version } = await import('./main');
  expect(typeof version).toBe('string');
  expect(persist).toHaveBeenCalledTimes(1);
  vi.stubGlobal('navigator', {});
  vi.resetModules();
  await expect(import('./main')).resolves.toBeDefined();
  vi.unstubAllGlobals();
});
