import { describe, it, expect } from 'vitest';
import { judgeLeak, readSnapshot } from './inspect';
import type { ProfileData } from './history';
import type { DlmsClient } from '../dlms/client';
import type { DlmsData } from '../dlms/types';

const snap = (keys: string[], ...rows: (number | null)[][]): ProfileData => ({
  kind: 'live', obis: '', periodSec: 0, entries: rows.length, columns: keys.map((key) => ({ key, obis: '', unit: 'A', scaler: 0 })), rows: rows.map((r) => [0, ...r]),
});
const LN = ['current', 'currentN'];

describe('judgeLeak', () => {
  it('current with the main breaker off is suspect, zero is ok', () => {
    expect(judgeLeak('mainOff', snap(LN, [0, null], [0.12, null]), 1)).toMatchObject({ level: 'suspect' });
    expect(judgeLeak('mainOff', snap(LN, [0, null], [0, null]), 1).level).toBe('ok');
  });
  it('an unreadable current is unknown, never ok', () => {
    expect(judgeLeak('mainOff', snap(LN, [null, null]), 1).level).toBe('unknown');
    expect(judgeLeak('noLoad', snap(LN, [0, null], [null, null]), 1).level).toBe('unknown');
    expect(judgeLeak('noLoad', snap([]), 1).level).toBe('unknown');
  });
  it('3-phase needs every phase to call it ok, but one flowing phase is enough to suspect', () => {
    const k = ['current', 'currentL2', 'currentL3'];
    expect(judgeLeak('mainOff', snap(k, [0, 0, null]), 3).level).toBe('unknown');
    expect(judgeLeak('mainOff', snap(k, [0, 0.5, null]), 3).level).toBe('suspect');
    expect(judgeLeak('mainOff', snap(k, [0, 0, 0]), 3).level).toBe('ok');
  });
  it('neutral flow, power flow or a signed current is never ok', () => {
    expect(judgeLeak('mainOff', snap(LN, [0, 0.5]), 1).level).toBe('suspect');
    expect(judgeLeak('mainOff', snap(LN, [-2, null]), 1).level).toBe('suspect');
    expect(judgeLeak('mainOff', snap(['current', 'powerImport'], [0, 451]), 1).level).toBe('unknown');
  });
  it('normal use without a load or with a missing sample is unknown, and ok states its limit', () => {
    expect(judgeLeak('normal', snap(LN, [0, 0], [0, 0]), 1).level).toBe('unknown');
    expect(judgeLeak('normal', snap(LN, [5, 5], [5, null]), 1).level).toBe('unknown');
    expect(judgeLeak('normal', snap(LN, [20, 19.1], [20, 19.1]), 1)).toMatchObject({ level: 'ok', text: expect.stringContaining('1.00 A') });
  });
  it('normal use compares phase with neutral, in every sample', () => {
    expect(judgeLeak('normal', snap(LN, [5, 5.05], [5, 4.98]), 1).level).toBe('ok');
    expect(judgeLeak('normal', snap(LN, [5, 4], [5.1, 4.1]), 1).level).toBe('suspect');
    expect(judgeLeak('normal', snap(LN, [5, 4], [5, 5]), 1).level).toBe('unknown'); // load switched between the two reads
    expect(judgeLeak('normal', snap(LN, [5, null]), 1).level).toBe('unknown');
    expect(judgeLeak('normal', snap(LN, [5, 4], [4, 5]), 1).level).toBe('unknown'); // the direction must hold too
    expect(judgeLeak('normal', snap(LN, [5, 4], [5, 4]), 1).text).toMatch(/น้อยกว่าสายไฟ.*รั่วลงดิน/);
    expect(judgeLeak('normal', snap(LN, [4, 5], [4, 5]), 1).text).toMatch(/มากกว่าสายไฟ.*มากกว่าไฟรั่ว/);
    expect(judgeLeak('normal', snap(LN, [5, 1], [5, 1]), 3).level).toBe('unknown');
  });
});

describe('readSnapshot', () => {
  const su = (s: number, u: number): DlmsData => ({ t: 'structure', v: [{ t: 'i8', v: s }, { t: 'enum', v: u }] });
  const fake = (neutral: () => DlmsData, iScaler = -2) => ({
    async get(_c: number, obis: string, attr: number): Promise<DlmsData> {
      const reg: Record<string, [number, number, number]> = { // raw, scaler, unit; the GUNKUL field values with the wrong current decade
        '1.0.12.7.0.255': [22951, -2, 35], '1.0.31.7.0.255': [873, iScaler, 33], '1.0.9.7.0.255': [20293, -2, 28],
      };
      if (obis === '1.0.91.7.0.255') return attr === 3 ? su(-2, 33) : neutral();
      if (!reg[obis]) throw new Error('data-access-result 4');
      return attr === 3 ? su(reg[obis][1], reg[obis][2]) : { t: 'u32', v: reg[obis][0] };
    },
  }) as unknown as DlmsClient;
  const at = (p: ProfileData, key: string) => p.rows[0][p.columns.findIndex((c) => c.key === key) + 1];

  it('leaves the neutral empty when the phase current needed a decade correction: guessing could hide a leak', async () => {
    const p = await readSnapshot(fake(() => ({ t: 'u32', v: 870 })), 1, 2);
    expect(p.rows).toHaveLength(2);
    expect(at(p, 'current')).toBeCloseTo(0.873, 6);
    expect(at(p, 'currentN')).toBeNull();
  });
  it('a refused neutral is empty, but a lost link fails the read', async () => {
    expect(at(await readSnapshot(fake(() => { throw new Error('data-access-result 4'); }, -3), 1, 1), 'currentN')).toBeNull();
    await expect(readSnapshot(fake(() => { throw new Error('link lost'); }, -3), 1, 1)).rejects.toThrow('link lost');
  });
});
