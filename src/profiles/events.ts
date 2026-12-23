// PEA event codes, confirmed from the PEA "Power Quality log" slide (2026-11-09). The raw code is always shown too.
export const EVENT_CODE: Record<number, string> = {
  1: 'ไฟดับ (power down)', 2: 'ไฟกลับมา (power up)', 3: 'เปลี่ยนเวลาออมแสง', 4: 'ตั้งนาฬิกา (เวลาเดิม)', 5: 'ตั้งนาฬิกา (เวลาใหม่)',
  6: 'นาฬิกาผิด', 7: 'ควรเปลี่ยนแบตเตอรี่', 8: 'แบตเตอรี่ต่ำ', 40: 'เปิดฝาครอบขั้ว', 41: 'ปิดฝาครอบขั้ว', 42: 'ตรวจพบสนามแม่เหล็ก DC แรง',
  43: 'สนามแม่เหล็ก DC หายไป', 44: 'เปิดฝาครอบมิเตอร์', 45: 'ปิดฝาครอบมิเตอร์',
  85: 'แรงดัน L1 ปกติ (Voltage L1 normal)', 86: 'แรงดัน L2 ปกติ (Voltage L2 normal)', 87: 'แรงดัน L3 ปกติ (Voltage L3 normal)',
  202: 'แรงดันตก L1 (Under Voltage L1)', 203: 'แรงดันตก L2 (Under Voltage L2)', 204: 'แรงดันตก L3 (Under Voltage L3)',
  209: 'แรงดันเกิน L1 (Over Voltage L1)', 210: 'แรงดันเกิน L2 (Over Voltage L2)', 211: 'แรงดันเกิน L3 (Over Voltage L3)',
  255: 'ล้าง event log (Event log cleared)',
};
export const UNDER_V = new Set([202, 203, 204]);
export const OVER_V = new Set([209, 210, 211]);
export const isEventCodeObis = (obis: string) => obis.startsWith('0.0.96.11.');

// Alarm descriptors of a billing row: one bit per condition seen in that period, without a time or a count.
// Bits as in the public PEA test procedure for RMTR-038/2564 (draft V2.1); it states no number for the phase/neutral
// interchange, inferred to be 14 from its neighbours, so that text says it is an inference. A bit not listed here is shown by its number.
const ALARM: Record<string, Record<number, string>> = {
  '0.0.97.98.20.255': { 0: 'นาฬิกาผิด', 13: 'นิวทรัลหาย', 14: 'น่าจะเป็นสลับสายเฟสกับนิวทรัล (บิต 14)', 15: 'สลับสายเข้ากับออก', 16: 'เปิดฝาครอบขั้ว' },
  '0.0.97.98.21.255': {
    0: 'ไฟดับทุกเฟส', 1: 'ไฟกลับมาทุกเฟส', 2: 'แรงดันหาย L1', 3: 'แรงดันหาย L2', 4: 'แรงดันหาย L3',
    5: 'แรงดันกลับปกติ L1', 6: 'แรงดันกลับปกติ L2', 7: 'แรงดันกลับปกติ L3', 10: 'กระแสย้อน', 11: 'ลำดับเฟสผิด',
    14: 'คุณภาพแรงดันผิดปกติ L1', 15: 'คุณภาพแรงดันผิดปกติ L2', 16: 'คุณภาพแรงดันผิดปกติ L3', 18: 'มีการเชื่อมต่ออ่านมิเตอร์',
  },
};
export const ALARM_CAUTION = 'แจ้งเตือนบอกว่าเคยเกิดในงวดนั้น ไม่บอกเวลาและจำนวนครั้ง แจ้งเตือนเรื่องสายอย่างเดียวยังสรุปไม่ได้ ต้องตรวจหน้างาน';
/** A billing minimum is the lowest 60-second average of the period, so an outage within a minute pulls it down. */
export const LOW_V = 150;

export const isAlarm = (obis: string) => obis in ALARM;
/** What a number on screen means, or '' when it speaks for itself. */
export function meaning(c: { key: string; obis: string; unit: string }, v: number | null): string {
  if (v == null) return '';
  if (isEventCodeObis(c.obis)) return EVENT_CODE[v] ?? '';
  const bits = ALARM[c.obis];
  if (bits && Number.isInteger(v) && v >= 0) {
    const on = Array.from({ length: 32 }, (_, n) => n).filter((n) => Math.floor(v / 2 ** n) % 2 === 1);
    return on.length ? on.map((n) => bits[n] ?? `บิต ${n}`).join(', ') : 'ไม่มีแจ้งเตือน';
  }
  return /^voltageL\dMin$/.test(c.key) && c.unit === 'V' && v < LOW_V ? `ต่ำกว่า ${LOW_V} V: น่าจะเป็นไฟดับ เฟสหาย หรืออ่านผิด มากกว่าไฟตก` : '';
}
