import { describe, expect, it } from 'vitest';
import type { DlmsClient } from '../dlms/client';
import type { DlmsData } from '../dlms/types';
import { readProfile, type ProfileData } from './history';

const OBIS = '0.0.99.98.1.255';
type Row = [clock: number, value: number];
const unique = (n: number): Row[] => Array.from({ length: n }, (_, i) => [i * 60_000 + 1e12, i % 3]);
const u = (v: number) => ({ t: 'u32', v }) as DlmsData;
const octet = (o: string) => ({ t: 'octet', v: Uint8Array.from(o.split('.').map(Number)) }) as DlmsData;
const struct = (v: DlmsData[]) => ({ t: 'structure', v }) as DlmsData;

/** A full ring buffer of `size` rows out of `rows`; `gone` = rows it has pushed out so far. */
function ring(rows: Row[], size: number, before: (m: { gone: number; cap: number; asks: number }) => void = () => {}) {
  const m = { gone: 0, cap: 99, asks: 0 };
  const client = { get: async (_c: number, _o: string, attr: number, a: { fromEntry: number; toEntry: number }) => {
    if (attr === 4) return u(900);
    if (attr === 7) return u(size);
    if (attr === 3) return { t: 'array', v: [['0.0.1.0.0.255', 8], ['0.0.96.11.1.255', 1]].map(([o, c]) => struct([u(c as number), octet(o as string), u(2), u(0)])) };
    m.asks++; before(m);
    const to = Math.min(a.toEntry, size, a.fromEntry - 1 + m.cap);
    return { t: 'array', v: rows.slice(m.gone + a.fromEntry - 1, m.gone + to).map(([c, v]) => struct([{ t: 'datetime', v: { date: new Date(c), missing: Number.isNaN(c) } } as unknown as DlmsData, u(v)])) };
  } } as unknown as DlmsClient;
  const read = (partials: ProfileData[] = []) => readProfile(client, 'log', 1, null, OBIS, undefined, partials);
  return { m, read };
}
const cutAt = async (ask: number, rows: Row[], size: number) => {
  const r = ring(rows, size, (m) => { if (m.asks >= ask) throw new Error('link lost'); });
  const p = await r.read();
  expect(p.error).toBe('link lost');
  return p;
};
/** Every row the meter wrote between the first and the last one kept, in order. */
const whole = (p: ProfileData, rows: Row[]) => {
  const at = rows.findIndex(([c]) => c === p.rows[0][0]);
  expect(p.rows).toEqual(rows.slice(at, at + p.rows.length));
};

describe('reading a ring buffer', () => {
  it('does not take an equal event that came later for the last saved one', async () => {
    const rows = unique(400);
    rows[140] = [...rows[99]];
    const cut = await cutAt(5, rows, 200);
    expect(cut.rows).toHaveLength(100);
    const later = ring(rows, 200);
    later.m.gone = 140;
    const p = await later.read([cut]);
    expect(p.rows).toEqual(rows.slice(140, 340));
  });

  it('does not take a pair of events that came again for the last saved pair', async () => {
    const rows = unique(400);
    rows[140] = [...rows[98]]; rows[141] = [...rows[99]];
    const cut = await cutAt(5, rows, 200), later = ring(rows, 200);
    expect(cut.rows).toHaveLength(100);
    later.m.gone = 140;
    expect((await later.read([cut])).rows).toEqual(rows.slice(140, 340));
  });

  it('loses no equal event when the buffer moves right between two of them', async () => {
    for (const [same, step] of [[[25, 24], 1], [[26, 24], 2]] as [number[], number][]) {
      const rows = unique(200);
      rows[same[0]] = [...rows[same[1]]];
      const r = ring(rows, 100, (m) => { if (m.asks === 2) m.gone += step; });
      const p = await r.read();
      expect(p.error).toBeUndefined();
      expect(p.rows).toEqual(rows.slice(0, p.rows.length));
    }
  });

  it('starts again when the first rows of a one-row meter are dropped at once', async () => {
    for (let at = 2; at < 60; at++) {
      const rows = unique(100), p = await ring(rows, 60, (m) => { m.cap = 1; if (m.asks === at) m.gone++; }).read();
      expect([at, p.error, p.gapless]).toEqual([at, undefined, true]);
      whole(p, rows);
    }
  });

  it('does not vouch for a one-row meter that ignores where to start', async () => {
    const rows = Array.from({ length: 100 }, (): Row => [1e12, 1]);
    expect((await ring(rows, 60, (m) => { m.cap = 1; }).read()).gapless).toBeUndefined();
  });

  it('loses no row on a meter with one row per answer whose buffer moves', async () => {
    const rows = unique(100), r = ring(rows, 60, (m) => { m.cap = 1; if (m.asks === 40 || m.asks === 45) m.gone++; });
    const p = await r.read();
    expect(p).toMatchObject({ gapless: true });
    expect(p.error).toBeUndefined();
    whole(p, rows);
    expect(p.rows.length).toBeGreaterThanOrEqual(60);
  });

  it('does not mark rows without a clock, which nothing can check', async () => {
    const rows = unique(60).map(([, v]): Row => [NaN, v]);
    expect((await ring(rows, 60).read()).gapless).toBeUndefined();
  });

  it('checks on after a single short answer', async () => {
    const rows = unique(200), r = ring(rows, 150, (m) => { m.cap = m.asks === 3 ? 1 : 99; if (m.asks === 6) m.gone++; });
    const p = await r.read();
    expect(p.error).toBeUndefined();
    whole(p, rows);
  });

  it('does not continue a saved read that may have a hole', async () => {
    const rows = unique(300), cut = await cutAt(5, rows, 200);
    delete cut.gapless;
    cut.rows.splice(50, 1);
    const p = await ring(rows, 200, (m) => { if (m.asks === 2) m.gone++; }).read([cut]);
    expect(p.error).toBeUndefined();
    whole(p, rows);
  });

  it('keeps every row through random moves, cuts and answer sizes', async () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let done = 0, resumed = 0;
    for (let run = 0; run < 400; run++) {
      const rows = unique(400), size = 60 + rnd(120), cap = [1, 2, 7, 99][rnd(4)];
      const partials: ProfileData[] = [];
      let gone = 0;
      const at = (c: number | null) => rows.findIndex(([x]) => x === c);
      for (let visit = 0; visit < 4; visit++) {
        const cut = visit < 3 ? 3 + rnd(80) : Infinity;
        const r = ring(rows, size, (m) => { m.cap = rnd(20) ? cap : 1; if (!rnd(25) && m.gone < 150) m.gone++; if (m.asks >= cut) throw new Error('link lost'); });
        r.m.gone = gone;
        const newest = gone + size - 1; // when the visit began
        const p = await r.read(partials);
        if (p.rows.length) { expect(p.gapless).toBe(true); whole(p, rows); }
        if (!p.error) { done++; if (p.rows.length > size) resumed++; expect(at(p.rows[p.rows.length - 1][0])).toBeGreaterThanOrEqual(newest); expect(at(p.rows[0][0])).toBeLessThanOrEqual(r.m.gone); break; }
        if (p.rows.length) partials.unshift(p);
        gone = Math.min(150, r.m.gone + rnd(10));
      }
    }
    // not vacuous: the buffer moves here far more often than every 15 minutes, so many reads rightly end in an error
    expect(done).toBeGreaterThan(250);
    expect(resumed).toBeGreaterThan(20);
  });
});
