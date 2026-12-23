// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { installSimMeter, type SimOptions } from '../ble/simMeter';
import type { SavedRead } from '../store/db';

vi.mock('./chart', () => ({ drawProfileChart: vi.fn() }));
vi.mock('./dashboard', () => ({ renderDashboard: (el: HTMLElement, r: { key: string; value: number | null }[]) => { el.textContent = JSON.stringify(r.map((x) => [x.key, x.value])); } }));

const PASSWORD = 'mock-pass';
const LOAD = '1.0.99.1.0.255';

/** A whole visit through the real screens, transport and DLMS client: pick by PEA number, Connect, then press a button. */
async function visit(o: Partial<SimOptions> = {}, typed = PASSWORD) {
  const log = installSimMeter({ name: 'GK009900000001', password: PASSWORD, ...o });
  const { mountLive, shared } = await import('./live');
  const { mountHistory } = await import('./history');
  const db = await import('../store/db');
  const live = document.createElement('div'), hist = document.createElement('div');
  mountLive(live); mountHistory(hist);
  await vi.advanceTimersByTimeAsync(100);
  shared.pick!('00:99:00:00:00:01', '9900000001', '1');
  await vi.advanceTimersByTimeAsync(100);
  const press = (root: HTMLElement, t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!.click();
  const text = (root: HTMLElement) => root.querySelector('.status')!.textContent!;
  const until = async (ok: () => boolean, maxSec: number) => {
    for (let s = 0; s < maxSec * 2 && !ok(); s++) await vi.advanceTimersByTimeAsync(500);
  };
  live.querySelector<HTMLInputElement>('input[type=password]')!.value = typed;
  press(live, 'Connect');
  await until(() => /อัปเดต|Error|ปฏิเสธ|หลุดและ/.test(text(live)), 120);
  const read = async (button: string): Promise<SavedRead[]> => {
    press(hist, button);
    await vi.advanceTimersByTimeAsync(300);
    await until(() => /^เสร็จ|ไม่สำเร็จ|✅|⚠️|❔/.test(text(hist)), 1200);
    let saved: SavedRead[] | undefined;
    void db.listReads().then((r) => { saved = r; });
    await until(() => !!saved, 10);
    return saved!;
  };
  return { log, live, hist, text, read };
}
const sets = (r: SavedRead[]) => r.map((x) => [x.profile.kind, x.profile.rows.length, x.profile.error]);
const ALL = [['log', 5, undefined], ['load', 300, undefined], ['event', 40, undefined], ['billing', 6, undefined], ['live', 1, undefined]];
const without = (kind: string) => ALL.filter(([k]) => k !== kind);

beforeEach(() => { vi.resetModules(); globalThis.indexedDB = new IDBFactory(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('a visit to a simulated GUNKUL meter', { timeout: 30_000 }, () => {
  it('finds it by PEA number at the first press, reads every set, and only ever asks (AARQ and GET)', async () => {
    const v = await visit();
    expect(v.text(v.live)).toContain('อัปเดต');
    expect(v.live.textContent).toContain('["voltage",229.5]');
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(ALL);
    expect(v.text(v.hist)).toMatch(/^เสร็จ บันทึกแล้ว 5 ชุด/);
    expect(v.log.requests).toHaveLength(1);
    expect(v.log.tags).toEqual(new Set([0x60, 0xc0]));
  });

  it('gets through failed first connects', async () => {
    const v = await visit({ failConnects: 2 });
    expect(v.text(v.live)).toContain('อัปเดต');
  });

  it('reads everything although answers go missing, arrive twice, arrive damaged and the link drops', async () => {
    const v = await visit({ fault: (n) => (n % 23 === 0 ? 'drop' : n % 17 === 0 ? 'cut' : n % 11 === 0 ? 'silent' : n % 7 === 0 ? 'twice' : undefined) });
    expect(v.text(v.live)).toContain('อัปเดต');
    const saved = await v.read('เก็บครบทุกชุด');
    expect(sets(saved)).toEqual(ALL);
    const load = saved.find((r) => r.profile.kind === 'load')!.profile;
    expect(load.rows.every((r, i, a) => !i || r[0]! - a[i - 1][0]! === 900_000)).toBe(true); // no row lost or doubled
    expect(v.log.connects).toBeGreaterThan(1);
  });

  it('a meter that goes silent with the link up is reconnected and asked again', async () => {
    let stuck = true;
    const v = await visit({ fault: (_, obis, attr) => {
      if (obis !== LOAD || attr !== 3 || !stuck) return undefined;
      stuck = false;
      return 'hang';
    } });
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(ALL);
    expect(v.log.connects).toBe(2);
  });

  it('a set the meter never answers costs only that set', async () => {
    const v = await visit({ fault: (_, obis) => (obis === '1.0.98.1.0.255' ? 'drop' : undefined) });
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(without('billing'));
    expect(v.text(v.hist)).toContain('อ่านไม่ได้: Billing');
  });

  it('a meter that hangs on the object list still ends as done, with every other set saved', async () => {
    const v = await visit({ fault: (_, obis) => (obis === '0.0.40.0.0.255' ? 'drop' : undefined) });
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(without('log'));
    expect(v.text(v.hist)).toMatch(/^เสร็จ.*รายการ log อื่น/);
  });

  it('gives up, keeping the sets read, when the meter is out of reach for good', async () => {
    let gone = false;
    const v = await visit({ fault: (_, obis, attr) => { if (obis === LOAD && attr === 2) gone = true; return gone ? 'drop' : undefined; } });
    expect((await v.read('เก็บครบทุกชุด')).map((r) => r.profile.kind)).toEqual(['event', 'billing', 'live']);
    expect(v.text(v.hist)).toContain('ไม่สำเร็จ');
  });

  it('sends a wrong password once and says so', async () => {
    const v = await visit({}, 'mock-wrong');
    expect(v.text(v.live)).toContain('รหัสผ่านอาจไม่ถูก');
    expect(v.log.aarqs).toBe(1);
  });
});
