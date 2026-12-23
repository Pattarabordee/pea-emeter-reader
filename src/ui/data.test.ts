// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import * as db from '../store/db';
import { download } from '../export/export';
import { mountHistory } from './history';
import { shared } from './live';

vi.mock('./chart', () => ({ drawProfileChart: vi.fn() }));
vi.mock('../export/export', async (o) => ({ ...(await o<object>()), download: vi.fn() }));

const PASSWORD = 'mock-pass';
const MAC = '00:99:00:00:00:01';
const rows = [[{ key: 'clock', obis: '0.0.1.0.0.255', raw: 1, scaler: 0, unit: '', value: 1, missing: false }]];
const profile = { kind: 'load' as const, obis: '1.0.99.1.0.255', columns: [], rows: [], periodSec: 900, entries: 0 };
let root: HTMLElement, wiped: number;
const press = (t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!.click();

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  vi.mocked(download).mockClear();
  vi.unstubAllGlobals();
  shared.client = undefined; shared.busy = false;
  await db.saveMeters([{ name: '9900000001', mac: MAC, password: PASSWORD, type: 1, descriptor: 'บ้าน' }]);
  await db.setPassword(MAC, PASSWORD);
  await db.setPassword(db.COMMON, PASSWORD);
  await db.savePlaces([{ mac: MAC, serial: '9900000001', maker: 'm', office: '', phase: '1', lat: 13.7501, lon: 100.4912 }]);
  await db.saveRead({ at: 0, mac: MAC, name: '9900000001', profile });
  await db.appendPending(MAC, rows, { from: 1, to: 1 });
  await db.setProgress(MAC, { lastEntry: 1, lastClock: 1 });
  root = document.createElement('div');
  wiped = 0;
  root.addEventListener('wiped', () => wiped++);
  mountHistory(root);
});

describe('data on the device', () => {
  it('backs up every saved read and queue in one file, and nothing else', async () => {
    press('สำรองทั้งหมด (ไฟล์เดียว)');
    await vi.waitFor(() => expect(download).toHaveBeenCalled());
    const [name, text] = vi.mocked(download).mock.calls[0];
    expect(name).toMatch(/^emeter-backup_\d{4}-\d\d-\d\d_\d{4}\.json$/);
    const file = JSON.parse(text);
    expect(Object.keys(file)).toEqual(['app', 'exportedAt', 'reads', 'pending']);
    expect(file.app).toBe('test-build');
    expect(file.exportedAt).toMatch(/\+07:00$/);
    expect(file.reads).toMatchObject([{ mac: MAC, name: '9900000001', profile }]);
    expect(file.pending).toEqual([{ key: MAC, rows, from: 1, to: 1, unchecked: false }]);
    for (const secret of [PASSWORD, 'password', 'บ้าน', '13.7501', '100.4912']) expect(text).not.toContain(secret);
  });

  it.each(['ล้างเฉพาะรหัสผ่าน', 'ล้างทุกอย่าง'])('%s: refused while connected or reading, and only after a yes', async (button) => {
    const alerted = vi.fn(), ask = vi.fn((_: string) => false);
    vi.stubGlobal('alert', alerted); vi.stubGlobal('confirm', ask);
    shared.client = {} as never; press(button);
    shared.client = undefined; shared.busy = true; press(button);
    expect(alerted).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    shared.busy = false; press(button);
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    expect(ask.mock.calls[0][0]).toMatch(/1 ชุด.*1 แถว/);
    expect(await db.getPassword(MAC)).toBe(PASSWORD);
    expect(wiped).toBe(0);
  });

  it('wiping passwords removes them everywhere and keeps the rest', async () => {
    vi.stubGlobal('confirm', () => true);
    press('ล้างเฉพาะรหัสผ่าน');
    await vi.waitFor(() => expect(wiped).toBe(1));
    expect(await db.getPassword(MAC)).toBeUndefined();
    expect(await db.listMeters()).toMatchObject([{ mac: MAC, password: '' }]);
    expect([(await db.listReads()).length, (await db.listPlaces()).length, (await db.getPending(MAC))?.rows.length]).toEqual([1, 1, 1]);
  });

  it('wiping everything leaves nothing', async () => {
    vi.stubGlobal('confirm', () => true);
    press('ล้างทุกอย่าง');
    await vi.waitFor(() => expect(wiped).toBe(1));
    expect([await db.listMeters(), await db.listReads(), await db.listPlaces(), await db.listPending()]).toEqual([[], [], [], []]);
    expect(await db.getPassword(MAC)).toBeUndefined();
    expect(await db.getProgress(MAC)).toBeUndefined();
  });
});
