// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { installSimMeter, type SimOptions } from '../ble/simMeter';
import type { SavedRead } from '../store/db';
import { profileCsv } from '../export/profileFiles';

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
  press(live, 'เชื่อมต่อ');
  await until(() => /อัปเดต|ผิดพลาด|ปฏิเสธ|ไม่ตอบหลัง|หลุดและ/.test(text(live)), 120);
  const read = async (button: string): Promise<SavedRead[]> => {
    press(hist, button);
    await vi.advanceTimersByTimeAsync(300);
    await until(() => /^เสร็จ|ไม่สำเร็จ|✅|⚠️|❔/.test(text(hist)), 1200);
    let saved: SavedRead[] | undefined;
    void db.listReads().then((r) => { saved = r; });
    await until(() => !!saved, 10);
    return saved!;
  };
  return { log, live, hist, text, read, press };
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

  it('closes the how-to once a meter has connected on this device, also after the passwords are wiped', async () => {
    const open = async () => {
      const { mountLive } = await import('./live');
      const root = document.createElement('div');
      mountLive(root);
      await vi.advanceTimersByTimeAsync(100);
      return root.querySelector('details')!.open;
    };
    localStorage.clear();
    expect(await open()).toBe(true);
    const v = await visit();
    expect(v.live.querySelector('details')!.open).toBe(false);
    const wiped = (await import('../store/db')).wipe(false);
    await vi.advanceTimersByTimeAsync(100);
    await wiped;
    expect(await open()).toBe(false);
  });

  it('values on screen always name their meter, and never stand under another selection', async () => {
    const v = await visit();
    const { shared } = await import('./live');
    const whose = () => v.live.querySelector('h3')!.textContent;
    expect(whose()).toBe('9900000001');
    v.press(v.live, 'หยุดเชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(whose()).toMatch(/^ค่าล่าสุดของ 9900000001 .*ไม่ได้เชื่อมต่อแล้ว/);
    expect(v.live.textContent).toContain('["voltage",229.5]');
    shared.pick!('00:99:00:00:00:02', '9900000002', '1');
    expect(whose()).toBe('');
    expect(v.live.textContent).not.toContain('["voltage"');
  });

  it('a meter picked while another is connected does not inherit its values after Stop', async () => {
    const v = await visit();
    const { shared } = await import('./live');
    shared.pick!('00:99:00:00:00:02', '9900000002', '1');
    expect(v.live.querySelector('h3')!.textContent).toBe('9900000001'); // still connected to it
    v.press(v.live, 'หยุดเชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(v.live.querySelector('h3')!.textContent).toBe('');
    expect(v.live.textContent).not.toContain('["voltage"');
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

  it('a slow meter, or one that caps the rows per answer, is not taken for a dead one', async () => {
    const v = await visit({ replyMs: 2500, maxRows: 10, rows: { '1.0.98.1.0.255': 6, '0.0.99.98.0.255': 40, [LOAD]: 60, '0.0.99.98.1.255': 5 } });
    expect(sets(await v.read('เก็บครบทุกชุด')).map(([, n]) => n)).toEqual([5, 60, 40, 6, 1]);
    expect(v.log.connects).toBe(1);
  });

  it('shows the meter clock as Thai time', async () => {
    const v = await visit();
    const [r] = await v.read('กราฟแรงดัน + ไฟล์ SAP');
    expect(profileCsv(r.profile).split('\r\n')[1]).toMatch(/^2026-01-01 00:15:00,/);
  });

  it('checks for leakage over the same link', async () => {
    const v = await visit();
    const [r] = await v.read('วัดไฟรั่ว');
    expect(r.profile).toMatchObject({ kind: 'live', rows: { length: 3 } });
    expect(v.text(v.hist)).toContain('❔'); // this meter refuses the neutral register: no verdict, not "fine"
  });

  it('keeps the rows read before the meter went out of reach in the middle of the load profile', async () => {
    let asked = 0;
    const v = await visit({ fault: (_, obis, attr) => (obis === LOAD && attr === 2 && ++asked > 4 ? 'drop' : undefined) });
    expect(sets(await v.read('กราฟแรงดัน + ไฟล์ SAP'))).toEqual([['load', 100, expect.any(String)]]);
  });

  it('loses no row when a full buffer moves during a plain read', async () => {
    let asked = 0, dropped = 0;
    const v = await visit({ rows: { [LOAD]: 300 }, dropped: () => dropped, fault: (_, obis, attr) => { if (obis === LOAD && attr === 2 && ++asked === 3) dropped++; return undefined; } });
    const [r] = await v.read('กราฟแรงดัน + ไฟล์ SAP');
    expect(sets([r])).toEqual([['load', 300, undefined]]);
    expect(r.profile.rows.every((x, i, a) => !i || x[0]! - a[i - 1][0]! === 900_000)).toBe(true);
  });

  describe('goes on with a read that was cut off', () => {
    const LOAD_BUTTON = 'กราฟแรงดัน + ไฟล์ SAP';
    const sizes = (r: SavedRead[]) => r.map((x) => x.profile.rows.length);
    /** 100 of 300 rows, then the meter is gone; `between` happens before the second visit's Connect. */
    async function twice(between: (state: { dropped: number; asked: (n: number) => 'cut' | void }, cut: SavedRead) => unknown, obis = LOAD, button = LOAD_BUTTON) {
      const state = { dropped: 0, asked: (_: number): 'cut' | void => {} }, rowsAsked: number[] = [];
      let gone = false, buffers = 0;
      const v = await visit({ rows: { '1.0.98.1.0.255': 6, '0.0.99.98.0.255': 6, [LOAD]: 6, '0.0.99.98.1.255': 6, [obis]: 300 }, dropped: () => state.dropped, fault: (_, asked, attr) => {
        if (asked === obis && attr === 2) { rowsAsked.push(1); if (++buffers === 5 || state.asked(rowsAsked.length) === 'cut') gone = true; }
        return gone ? 'drop' : undefined;
      } });
      const read = async () => (await v.read(button)).filter((r) => r.profile.obis === obis);
      const [cut] = await read();
      expect(cut.profile.rows).toHaveLength(100);
      gone = false; rowsAsked.length = 0; await between(state, cut);
      v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(10_000);
      const reads = await read(), gets = rowsAsked.length;
      const again = async () => { gone = false; state.asked = () => {}; v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(10_000); return read(); };
      return { cut, reads, gets: () => gets, again };
    }
    const gapless = (r: SavedRead) => r.profile.rows.every((x, i, a) => !i || x[0]! - a[i - 1][0]! === 900_000);

    it('asks only for the rest and completes the same saved read', async () => {
      const { cut, reads, gets } = await twice(() => {});
      expect(sets(reads)).toEqual([['load', 300, undefined]]);
      expect(reads[0].id).toBe(cut.id);
      expect(gapless(reads[0])).toBe(true);
      expect(gets()).toBe(2 + 8); // two rows to find the place, then 200 rows by 25
    });

    it('finds the place again after new rows came in and a full buffer dropped old ones', async () => {
      const { reads } = await twice((s) => { s.dropped = 7; });
      expect(sets(reads)).toEqual([['load', 307, undefined]]); // the 7 dropped rows were saved before
      expect(gapless(reads[0])).toBe(true);
    });

    it('reads everything again, beside the old rows, when they are not in the meter any more', async () => {
      const { reads } = await twice((s) => { s.dropped = 150; });
      expect(sets(reads)).toEqual([['load', 300, undefined], ['load', 100, expect.any(String)]]);
      expect(gapless(reads[0])).toBe(true);
    });

    const change = async (r: SavedRead, edit: (rows: SavedRead['profile']['rows']) => void) => {
      edit(r.profile.rows);
      const { saveRead } = await import('../store/db');
      const saved = saveRead(r);
      await vi.advanceTimersByTimeAsync(100);
      await saved;
    };

    it('does not continue with a last row whose values differ', async () => {
      const { reads } = await twice((_, cut) => change(cut, (rows) => { rows[99][2] = 1; }));
      expect(reads.map((r) => r.profile.rows.length)).toEqual([300, 100]);
    });

    it('does not complete saved rows that have a hole before the first row it can check', async () => {
      const { reads } = await twice((s, cut) => { s.dropped = 30; delete cut.profile.gapless; return change(cut, (rows) => { rows.splice(10, 1); }); });
      expect(reads.map((r) => r.profile.rows.length)).toEqual([300, 99]);
    });

    for (const [what, obis, button] of [['the event log', '0.0.99.98.0.255', 'log แรงดันตก'], ['the bills', '1.0.98.1.0.255', 'เก็บครบทุกชุด'], ['another log', '0.0.99.98.1.255', 'เก็บครบทุกชุด']]) {
      it(`goes on with ${what} too, although old rows were dropped`, async () => {
        const { cut, reads, gets } = await twice((s) => { s.dropped = 7; }, obis, button);
        expect(reads.map((r) => [r.id, r.profile.rows.length, r.profile.error])).toEqual([[cut.id, 307, undefined]]);
        expect(gapless(reads[0])).toBe(true);
        expect(gets()).toBe(2 + 9); // the place, then 207 rows
      });

      it(`reads ${what} again when an older version saved it and rows before the checked one can't be trusted`, async () => {
        const { reads } = await twice((s, cut) => { s.dropped = 7; delete cut.profile.gapless; return change(cut, () => {}); }, obis, button);
        expect(sizes(reads)).toEqual([300, 100]);
      });
    }

    it('keeps the gapless mark when it goes on with a gapless read', async () => {
      expect((await twice((s) => { s.dropped = 7; })).reads[0].profile.gapless).toBe(true);
    });

    it('reads again beside a load profile an older version saved without checking it', async () => {
      const old = await twice((s, cut) => { s.dropped = 7; delete cut.profile.gapless; return change(cut, () => {}); });
      expect(old.reads.map((r) => [r.profile.rows.length, r.profile.gapless])).toEqual([[300, true], [100, undefined]]);
    });

    it('loses no row when the meter gives one row per answer and its buffer moves', async () => {
      let asked = 0, dropped = 0;
      const v = await visit({ maxRows: 1, rows: { [LOAD]: 60 }, dropped: () => dropped, fault: (_, obis, attr) => { if (obis === LOAD && attr === 2 && ++asked === 40) dropped++; return undefined; } });
      const [r] = await v.read(LOAD_BUTTON);
      expect([r.profile.rows.length, r.profile.gapless, gapless(r)]).toEqual([60, true, true]);
      expect(v.hist.textContent).not.toContain('ยืนยันไม่ได้');
    });

    it('says so on a read that nothing could check', async () => {
      const { cut } = await twice(() => {});
      delete cut.profile.gapless; delete cut.profile.error;
      const { saveRead } = await import('../store/db');
      void saveRead(cut); await vi.advanceTimersByTimeAsync(100);
      const hist = document.createElement('div');
      (await import('./history')).mountHistory(hist);
      await vi.advanceTimersByTimeAsync(100);
      [...hist.querySelectorAll('button')].find((b) => b.textContent === 'ดู')!.click();
      expect(hist.textContent).toContain('ยืนยันไม่ได้ว่าทุกแถวต่อเนื่องกัน');
    });

    it('reads events again when equal ones make the place unclear', async () => {
      const { reads } = await twice((_, cut) => change(cut, (rows) => { rows[1] = [...rows[0]]; }), '0.0.99.98.0.255', 'log แรงดันตก');
      expect(sizes(reads)).toEqual([300, 100]);
    });

    it('takes a power cut in a gapless load profile for what it is', async () => {
      const { reads } = await twice((s, cut) => { s.dropped = 30; return change(cut, (rows) => { rows.splice(10, 1); }); });
      expect(sizes(reads)).toEqual([329]);
    });

    it('loses no row when the buffer moves between finding the place and reading on', async () => {
      const { reads } = await twice((s) => { s.asked = (n) => { if (n === 3 || n === 6) s.dropped++; }; });
      expect(sets(reads)).toEqual([['load', 300, undefined]]);
      expect(gapless(reads[0])).toBe(true);
    });

    it('cut off again while going on, keeps all rows in the same read and goes on once more', async () => {
      const { cut, reads, again } = await twice((s) => { s.asked = (n) => (n === 5 ? 'cut' : undefined); });
      expect(reads.map((r) => [r.id, r.profile.rows.length, !!r.profile.error])).toEqual([[cut.id, 150, true]]);
      const done = await again();
      expect(sets(done)).toEqual([['load', 300, undefined]]);
      expect(gapless(done[0])).toBe(true);
    });
  });

  it('Stop during the connect leaves nothing running', async () => {
    const v = await visit({ failConnects: 1 });
    v.press(v.live, 'หยุดเชื่อมต่อ'); await vi.advanceTimersByTimeAsync(1000);
    v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(0);
    v.press(v.live, 'หยุดเชื่อมต่อ'); await vi.advanceTimersByTimeAsync(20_000);
    expect(v.text(v.live)).toBe('หยุดเชื่อมต่อแล้ว');
  });

  it('Stop in the middle of a live read, then Connect: the old read leaves the new session alone', async () => {
    let hang = true;
    const v = await visit({ fault: (n) => (hang && n > 20 ? 'hang' : undefined) });
    await vi.advanceTimersByTimeAsync(5000); // the poll is now stuck on a meter that went silent
    v.press(v.live, 'หยุดเชื่อมต่อ'); await vi.advanceTimersByTimeAsync(0);
    hang = false;
    v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(90_000);
    expect(v.text(v.live)).toContain('อัปเดต');
    expect(v.log.connects).toBe(2);
  });

  it('Stop while history is reconnecting, then Connect: the old read does not end the new session', async () => {
    let hang = true;
    const v = await visit({ fault: (_, obis) => (hang && obis === LOAD ? 'hang' : undefined) });
    v.press(v.hist, 'กราฟแรงดัน + ไฟล์ SAP'); await vi.advanceTimersByTimeAsync(21_200);
    v.press(v.live, 'หยุดเชื่อมต่อ'); hang = false;
    await vi.advanceTimersByTimeAsync(0);
    v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(30_000);
    expect(v.text(v.live)).toContain('อัปเดต');
  });

  it('a live register that always hangs does not lock the history out', async () => {
    const v = await visit({ fault: (n, obis) => (n > 20 && obis === '1.0.13.7.0.255' ? 'hang' : undefined) });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sets(await v.read('กราฟแรงดัน + ไฟล์ SAP'))).toEqual([['load', 300, undefined]]);
  });

  it('a set the meter never answers costs only that set', async () => {
    const v = await visit({ fault: (_, obis) => (obis === '1.0.98.1.0.255' ? 'drop' : undefined) });
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(without('billing'));
    expect(v.text(v.hist)).toContain('อ่านไม่ได้: Billing');
  });

  it('a meter that hangs on the object list still ends as done, with every other set saved', async () => {
    const v = await visit({ fault: (_, obis) => (obis === '0.0.40.0.0.255' ? 'hang' : undefined) });
    expect(sets(await v.read('เก็บครบทุกชุด'))).toEqual(without('log'));
    expect(v.text(v.hist)).toMatch(/^เสร็จ.*รายการ log อื่น/);
  });

  it('gives up, keeping the sets read, when the meter is out of reach for good', async () => {
    let gone = false;
    const v = await visit({ fault: (_, obis, attr) => { if (obis === LOAD && attr === 2) gone = true; return gone ? 'drop' : undefined; } });
    expect((await v.read('เก็บครบทุกชุด')).map((r) => r.profile.kind)).toEqual(['event', 'billing', 'live']);
    expect(v.text(v.hist)).toContain('ไม่สำเร็จ');
  });

  it.each([[false, 'รหัสผ่านอาจไม่ถูก'], [true, 'ไม่ตอบหลังส่งรหัสผ่าน']])('sends a wrong password once and says so (meter hangs up: %s)', async (hangUpOnPassword, says) => {
    const v = await visit({ hangUpOnPassword }, 'mock-wrong');
    expect(v.text(v.live)).toContain(says);
    expect(v.log.aarqs).toBe(1);
  });
});

describe('another meter than the one selected', () => {
  it('asks before filing the readings under the selected one', async () => {
    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    const v = await visit({ name: 'GK009900000077' });
    vi.unstubAllGlobals();
    expect(v.text(v.live)).toContain('ไม่ได้เลือก'); // the chooser only lists the selected meter at first
    vi.stubGlobal('confirm', ask);
    v.press(v.live, 'เชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(1000);
    vi.unstubAllGlobals();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(v.text(v.live)).toContain('ยกเลิก');
    expect(v.log.gets).toBe(0);
  });

  it('still asks after the same device was used as an off-list meter', async () => {
    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    const v = await visit({ name: 'GK009900000077' });
    const off = [...v.live.querySelectorAll('label')].find((l) => l.textContent!.includes('นอกรายชื่อ'))!.querySelector('input')!;
    const tick = async (on: boolean) => { off.checked = on; off.dispatchEvent(new Event('change')); await vi.advanceTimersByTimeAsync(100); v.live.querySelector<HTMLInputElement>('input[type=password]')!.value = PASSWORD; };
    await tick(true);
    v.press(v.live, 'เชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(v.text(v.live)).toContain('อัปเดต');
    expect(ask).not.toHaveBeenCalled();
    v.press(v.live, 'หยุดเชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(5000);
    await tick(false);
    v.press(v.live, 'เชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(1000);
    if (!ask.mock.calls.length) { v.press(v.live, 'เชื่อมต่อ'); await vi.advanceTimersByTimeAsync(1000); }
    vi.unstubAllGlobals();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(v.text(v.live)).toContain('ยกเลิก');
  });

  it('asks when the name on the air has no number at all', async () => {
    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    const v = await visit({ name: 'BLE-Meter' });
    v.press(v.live, 'เชื่อมต่อ');
    await vi.advanceTimersByTimeAsync(1000);
    vi.unstubAllGlobals();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(v.log.gets).toBe(0);
  });

  it('a yes for a name without a number does not cover the next device with that name', async () => {
    const ask = vi.fn(() => true);
    vi.stubGlobal('confirm', ask);
    const v = await visit({ name: 'BLE-Meter' });
    for (const times of [1, 2]) {
      v.press(v.live, 'เชื่อมต่อ');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(v.text(v.live)).toContain('อัปเดต');
      expect(ask).toHaveBeenCalledTimes(times);
      expect(v.log.gets).toBeGreaterThan(0);
      v.press(v.live, 'หยุดเชื่อมต่อ');
      await vi.advanceTimersByTimeAsync(5000);
    }
    vi.unstubAllGlobals();
  });

  it('a pick on the map while an off-list meter still connects does not rename that meter', async () => {
    const v = await visit({ name: 'GK009900000077', failConnects: 1 });
    const { shared } = await import('./live');
    const off = [...v.live.querySelectorAll('label')].find((l) => l.textContent!.includes('นอกรายชื่อ'))!.querySelector('input')!;
    off.checked = true; off.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(100);
    v.live.querySelector<HTMLInputElement>('input[type=password]')!.value = PASSWORD;
    v.press(v.live, 'เชื่อมต่อ');
    shared.pick!('00:99:00:00:00:02', '9900000002', '1');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(v.text(v.live)).toContain('GK009900000077 · อัปเดต');
    expect(shared.meter).toMatchObject({ name: 'GK009900000077', mac: '' });
  });
});
