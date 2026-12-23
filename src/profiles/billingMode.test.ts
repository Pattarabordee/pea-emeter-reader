import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import type { DlmsClient } from '../dlms/client';
import type { DlmsData } from '../dlms/types';
import type { SelectiveAccess } from '../dlms/get';
import * as db from '../store/db';
import { readBillingMode } from './billingMode';
import { decodeRow } from './decode';
import { billingTemplate, eventTemplate, loadTemplate } from './templates';

const obisBytes = (o: string): DlmsData => ({ t: 'octet', v: Uint8Array.from(o.split('.').map(Number)) });
const co = (o: string): DlmsData => ({ t: 'structure', v: [{ t: 'u16', v: 3 }, obisBytes(o), { t: 'u8', v: 2 }, { t: 'u16', v: 0 }] });
const layout = (obis: string[]) => ({ t: 'array', v: obis.map(co) }) as DlmsData;
const tplOf = (obis: string) => (obis === BILLING ? billingTemplate(1) : obis === PQ ? eventTemplate(1) : loadTemplate(1));

const BILLING = '1.0.98.1.0.255', LOAD = '1.0.99.1.0.255', PQ = '0.0.99.98.0.255';
const T0 = Date.UTC(2026, 0, 1);
const clockAt = (n: number) => T0 + n * 900000;
const row = (n: number): DlmsData => ({ t: 'structure', v: [{ t: 'datetime', v: { date: new Date(clockAt(n)), missing: false } }] });

/** A load row as an earlier visit queued it. */
const saved = (at: number | null) => decodeRow([{ t: 'datetime', v: { date: new Date(at ?? NaN), missing: at === null } }], loadTemplate(1));

function fake(counts: Record<string, number>, clockOf: (n: number) => number = clockAt, capture?: (obis: string) => DlmsData) {
  const calls: Array<{ obis: string; attr: number; access?: SelectiveAccess }> = [];
  const mk = (obis: string, n: number): DlmsData =>
    ({ t: 'structure', v: [{ t: 'datetime', v: { date: new Date(clockOf(n)), missing: false } }] });
  const client = {
    get: async (_c: number, obis: string, attr: number, access?: SelectiveAccess) => {
      calls.push({ obis, attr, access });
      if (attr === 3) return (capture ?? ((o: string) => layout(tplOf(o).map((c) => c.obis))))(obis);
      if (attr === 7) return { t: 'u32', v: counts[obis] } as DlmsData;
      if (access?.kind !== 'by-entry') throw new Error('unexpected access');
      const rows: DlmsData[] = [];
      for (let i = access.fromEntry; i <= access.toEntry; i++) rows.push(obis === LOAD ? mk(obis, i) : row(i));
      return { t: 'array', v: rows } as DlmsData;
    },
  } as unknown as DlmsClient;
  const loadGets = () => calls.filter((c) => c.obis === LOAD && c.attr === 2).map((c) => c.access as Extract<SelectiveAccess, { kind: 'by-entry' }>);
  return { client, calls, loadGets };
}

describe('readBillingMode', () => {
  it('first visit reads billing+pq in full and all load, then sets progress', async () => {
    const mac = 'M-first';
    const { client, loadGets } = fake({ [BILLING]: 3, [PQ]: 2, [LOAD]: 5 });
    const r = await readBillingMode(client, mac, 1);
    expect([r.billing.length, r.pq.length, r.loadAdded.length]).toEqual([3, 2, 5]);
    expect(r.fullReread || r.nothingNew).toBe(false);
    expect(loadGets().map((a) => [a.fromEntry, a.toEntry])).toEqual([[1, 5]]);
    expect(await db.getProgress(mac)).toMatchObject({ lastEntry: 5, lastClock: clockAt(5) });
    expect((await db.getPending(mac))?.rows).toHaveLength(5);
    expect(await db.getPending(mac)).toMatchObject({ from: 1, to: 5 });
  });

  it('hands over bill and pq before the load read, so a link lost there costs neither', async () => {
    const { client } = fake({ [BILLING]: 3, [PQ]: 2, [LOAD]: 5 }, (n) => { if (n > 3) throw new Error('link lost'); return clockAt(n); });
    const kept: { kind: string; rows: (number | null)[][] }[] = [];
    await expect(readBillingMode(client, 'M-keep', 1, async (p) => { kept.push(p); })).rejects.toThrow();
    expect(kept.map((p) => [p.kind, p.rows.length, p.rows[0][0]])).toEqual([['billing', 3, clockAt(1)], ['event', 2, clockAt(1)]]);
  });

  it('second visit reads only the 3 new load entries; billing+pq still full', async () => {
    const mac = 'M-delta';
    await db.setProgress(mac, { lastEntry: 5, lastClock: clockAt(5) });
    const { client, calls, loadGets } = fake({ [BILLING]: 3, [PQ]: 2, [LOAD]: 8 });
    const r = await readBillingMode(client, mac, 1);
    expect(r.loadAdded).toHaveLength(3);
    expect(r.fullReread || r.nothingNew).toBe(false);
    expect(loadGets().map((a) => [a.fromEntry, a.toEntry])).toEqual([[5, 5], [5, 8]]);
    expect(calls.filter((c) => c.obis === BILLING && c.attr === 2)).toHaveLength(1);
    expect(calls.filter((c) => c.obis === PQ && c.attr === 2)).toHaveLength(1);
    expect(await db.getProgress(mac)).toMatchObject({ lastEntry: 8, lastClock: clockAt(8) });
  });

  it('E === lastEntry with matching clock -> nothingNew, no load data GET beyond the clock check', async () => {
    const mac = 'M-nothing';
    await db.setProgress(mac, { lastEntry: 5, lastClock: clockAt(5) });
    const { client, loadGets } = fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 5 });
    const r = await readBillingMode(client, mac, 1);
    expect(r).toMatchObject({ nothingNew: true, fullReread: false, loadAdded: [] });
    expect(r.billing).toHaveLength(1);
    expect(loadGets().map((a) => [a.fromEntry, a.toEntry])).toEqual([[5, 5]]);
  });

  it('mismatched lastClock -> full re-read from entry 1', async () => {
    const mac = 'M-mismatch';
    await db.setProgress(mac, { lastEntry: 5, lastClock: 12345 });
    const { client, loadGets } = fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 6 });
    const r = await readBillingMode(client, mac, 1);
    expect(r.fullReread).toBe(true);
    expect(r.loadAdded).toHaveLength(6);
    expect(loadGets().map((a) => [a.fromEntry, a.toEntry])).toEqual([[5, 5], [1, 6]]);
    expect(await db.getProgress(mac)).toMatchObject({ lastEntry: 6, lastClock: clockAt(6) });
  });

  it('E < lastEntry -> full re-read without reading a nonexistent entry', async () => {
    const mac = 'M-shrunk';
    await db.setProgress(mac, { lastEntry: 9, lastClock: clockAt(9) });
    const { client, loadGets } = fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 4 });
    const r = await readBillingMode(client, mac, 1);
    expect(r.fullReread).toBe(true);
    expect(loadGets().map((a) => [a.fromEntry, a.toEntry])).toEqual([[1, 4]]);
  });

  it('layoutWarning false when live layouts match the templates', async () => {
    const r = await readBillingMode(fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 1 }).client, 'M-lay-ok', 1);
    expect(r.layoutWarning).toBe(false);
  });

  it('layoutWarning true when any live layout differs', async () => {
    const odd = (o: string) => layout(o === PQ ? ['0.0.1.0.0.255', '9.9.9.9.9.9'] : tplOf(o).map((c) => c.obis));
    const r = await readBillingMode(fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 1 }, clockAt, odd).client, 'M-lay-bad', 1);
    expect(r.layoutWarning).toBe(true);
  });

  it('scales a register as the meter declares, as the history screen does', async () => {
    const { client } = fake({ [BILLING]: 1, [PQ]: 0, [LOAD]: 0 });
    const get = client.get.bind(client), energy = '1.0.1.8.0.255';
    client.get = (async (c: number, obis: string, attr: number, a?: SelectiveAccess): Promise<DlmsData> => {
      if (obis === energy && attr === 3) return { t: 'structure', v: [{ t: 'i8', v: -3 }, { t: 'enum', v: 30 }] } as DlmsData;
      if (obis === BILLING && attr === 2) return { t: 'array', v: [{ t: 'structure', v: [{ t: 'null' }, { t: 'u32', v: 1234568 }] }] } as DlmsData;
      return get(c, obis, attr, a);
    }) as DlmsClient['get'];
    const r = await readBillingMode(client, 'M-scale', 1);
    expect(r.billing[0].find((x) => x.obis === energy)).toMatchObject({ value: 1234.568, unit: 'Wh', raw: 1234568 });
    expect(r.unchecked).toBe(false);
  });

  /** A load register that answers with this scaler, or refuses. */
  const scale = (client: DlmsClient, obis: string, scaler: number | null): DlmsClient => ({ get: async (c: number, o: string, attr: number, a?: SelectiveAccess): Promise<DlmsData> => {
    if (o === obis && attr === 3) { if (scaler === null) throw new Error('data-access-result 3'); return { t: 'structure', v: [{ t: 'i8', v: scaler }, { t: 'enum', v: 27 }] } as DlmsData; }
    return client.get(c, o, attr, a);
  } }) as unknown as DlmsClient;
  const demand = '1.0.1.27.0.255';

  it('gives rows queued raw by an older version the scale of the meter, but not when the meter refuses it', async () => {
    const mac = 'M-old-queue';
    const row1 = saved(clockAt(1)).map((r) => (r.obis === demand ? { ...r, raw: 1003, value: 1003, missing: false } : r));
    await db.appendPending(mac, [row1], { from: 1, to: 1 });
    await db.setProgress(mac, { lastEntry: 1, lastClock: clockAt(1) });
    const meter1 = fake({ [BILLING]: 0, [PQ]: 0, [LOAD]: 1 }).client;
    const cell = async () => (await db.getPending(mac))!.rows[0].find((r) => r.obis === demand);
    expect((await readBillingMode(scale(meter1, demand, -3), mac, 1)).noScale).not.toContain('demandImport');
    expect(await cell()).toMatchObject({ raw: 1003, value: 1.003, unit: 'W', scaler: -3 });
    expect((await readBillingMode(scale(meter1, demand, null), mac, 1)).noScale).toContain('demandImport');
    expect(await cell()).toMatchObject({ value: 1.003, unit: 'W' });
  });

  it('units that older versions guessed are gone from saved reads and queues, and those rows can still be cleared', async () => {
    const column = { key: 'demandImport', obis: demand, unit: 'kW', scaler: 0 };
    await db.saveRead({ mac: 'M', name: '9900000001', at: 1, profile: { kind: 'load', obis: LOAD, periodSec: 900, entries: 1, columns: [column], rows: [[0, 873000]] } } as never);
    expect((await db.listReads())[0].profile).toMatchObject({ columns: [{ unit: '' }], noScale: ['demandImport'] });
    const row = saved(clockAt(1)).map((r) => (r.obis === demand ? { ...r, raw: 1003, value: 1003, unit: 'kW', missing: false } : r));
    await db.appendPending('M-guess', [row], { from: 1, to: 1 });
    const { rows } = (await db.getPending('M-guess'))!;
    expect(rows[0].find((r) => r.obis === demand)).toMatchObject({ raw: 1003, unit: '' });
    await db.removePending('M-guess', rows);
    expect(await db.getPending('M-guess')).toBeUndefined();
  });

  it('a queue stays unchecked until the unchecked rows are gone, also one from an older version', async () => {
    const mac = 'M-doubt';
    await db.appendPending(mac, [saved(null)], { from: 1, to: 1, unchecked: true });
    await db.appendPending(mac, [saved(clockAt(2))], { from: 2, to: 2 });
    const all = (await db.getPending(mac))!;
    expect(all.unchecked).toBe(true);
    await db.removePending(mac, all.rows);
    await db.appendPending(mac, [saved(clockAt(3))], { from: 3, to: 3 });
    expect((await db.getPending(mac))!.unchecked).toBe(false);
    const d = await new Promise<IDBDatabase>((r) => { const q = indexedDB.open('emeter'); q.onsuccess = () => r(q.result); });
    const tx = d.transaction('pending', 'readwrite');
    tx.objectStore('pending').put({ entries: [[1, saved(clockAt(1))], [2, saved(clockAt(2))]] }, 'M-live-version');
    await new Promise((r) => { tx.oncomplete = r; }); d.close();
    expect((await db.getPending('M-live-version'))!.unchecked).toBe(true);
    await db.removePending('M-live-version', [saved(clockAt(1))]);
    expect((await db.getPending('M-live-version'))!.unchecked).toBe(true);
  });

  it('writes progress only after pending resolves', async () => {
    const mac = 'M-order';
    const order: string[] = [];
    const ap = vi.spyOn(db, 'appendPending').mockImplementation(async () => { await new Promise((r) => setTimeout(r, 20)); order.push('pending'); });
    const sp = vi.spyOn(db, 'setProgress').mockImplementation(async () => { order.push('progress'); });
    try {
      await readBillingMode(fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 2 }).client, mac, 1);
    } finally { ap.mockRestore(); sp.mockRestore(); }
    expect(order).toEqual(['pending', 'progress']);
  });

  it('full re-read keeps unexported rows the meter no longer holds, also newer ones', async () => {
    const mac = 'M-stale';
    await db.appendPending(mac, Array.from({ length: 9 }, (_, i) => saved(clockAt(i + 1))), { from: 1, to: 9 });
    await db.setProgress(mac, { lastEntry: 9, lastClock: 12345 });
    const r = await readBillingMode(fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 4 }).client, mac, 1);
    expect(r.fullReread).toBe(true);
    const pend = await db.getPending(mac);
    expect(pend).toMatchObject({ from: 1, to: 4 });
    expect(pend?.rows.map((r) => r[0].value)).toEqual([5, 6, 7, 8, 9, 1, 2, 3, 4].map(clockAt));
  });

  const clocks = async (mac: string) => (await db.getPending(mac))!.rows.map((r) => r[0].value);
  const meter = (n: number, first: number) => fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: n }, (i) => clockAt(first + i - 1)).client;

  it('a full re-read keeps unexported rows the buffer has dropped, also over a second one', async () => {
    const mac = 'M-ring';
    await db.appendPending(mac, [1, 2, 3, 4].map((n) => saved(clockAt(n))), { from: 1, to: 4 });
    await db.setProgress(mac, { lastEntry: 4, lastClock: 12345 });
    expect((await readBillingMode(meter(3, 3), mac, 1)).fullReread).toBe(true); // holds rows 3..5 now
    expect(await clocks(mac)).toEqual([1, 2, 3, 4, 5].map(clockAt));
    await db.setProgress(mac, { lastEntry: 3, lastClock: 12345 });
    await readBillingMode(meter(2, 5), mac, 1);
    expect(await clocks(mac)).toEqual([1, 2, 3, 4, 5, 6].map(clockAt));
  });

  it('skips no row when a full buffer moves right after the marker was checked', async () => {
    const mac = 'M-moves';
    await db.setProgress(mac, { lastEntry: 5, lastClock: clockAt(5) });
    let asked = 0;
    const { client } = fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 8 });
    const get = client.get.bind(client);
    client.get = (async (c: number, obis: string, attr: number, a?: SelectiveAccess) => {
      const moved = obis === LOAD && attr === 2 && ++asked > 1 && a?.kind === 'by-entry';
      return get(c, obis, attr, moved ? { ...a, fromEntry: a.fromEntry + 1, toEntry: a.toEntry + 1 } : a);
    }) as DlmsClient['get'];
    expect((await readBillingMode(client, mac, 1)).loadAdded.map((r) => r[0].value)).toEqual([6, 7, 8].map(clockAt));
  });

  it('keeps every unexported row when the re-read finds an empty buffer', async () => {
    const mac = 'M-empty';
    await db.appendPending(mac, [saved(clockAt(1))], { from: 1, to: 1 });
    await db.setProgress(mac, { lastEntry: 1, lastClock: clockAt(1) });
    await readBillingMode(meter(0, 1), mac, 1);
    expect(await clocks(mac)).toEqual([clockAt(1)]);
  });

  it('removes only the rows named, wherever they sit in the queue', async () => {
    const mac = 'M-remove';
    await db.appendPending(mac, [saved(1), saved(null)], { from: 1, to: 2 });
    await db.appendPending(mac, [saved(clockAt(1))], { from: 1, to: 1 });
    const file = (await db.getPending(mac))!.rows;
    await db.appendPending(mac, [saved(clockAt(2))], { from: 2, to: 2 });
    await db.removePending(mac, file);
    expect(await clocks(mac)).toEqual([clockAt(2)]);
    await db.removePending(mac, (await db.getPending(mac))!.rows);
    expect(await db.getPending(mac)).toBeUndefined();
  });

  /** A load buffer of rows first..first+n-1 whose link is lost once a read reaches past row `cut`. */
  const cutMeter = (n: number, first: number, cut = Infinity) =>
    fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: n }, (i) => { if (first + i - 1 > cut) throw new Error('link lost'); return clockAt(first + i - 1); });
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => clockAt(a + i));

  it('goes on with the load rows where the link was lost', async () => {
    const mac = 'M-cut', said: number[][] = [];
    await expect(readBillingMode(cutMeter(100, 1, 60).client, mac, 1, undefined, (...x) => said.push(x))).rejects.toThrow('link lost');
    expect(said).toEqual([[25, 100], [50, 100]]);
    expect(await clocks(mac)).toEqual(range(1, 50));
    const { client, loadGets } = cutMeter(100, 1);
    const r = await readBillingMode(client, mac, 1);
    expect(r).toMatchObject({ fullReread: false, unchecked: false });
    expect(r.loadAdded).toHaveLength(50);
    expect(Math.min(...loadGets().map((a) => a.fromEntry))).toBe(26); // the 25 rows that show the place
    expect(await clocks(mac)).toEqual(range(1, 100));
  });

  it('finds the place again when a full buffer moved on meanwhile, and keeps the queued rows it dropped', async () => {
    const mac = 'M-cut-ring';
    await expect(readBillingMode(cutMeter(200, 1, 160).client, mac, 1)).rejects.toThrow('link lost');
    const { client, loadGets } = cutMeter(200, 4); // rows 1..3 are gone, 201..203 are new
    const r = await readBillingMode(client, mac, 1);
    expect(r.fullReread).toBe(false);
    expect(r.loadAdded.map((x) => x[0].value)).toEqual(range(151, 203));
    expect(loadGets().filter((a) => a.fromEntry !== a.toEntry).every((a) => a.fromEntry >= 123)).toBe(true);
    expect(await clocks(mac)).toEqual(range(1, 203));
    expect(await db.getProgress(mac)).toMatchObject({ lastEntry: 200, lastClock: clockAt(203) });
  });

  it('a full re-read cut off and continued holds every row once', async () => {
    const mac = 'M-cut-full';
    await db.appendPending(mac, range(1, 90).map((c) => saved(c)), { from: 1, to: 90 });
    await db.setProgress(mac, { lastEntry: 101, lastClock: 12345 });
    await expect(readBillingMode(cutMeter(100, 11, 70).client, mac, 1)).rejects.toThrow('link lost');
    expect([...(await clocks(mac))].sort()).toEqual(range(1, 90).sort());
    expect((await readBillingMode(cutMeter(100, 11).client, mac, 1)).fullReread).toBe(false);
    expect(await clocks(mac)).toEqual(range(1, 110));
  });

  it('says so when the meter has overwritten rows between the queue and its oldest one', async () => {
    const mac = 'M-hole';
    await expect(readBillingMode(cutMeter(100, 1, 60).client, mac, 1)).rejects.toThrow('link lost');
    expect((await db.getPending(mac))!.unchecked).toBe(false);
    await readBillingMode(cutMeter(100, 97).client, mac, 1); // 51..96 are gone
    expect(await clocks(mac)).toEqual([...range(1, 50), ...range(97, 196)]);
    expect((await db.getPending(mac))!.unchecked).toBe(true);
  });

  it('a full re-read over a queue that starts later than the buffer is no hole, and holds clockless rows once', async () => {
    const mac = 'M-later', bad = () => fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 100 }, (n) => (n === 60 ? NaN : clockAt(n))).client;
    await db.appendPending(mac, range(61, 90).map((c) => saved(c)), { from: 61, to: 90 });
    await readBillingMode(cutMeter(100, 1).client, mac, 1);
    expect(await db.getPending(mac)).toMatchObject({ unchecked: false, from: 1, to: 100 });
    for (let i = 0; i < 2; i++) { await db.clearProgress('M-nan'); await readBillingMode(bad(), 'M-nan', 1); }
    expect((await db.getPending('M-nan'))!.rows).toHaveLength(100);
  });

  /** A meter that refuses by-entry access, or sends the whole buffer whatever was asked. */
  const wholeOnly = (n: number, first: number, refuse: boolean) => {
    const { client } = cutMeter(n, first), get = client.get.bind(client);
    client.get = (async (c: number, obis: string, attr: number, a?: SelectiveAccess) => {
      if (obis !== LOAD || attr !== 2) return get(c, obis, attr, a);
      if (a && refuse) throw new Error('data-access-result 3');
      return get(c, obis, attr, { kind: 'by-entry', fromEntry: 1, toEntry: n } as SelectiveAccess);
    }) as DlmsClient['get'];
    return client;
  };
  it.each([true, false])('a meter that sends only whole buffers is read again on the next visits (refuses: %s)', async (refuse) => {
    const mac = `M-whole-${refuse}`;
    await readBillingMode(wholeOnly(100, 1, refuse), mac, 1);
    expect((await readBillingMode(wholeOnly(110, 1, refuse), mac, 1)).loadAdded).toHaveLength(10); // grown
    expect((await readBillingMode(wholeOnly(110, 4, refuse), mac, 1)).fullReread).toBe(true); // moved
    expect(await clocks(mac)).toEqual(range(1, 113));
    expect((await db.getPending(mac))!.unchecked).toBe(false);
  });

  it.each([1, 2, 4, 7])('a clock set back that repeats the marked row does not hide new rows (%s new)', async (fresh) => {
    // 100 rows, then the clock goes back an hour: 97..100 come again with the same values, then time goes on
    const at = (i: number) => clockAt(i <= 100 ? i : i - 4), mac = `M-back-${fresh}`;
    const ring = (first: number) => fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 100 }, (n) => at(first + n - 1)).client;
    await readBillingMode(ring(1), mac, 1);
    const r = await readBillingMode(ring(1 + fresh), mac, 1);
    expect(r.nothingNew).toBe(false);
    const want = Array.from({ length: 100 }, (_, n) => at(1 + fresh + n));
    expect((await db.getPending(mac))!.rows.slice(-fresh).map((x) => x[0].value)).toEqual(want.slice(-fresh));
    expect((await readBillingMode(ring(1 + fresh), mac, 1)).nothingNew).toBe(true);
  });

  it('knows the place by rows of several short visits', async () => {
    const mac = 'M-short';
    await readBillingMode(cutMeter(40, 1).client, mac, 1);
    for (const n of [41, 43]) expect((await readBillingMode(cutMeter(n, 1).client, mac, 1)).fullReread).toBe(false);
    expect((await db.getProgress(mac))!.tail).toHaveLength(25);
    const r = await readBillingMode(cutMeter(43, 6).client, mac, 1);
    expect([r.fullReread, r.loadAdded.length]).toEqual([false, 5]);
    expect(await clocks(mac)).toEqual(range(1, 48));
  });

  it.each([[151, 'before'], [203, 'among']])('a re-read cut off is not joined to rows the meter overwrote since, newer queued rows or not (oldest now %s)', async (first) => {
    const mac = `M-redo-${first}`;
    await db.appendPending(mac, range(201, 205).map((c) => saved(c)), { from: 196, to: 200 });
    await expect(readBillingMode(cutMeter(200, 6, 60).client, mac, 1)).rejects.toThrow('link lost'); // no marker: from row 6
    expect((await db.getPending(mac))!.unchecked).toBe(true); // 56..200 are not read yet
    await readBillingMode(cutMeter(200, first).client, mac, 1);
    expect((await clocks(mac)).slice(0, 51)).toEqual([...range(6, 55), clockAt(first === 203 ? 201 : 151)]);
    expect((await db.getPending(mac))!.unchecked).toBe(true);
  });

  it('a re-read cut off and continued is whole, with one row whose clock is unreadable held once', async () => {
    const mac = 'M-redo-nan';
    const at = (cut: number) => fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 100 }, (n) => { if (n > cut) throw new Error('link lost'); return n === 60 ? NaN : clockAt(n); }).client;
    await readBillingMode(at(100), mac, 1);
    await db.clearProgress(mac);
    await expect(readBillingMode(at(55), mac, 1)).rejects.toThrow('link lost');
    await readBillingMode(at(100), mac, 1);
    expect(await db.getPending(mac)).toMatchObject({ unchecked: false, from: 1, to: 100 });
    expect((await db.getPending(mac))!.rows).toHaveLength(100);
  });

  it('a clock set back far does not pass a hole for a queue that starts later', async () => {
    const mac = 'M-back-hole';
    await db.appendPending(mac, range(301, 350).map((c) => saved(c)), { from: 1, to: 50 });
    await readBillingMode(cutMeter(100, 200).client, mac, 1); // 200..299: later rows, an earlier clock
    expect((await db.getPending(mac))!.unchecked).toBe(true);
  });

  it('a row with the same clock but other values is not taken for the marked one', async () => {
    const mac = 'M-other-row';
    await readBillingMode(cutMeter(30, 1).client, mac, 1);
    await db.setProgress(mac, { ...(await db.getProgress(mac))!, tail: ['other'] });
    expect((await readBillingMode(cutMeter(30, 1).client, mac, 1)).fullReread).toBe(true);
    expect(await clocks(mac)).toEqual(range(1, 30));
  });

  it('does not advance progress when appendPending rejects', async () => {
    const mac = 'M-fail';
    const ap = vi.spyOn(db, 'appendPending').mockRejectedValue(new Error('quota'));
    const sp = vi.spyOn(db, 'setProgress');
    try {
      await expect(readBillingMode(fake({ [BILLING]: 1, [PQ]: 1, [LOAD]: 2 }).client, mac, 1)).rejects.toThrow('quota');
      expect(sp).not.toHaveBeenCalled();
    } finally { ap.mockRestore(); sp.mockRestore(); }
    expect(await db.getProgress(mac)).toBeUndefined();
  });
});
