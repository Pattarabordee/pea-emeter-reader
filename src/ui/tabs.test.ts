// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { DlmsData } from '../dlms/types';

const download = vi.hoisted(() => vi.fn());
vi.mock('../export/export', async (o) => ({ ...(await o<object>()), download }));
vi.mock('./chart', () => ({ drawLoadChart: vi.fn() }));
import { mountProfiles } from './profiles';
import { shared } from './live';

/** A meter whose every profile has 12 rows of one event code: its own number. */
const meter = (n: number) => ({ get: async (_c: number, _o: string, attr: number, a?: { fromEntry: number; toEntry: number }): Promise<DlmsData> => {
  if (attr === 7) return { t: 'u32', v: 12 };
  if (attr === 3) return { t: 'array', v: [{ t: 'structure', v: [{ t: 'u16', v: 1 }, { t: 'octet', v: Uint8Array.from([0, 0, 96, 11, 0, 255]) }, { t: 'u8', v: 2 }, { t: 'u16', v: 0 }] }] } as DlmsData;
  return { t: 'array', v: Array.from({ length: a!.toEntry - a!.fromEntry + 1 }, () => ({ t: 'structure', v: [{ t: 'u8', v: n }] })) } as DlmsData;
} });
const connect = (n: number) => { shared.client = meter(n) as never; shared.meter = { name: `99000000${n}`, mac: `MAC-${n}`, type: 1, descriptor: '' } as never; };
let root: HTMLElement;
const press = (t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!.click();
beforeEach(() => { download.mockClear(); shared.busy = false; root = document.createElement('div'); mountProfiles(root); });

it('a page is read, shown and exported as the meter it came from', async () => {
  connect(11);
  press('เหตุการณ์ PQ');
  await vi.waitFor(() => expect(root.textContent).toContain('9900000011 · เหตุการณ์ PQ: หน้า 1/2'));
  connect(22);
  press('ส่งออก CSV');
  expect(download.mock.calls[0][0]).toContain('9900000011');
  expect(download.mock.calls[0][1]).toContain('MAC-11');
  expect(download.mock.calls[0][1]).not.toContain('MAC-22');
  press('›'); // not page 2 of the other meter under this one's layout and count
  await vi.waitFor(() => expect(root.textContent).toContain('9900000022 · เหตุการณ์ PQ: หน้า 1/2'));
});

it('a tab pressed while the link is in use clears the old rows, waits, and then reads', async () => {
  connect(11);
  press('บิล (Billing)');
  await vi.waitFor(() => expect(root.textContent).toContain('บิล (Billing): หน้า 1/2'));
  await vi.waitFor(() => expect(shared.busy).toBe(false));
  shared.busy = true;
  press('โหลด (Load profile)');
  expect(root.textContent).not.toContain('รายการที่ 1');
  expect(root.querySelector('.status')!.textContent).toContain('รอ');
  shared.busy = false;
  await vi.waitFor(() => expect(root.textContent).toContain('โหลด (Load profile): หน้า 1/2'));
});

it('of the tabs pressed while waiting the last one is read, and arrows with nothing to page are off', async () => {
  connect(11);
  expect([...root.querySelectorAll('button')].find((b) => b.textContent === '›')!.disabled).toBe(true);
  shared.busy = true;
  press('บิล (Billing)');
  await new Promise((r) => setTimeout(r, 50));
  press('โหลด (Load profile)');
  shared.busy = false;
  await vi.waitFor(() => expect(root.textContent).toContain('หน้า 1/2'));
  await new Promise((r) => setTimeout(r, 250));
  expect(root.textContent).toContain('โหลด (Load profile): หน้า 1/2');
});

it('says on every page, and in the file, that the meter gave no scale', async () => {
  connect(11);
  const plain = shared.client!.get.bind(shared.client);
  shared.client = { get: async (c: number, o: string, attr: number, a?: never) => {
    if (o === '1.0.1.27.0.255') throw new Error('data-access-result 3');
    if (attr === 3) return { t: 'array', v: [{ t: 'structure', v: [{ t: 'u16', v: 3 }, { t: 'octet', v: Uint8Array.from([1, 0, 1, 27, 0, 255]) }, { t: 'u8', v: 2 }, { t: 'u16', v: 0 }] }] };
    return plain(c, o, attr, a);
  } } as never;
  press('โหลด (Load profile)');
  await vi.waitFor(() => expect(root.textContent).toContain('หน้า 1/2'));
  expect(root.textContent).toContain('อ่านตัวคูณจากมิเตอร์ไม่ได้');
  await vi.waitFor(() => expect(shared.busy).toBe(false));
  press('›');
  await vi.waitFor(() => expect(root.textContent).toContain('หน้า 2/2'));
  expect(root.textContent).toContain('อ่านตัวคูณจากมิเตอร์ไม่ได้');
  press('ส่งออก CSV');
  expect(download.mock.calls[0][1]).toContain('# noScale: ["demandImport"]');
});
