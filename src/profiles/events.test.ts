import { describe, expect, it } from 'vitest';
import { profileCsv } from '../export/profileFiles';
import { meaning } from './events';

const A1 = { key: 'alarm1', obis: '0.0.97.98.20.255', unit: '' }, A2 = { key: 'alarm2', obis: '0.0.97.98.21.255', unit: '' };
const vmin = (unit = 'V') => ({ key: 'voltageL1Min', obis: '1.0.12.27.0.255', unit });

describe('meaning', () => {
  it('goes into the CSV under its own header, a low voltage only when there is one', () => {
    const csv = (v: number) => profileCsv({ kind: 'billing', obis: '', periodSec: 0, entries: 1, columns: [{ ...vmin(), scaler: 0 }, { ...A1, scaler: 0 }], rows: [[0, v, 8192]] }).split('\r\n');
    const [head, row] = csv(90);
    expect(head.split(',')).toHaveLength(5);
    expect(row.split(',').slice(1)).toEqual(['90', '8192', expect.stringContaining('ไฟดับ'), 'นิวทรัลหาย']);
    expect(csv(220)[0].split(',')).toHaveLength(4);
  });
  it('names every alarm bit that is set, and shows the number of one it does not know', () => {
    expect(meaning(A1, 2 ** 13 + 2 ** 16)).toBe('นิวทรัลหาย, เปิดฝาครอบขั้ว');
    expect(meaning(A1, 2 ** 14)).toMatch(/น่าจะเป็น.*บิต 14/);
    expect(meaning(A2, 262179)).toBe('ไฟดับทุกเฟส, ไฟกลับมาทุกเฟส, แรงดันกลับปกติ L1, มีการเชื่อมต่ออ่านมิเตอร์');
    expect(meaning(A1, 2 ** 31)).toBe('บิต 31');
  });
  it('zero is no alarm, an unread one says nothing', () => {
    expect(meaning(A1, 0)).toBe('ไม่มีแจ้งเตือน');
    expect(meaning(A1, null)).toBe('');
  });
  it('a billing minimum under 150 V is flagged, only when it is known to be volts', () => {
    expect(meaning(vmin(), 149.99)).toContain('ไฟดับ');
    expect(meaning(vmin(), 150)).toBe('');
    expect(meaning(vmin(''), 100)).toBe('');
    expect(meaning({ ...vmin(), key: 'voltageL1Avg' }, 100)).toBe('');
  });
});
