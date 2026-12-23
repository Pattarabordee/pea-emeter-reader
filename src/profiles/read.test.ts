import { describe, it, expect } from 'vitest';
import type { DlmsClient } from '../dlms/client';
import type { DlmsData } from '../dlms/types';
import type { SelectiveAccess } from '../dlms/get';
import type { ColumnSpec } from './templates';
import { readRange } from './read';

const OBIS = '1.0.99.1.0.255';
const cols: ColumnSpec[] = [{ key: 'n', obis: '1.0.1.8.0.255', kind: 'u32', scaler: 0, unit: '' }];
const row = (n: number): DlmsData => ({ t: 'structure', v: [{ t: 'u32', v: n }] });
const all = (total: number) => Array.from({ length: total }, (_, i) => row(i + 1));

function fake(total: number, rejectSelective = false) {
  const calls: Array<{ attr: number; access?: SelectiveAccess }> = [];
  const client = {
    get: async (_c: number, _o: string, attr: number, access?: SelectiveAccess) => {
      calls.push({ attr, access });
      if (!access) return { t: 'array', v: all(total) } as DlmsData;
      if (rejectSelective) throw new Error('GET: data-access-result 4 (read-write-denied)');
      if (access.kind !== 'by-entry') throw new Error('unexpected access');
      return { t: 'array', v: all(total).slice(access.fromEntry - 1, access.toEntry) } as DlmsData;
    },
  } as unknown as DlmsClient;
  return { client, calls };
}
const vals = (r: Awaited<ReturnType<typeof readRange>>) => r.map((x) => x[0].value);

describe('readRange', () => {
  it('reads 60 rows in 3 GETs of 25/25/10', async () => {
    const { client, calls } = fake(60);
    const r = await readRange(client, OBIS, cols, 1, 60);
    expect(r).toHaveLength(60);
    expect(vals(r)[59]).toBe(60);
    expect(calls.map((c) => c.access && c.access.kind === 'by-entry' ? c.access.toEntry - c.access.fromEntry + 1 : -1)).toEqual([25, 25, 10]);
  });

  it('goes on from the last row it got when the meter caps an answer, and never takes an empty one for the end', async () => {
    const capped = (cap: number) => ({ get: async (_c: number, _o: string, _a: number, a: { fromEntry: number; toEntry: number }) =>
      ({ t: 'array', v: all(60).slice(a.fromEntry - 1, Math.min(a.toEntry, a.fromEntry - 1 + cap)) }) }) as unknown as DlmsClient;
    expect(vals(await readRange(capped(7), OBIS, cols, 1, 60))).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    await expect(readRange(capped(0), OBIS, cols, 1, 60)).rejects.toThrow(/no rows/);
  });

  it('takes the asked rows when the meter ignores the range, and never calls a short buffer complete', async () => {
    const ignores = { get: async () => ({ t: 'array', v: all(60) }) } as unknown as DlmsClient;
    expect(vals(await readRange(ignores, OBIS, cols, 1, 60))).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(vals(await readRange(ignores, OBIS, cols, 31, 60))[0]).toBe(31);
    const timed: ColumnSpec[] = [{ key: 'clock', obis: '0.0.1.0.0.255', kind: 'datetime', scaler: 0, unit: '' }];
    const page = Array.from({ length: 25 }, (_, i): DlmsData => ({ t: 'structure', v: [{ t: 'datetime', v: { date: new Date(i * 9e5), missing: false } }] }));
    const stuck = { get: async () => ({ t: 'array', v: page }) } as unknown as DlmsClient;
    const timedRows = (n: number) => Array.from({ length: n }, (_, i): DlmsData => ({ t: 'structure', v: [{ t: 'datetime', v: { date: new Date(i * 9e5), missing: false } }] }));
    let asks = 0;
    const meter = (cap: number, movesEvery = Infinity) => ({ get: async (_c: number, _o: string, _a: number, a: { fromEntry: number; toEntry: number }) => {
      const gone = Math.floor(asks++ / movesEvery);
      return { t: 'array', v: timedRows(600).slice(a.fromEntry - 1 + gone, Math.min(a.toEntry, a.fromEntry - 1 + cap) + gone) };
    } }) as unknown as DlmsClient;
    const want = Array.from({ length: 300 }, (_, i) => i * 9e5);
    for (const m of [meter(1), meter(2), meter(99, 2)]) { asks = 0; expect(vals(await readRange(m, OBIS, timed, 1, 300))).toEqual(want); }
    await expect(readRange(stuck, OBIS, timed, 1, 100)).rejects.toThrow('do not go on');
    let kept = 0;
    await expect(readRange(fake(20, true).client, OBIS, cols, 1, 50, { onChunk: (n) => { kept = n; } })).rejects.toThrow('got 20 of 50');
    expect(kept).toBe(20);
    await expect(readRange(fake(20, true).client, OBIS, cols, 11, 50, { onChunk: (n) => { kept = n; } })).rejects.toThrow('got 10 of 40');
    expect(kept).toBe(10);
  });

  it('returns [] with no GET when toEntry < fromEntry', async () => {
    const { client, calls } = fake(10);
    expect(await readRange(client, OBIS, cols, 5, 4)).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('falls back to a plain attr-2 GET + client-side slice when by-entry is rejected', async () => {
    const { client, calls } = fake(20, true);
    let fired = 0;
    const r = await readRange(client, OBIS, cols, 5, 8, { onFallback: () => fired++ });
    expect(vals(r)).toEqual([5, 6, 7, 8]);
    expect(fired).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({ attr: 2, access: undefined });
  });

  it('does not swallow non-access errors', async () => {
    const client = { get: async () => { throw new Error('timeout'); } } as unknown as DlmsClient;
    await expect(readRange(client, OBIS, cols, 1, 5)).rejects.toThrow('timeout');
  });
});
