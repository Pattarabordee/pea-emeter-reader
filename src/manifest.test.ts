// @ts-expect-error no @types/node here; Vitest runs on Node
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { pwa } from '../vite.config';

const file = (p: string) => readFileSync(new URL(p, import.meta.url));

test('the app installs with a prompt, Thai, the page colour and PNG icons of the sizes it claims', () => {
  const m = pwa.manifest || undefined;
  expect(pwa.registerType).toBe('prompt');
  expect(m?.lang).toBe('th');
  expect(file('../index.html').toString()).toContain(`name="theme-color" content="${m?.theme_color}"`);
  const png = m!.icons!.filter((i) => i.type === 'image/png');
  expect(png.map((i) => `${i.sizes} ${i.purpose}`)).toEqual(['192x192 any', '512x512 any', '512x512 maskable']);
  for (const i of png) {
    const b = file(`../public/${i.src}`);
    expect(`${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`).toBe(i.sizes);
  }
});
