// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import type { DlmsClient } from '../dlms/client';
import type { DlmsData } from '../dlms/types';
import type { SelectiveAccess } from '../dlms/get';

vi.mock('./chart', () => ({ drawProfileChart: vi.fn() }));

const u32 = (v: number): DlmsData => ({ t: 'u32', v });
const ln = (o: string): DlmsData => ({ t: 'octet', v: Uint8Array.from(o.split('.').map(Number)) });
const PROFILE_ROWS: Record<string, number> = { '1.0.98.1.0.255': 2, '0.0.99.98.0.255': 3, '1.0.99.1.0.255': 750, '0.0.99.98.1.255': 4 };

/** One-column profiles (event code) of the sizes above; phase current is `amps`; `fail` may throw for a GET. */
function meter(amps: number, fail: (obis: string, attr: number, from: number) => void = () => {}) {
  return {
    async get(cls: number, obis: string, attr: number, access?: SelectiveAccess): Promise<DlmsData> {
      const from = access && 'fromEntry' in access ? (access as { fromEntry: number }).fromEntry : 1;
      fail(obis, attr, from);
      if (cls === 15) return { t: 'array', v: Object.keys(PROFILE_ROWS).map((o) => ({ t: 'structure', v: [{ t: 'u16', v: 7 }, { t: 'u8', v: 1 }, ln(o)] })) };
      if (cls === 7) {
        if (attr === 7) return u32(PROFILE_ROWS[obis]);
        if (attr === 4) return u32(900);
        if (attr === 3) return { t: 'array', v: [{ t: 'structure', v: [{ t: 'u16', v: 1 }, ln('0.0.96.11.0.255'), { t: 'i8', v: 2 }, { t: 'u16', v: 0 }] }] };
        const n = access ? Math.min(25, PROFILE_ROWS[obis] - from + 1) : PROFILE_ROWS[obis];
        return { t: 'array', v: Array.from({ length: n }, () => ({ t: 'structure', v: [{ t: 'u8', v: 202 }] })) };
      }
      if (obis !== '1.0.31.7.0.255') throw new Error('data-access-result 4');
      return attr === 3 ? { t: 'structure', v: [{ t: 'i8', v: -3 }, { t: 'enum', v: 33 }] } : u32(amps * 1000);
    },
  } as unknown as DlmsClient;
}

async function open(client: DlmsClient) {
  const { shared } = await import('./live');
  const { mountHistory } = await import('./history');
  const db = await import('../store/db');
  Object.assign(shared, { client, meter: { name: 'M', mac: 'AA', type: 1, descriptor: '', password: 'secret' }, busy: false, end: vi.fn(async () => {}) });
  const root = document.createElement('div');
  mountHistory(root);
  const status = root.querySelector('.status')!;
  const click = (t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!.click();
  const done = () => vi.waitFor(() => expect(shared.busy === false && /เสร็จ|ไม่สำเร็จ|✅|⚠️|❔/.test(status.textContent!)).toBe(true), 15_000);
  return { shared, db, root, status, click, done };
}

beforeEach(() => { vi.resetModules(); globalThis.indexedDB = new IDBFactory(); });

describe('mountHistory', { timeout: 20_000 }, () => {
  it('collects every set, including a log found in the object list, and never stores the password', async () => {
    const s = await open(meter(1));
    s.click('เก็บครบทุกชุด'); await s.done();
    const reads = await s.db.listReads();
    expect(reads.map((r) => [r.profile.kind, r.profile.rows.length, r.profile.error])).toEqual(
      [['log', 4, undefined], ['load', 750, undefined], ['event', 3, undefined], ['billing', 2, undefined], ['live', 1, undefined]]);
    expect(JSON.stringify(reads)).not.toContain('secret');
  });

  it('a set the meter refuses is named and does not stop the others', async () => {
    const s = await open(meter(1, (o) => { if (o === '1.0.98.1.0.255') throw new Error('data-access-result 3'); }));
    s.click('เก็บครบทุกชุด'); await s.done();
    expect((await s.db.listReads()).map((r) => r.profile.kind)).toEqual(['log', 'load', 'event', 'live']);
    expect(s.status.textContent).toContain('อ่านไม่ได้: Billing');
  });

  it('a link lost mid-read keeps the rows already read, marks them partial and drops the session', async () => {
    let buffers = 0;
    const s = await open(meter(1, (o, attr) => { if (o === '1.0.99.1.0.255' && attr === 2 && ++buffers === 2) throw new Error('link lost'); }));
    s.click('กราฟแรงดัน + ไฟล์ SAP'); await s.done();
    const [r] = await s.db.listReads();
    expect(r.profile).toMatchObject({ kind: 'load', error: 'link lost' });
    expect(r.profile.rows).toHaveLength(25);
    expect(s.shared.end).toHaveBeenCalled();
  });

  it('does not claim rows were saved when the browser storage refuses them', async () => {
    const s = await open(meter(1));
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new Error('quota'); });
    s.click('log แรงดันตก'); await s.done();
    vi.restoreAllMocks();
    expect(s.status.textContent).toContain('ไม่สำเร็จ');
    expect(s.status.textContent).not.toContain('ไว้แล้ว');
  });

  it('after the watchdog gives up, a late answer does not start the next set', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      let late!: () => void; const asked: string[] = [];
      const c = meter(1), get = c.get.bind(c);
      c.get = async (cls, obis, attr, access) => {
        asked.push(obis);
        if (obis === '1.0.98.1.0.255') await new Promise<void>((_, rej) => { late = () => rej(new Error('link lost')); });
        return get(cls, obis, attr, access);
      };
      const s = await open(c);
      s.click('เก็บครบทุกชุด');
      await vi.waitFor(() => expect(late).toBeDefined());
      vi.advanceTimersByTime(155_000);
      await s.done();
      late(); await new Promise((r) => setTimeout(r, 50));
      expect(s.status.textContent).toContain('ไม่สำเร็จ');
      expect(asked).not.toContain('0.0.99.98.0.255');
    } finally { vi.useRealTimers(); }
  });

  it('leak check with the main off reports a flowing current and saves the measurement with its state', async () => {
    const s = await open(meter(0.2));
    s.root.querySelectorAll('select')[1].value = 'mainOff';
    s.click('วัดไฟรั่ว'); await s.done();
    expect(s.status.textContent).toMatch(/⚠️.*0\.200 A/);
    const { profile } = (await s.db.listReads())[0];
    expect(profile).toMatchObject({ kind: 'live', note: expect.stringContaining('ปลดเมน'), result: s.status.textContent });
    const { profileCsv } = await import('../export/profileFiles');
    const [head, row] = profileCsv(profile).split('\r\n');
    expect(head).toMatch(/,สภาพตอนวัด,ผล$/);
    expect(row).toMatch(/ปลดเมน.*⚠️/);
  });
});
