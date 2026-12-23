// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { mountApp } from './app';

vi.mock('./chart', () => ({ drawProfileChart: vi.fn(), drawLoadChart: vi.fn() }));

const root = document.createElement('div');
const button = (t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t);
/** Names of things, which stay as the meter and the standard call them. */
const TERMS = /Icons by IconSaga|PEA E-Meter Reader|Web Bluetooth|Load profile|raw frames|Power Quality/g;
function english(): string[] {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), found: string[] = [];
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (/[A-Za-z]{2,}[\s,]+[a-z]{2,}/.test(n.textContent!.replace(TERMS, ''))) found.push(n.textContent!);
  return found;
}

beforeAll(() => {
  Object.defineProperty(navigator, 'bluetooth', { value: {}, configurable: true });
  mountApp(root);
});

describe('one language and a short way in', () => {
  it('names the buttons in Thai', () => {
    for (const t of ['เชื่อมต่อ', 'หยุดเชื่อมต่อ', 'ส่งออก CSV', 'ส่งออก JSON', 'ส่งออกไฟล์']) expect(button(t), t).toBeDefined();
    expect(english()).toEqual([]);
  });

  it('answers in Thai when pressed with no meter', async () => {
    for (const t of ['จดบิล (เร็ว)', 'อ่านใหม่ทั้งหมด']) {
      button(t)!.click();
      expect(root.textContent).toContain('เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน');
    }
    expect(english()).toEqual([]);
  });

  it('explains the way in, open on a device that never connected', () => {
    const help = [...root.querySelectorAll('details')].find((d) => d.querySelector('summary')!.textContent === 'วิธีใช้')!;
    expect(help.open).toBe(true);
    for (const t of ['มิเตอร์นอกรายชื่อ', 'แผนที่', 'รหัสผ่าน', '"เชื่อมต่อ"', 'เก็บครบทุกชุด', 'หลุด']) expect(help.textContent).toContain(t);
  });

  it('the bottom tabs open the stored profiles, and never start a quick read or reset the marker', () => {
    const clicked: string[] = [];
    for (const b of root.querySelectorAll('main button')) b.addEventListener('click', () => clicked.push(b.textContent!));
    for (const b of root.querySelectorAll<HTMLButtonElement>('nav button')) b.click();
    expect(clicked).toEqual(['บิล (Billing)', 'โหลด (Load profile)', 'เหตุการณ์ PQ']);
  });

  it('keeps the bench page link among the advanced tools', () => {
    expect(root.querySelector('details.adv a')!.getAttribute('href')).toBe('bench.html');
  });
});
