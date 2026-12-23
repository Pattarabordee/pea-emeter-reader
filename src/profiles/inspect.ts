import type { DlmsClient } from '../dlms/client';
import { scalerUnitOf, type ProfileData } from './history';
import { readLive } from './live';

// Whole-meter inspection: a saved snapshot of the live values, and what the currents say about leakage. GETs only.
const PHASE_CURRENT = '1.0.31.7.0.255';
const NEUTRAL_CURRENT = '1.0.91.7.0.255'; // optional: not every meter has it
const ASSOCIATION_LN = '0.0.40.0.0.255'; // current association; attr 2 = object_list (every object this client may see)

export type CosemObject = { classId: number; obis: string };

export async function getObjectList(client: DlmsClient): Promise<CosemObject[]> {
  const d = await client.get(15, ASSOCIATION_LN, 2);
  if (d.t !== 'array') throw new Error('object_list is not an array');
  const out: CosemObject[] = [];
  for (const s of d.v) {
    if (s.t !== 'structure' || s.v.length < 3) continue;
    const [cls, , ln] = s.v;
    if ('v' in cls && typeof cls.v === 'number' && ln.t === 'octet' && ln.v.length === 6) out.push({ classId: cls.v, obis: Array.from(ln.v).join('.') });
  }
  return out;
}

/** Neutral current, or null when the meter refuses the register. `shifted` = readLive had to correct the decimal place of
 *  the phase current: whether the neutral needs that too is unknown, and a guess could hide a leak, so it is null too. */
async function readNeutral(client: DlmsClient, shifted: boolean): Promise<number | null> {
  if (shifted) return null;
  try {
    const d = await client.get(3, NEUTRAL_CURRENT, 2);
    const su = await scalerUnitOf(client, 3, NEUTRAL_CURRENT);
    if (!su || !('v' in d) || typeof d.v !== 'number') return null;
    return Number((d.v * 10 ** su.scaler).toFixed(4));
  } catch (e) {
    if (/data-access-result/.test((e as Error).message)) return null;
    throw e;
  }
}

/** `samples` rounds of the live registers plus the neutral current, one row each, in the shape the saved reads use. */
export async function readSnapshot(client: DlmsClient, type: 1 | 3, samples: number, note?: string, onRow?: (n: number) => void): Promise<ProfileData> {
  const out: ProfileData = { kind: 'live', note, obis: '', periodSec: 0, entries: 0, columns: [], rows: [] };
  const declared = await scalerUnitOf(client, 3, PHASE_CURRENT);
  for (let n = 1; n <= samples; n++) {
    const live = await readLive(client, type);
    // readLive turns any failure into a missing value; a refused or oddly typed register may pass as "no such value", a broken link may not
    const failed = live.find((r) => r.missing && r.error && !/data-access-result|bad scaler_unit|non-numeric/.test(r.error));
    if (failed) throw new Error(`${failed.key}: ${failed.error}`);
    const i = live.find((r) => r.key === 'current');
    const neutral = await readNeutral(client, !!i && !i.missing && !!declared && i.scaler !== declared.scaler);
    out.columns = [...live.map((r) => ({ key: r.key, obis: r.obis, unit: r.unit, scaler: r.scaler })), { key: 'currentN', obis: NEUTRAL_CURRENT, unit: 'A', scaler: 0 }];
    out.rows.push([Date.now(), ...live.map((r) => r.value), neutral]);
    out.entries = n;
    onRow?.(n);
  }
  return out;
}

export const LEAK_STATES = { normal: 'ใช้ไฟตามปกติ', noLoad: 'ถอดปลั๊กและปิดโหลดทั้งหมด (เมนยังเปิด)', mainOff: 'ปลดเมนเบรกเกอร์แล้ว' } as const;
export type LeakState = keyof typeof LEAK_STATES;
export type LeakResult = { level: 'ok' | 'suspect' | 'unknown'; text: string };

const FLOW_A = 0.01; // below this the reading counts as zero
const FLOW_W = 2;
const MIN_LOAD_A = 0.1; // comparing phase and neutral says nothing without a load
const LIMIT = 'มิเตอร์อาจไม่แสดงกระแสระดับสิบ mA ผลนี้จึงใช้แทนเครื่องวัดไฟรั่วหรือ RCD ไม่ได้';
const tolerance = (a: number) => Math.max(0.05, 0.05 * a); // two registers read seconds apart, each with its own error

/** What one measurement proves. A value that could not be read is never treated as zero. */
export function judgeLeak(state: LeakState, p: ProfileData, type: 1 | 3): LeakResult {
  // every sample of a column, without sign (some meters sign the current); null = missing
  const column = (key: string): (number | null)[] => {
    const at = p.columns.findIndex((c) => c.key === key);
    return p.rows.map((r) => (at < 0 || r[at + 1] == null ? null : Math.abs(r[at + 1]!)));
  };
  const peak = (key: string) => Math.max(0, ...column(key).map((x) => x ?? 0));

  if (state === 'normal') {
    if (type === 3) return { level: 'unknown', text: 'มิเตอร์ 3 เฟส: กระแสนิวทรัลเกิดจากโหลดไม่สมดุลได้ จึงใช้ตัดสินไฟรั่วไม่ได้ ให้วัดตอนปลดโหลดและตอนปลดเมนแทน' };
    const line = column('current'), neutral = column('currentN');
    if (neutral.every((x) => x == null)) return { level: 'unknown', text: 'มิเตอร์นี้ไม่ให้ค่ากระแสนิวทรัลที่เชื่อถือได้ จึงเทียบไม่ได้ ให้วัดตอนปลดโหลดและตอนปลดเมนแทน' };
    if ([...line, ...neutral].some((x) => x == null)) return { level: 'unknown', text: 'อ่านกระแสไม่ครบ จึงสรุปไม่ได้ ให้วัดใหม่' };
    const pairs = line.map((l, i) => ({ l: l!, n: neutral[i]!, d: Math.abs(l! - neutral[i]!), top: Math.max(l!, neutral[i]!) }));
    if (pairs.some((x) => x.top < MIN_LOAD_A)) return { level: 'unknown', text: `โหลดน้อยกว่า ${MIN_LOAD_A} A เทียบแล้วสรุปไม่ได้ ให้เปิดเครื่องใช้ไฟฟ้าแล้ววัดใหม่` };
    // a load that switches between the two reads looks like a difference, so every sample must agree
    const apart = pairs.filter((x) => x.d >= tolerance(x.top)).length;
    const w = pairs.reduce((x, y) => (y.d > x.d ? y : x)), seen = `สายไฟ ${w.l.toFixed(3)} A นิวทรัล ${w.n.toFixed(3)} A`;
    // with the earth bonded to the neutral at the main board, a leak to earth comes back through the meter's neutral
    if (!apart) return { level: 'ok', text: `กระแสไปและกลับใกล้เคียงกัน (${seen}) วิธีนี้ตรวจไม่พบไฟรั่วที่ต่ำกว่า ${tolerance(w.top).toFixed(2)} A และอาจไม่เห็นไฟรั่วในบ้านที่ต่อสายดินร่วมกับนิวทรัลที่ตู้เมน จึงควรวัดตอนปลดโหลดและตอนปลดเมนด้วย` };
    const back = pairs.filter((x) => x.n > x.l).length; // samples with more current in the neutral than in the line
    if (apart < pairs.length || pairs.length < 2 || (back && back < pairs.length)) return { level: 'unknown', text: `ค่าต่างไม่คงที่ (${seen}) โหลดอาจเปลี่ยนระหว่างอ่าน ให้วัดใหม่ตอนโหลดนิ่ง` };
    return { level: 'suspect', text: back
      ? `นิวทรัลมีกระแสมากกว่าสายไฟทุกครั้งที่อ่าน (${seen}) มักเกิดจากนิวทรัลต่อร่วมกับจุดอื่น หรือโหลดต่อข้ามมิเตอร์ มากกว่าไฟรั่ว ถ้าสายเฟสกับนิวทรัลสลับกันอยู่ อาจเป็นไฟรั่วลงดิน`
      : `กระแสกลับทางนิวทรัลน้อยกว่าสายไฟทุกครั้งที่อ่าน (${seen}) อาจมีไฟรั่วลงดิน หรือกระแสบางส่วนกลับทางสายดินที่ต่อร่วมกับนิวทรัล ให้วัดตอนปลดโหลดด้วย ถ้าตอนนั้นปกติ จุดที่รั่วอาจอยู่ในเครื่องใช้ไฟฟ้าที่ถอดปลั๊กไป` };
  }

  const phases = type === 1 ? ['current'] : ['current', 'currentL2', 'currentL3'];
  const i = Math.max(...phases.map(peak)), n = peak('currentN'), w = Math.max(peak('powerImport'), peak('powerExport'));
  if (i >= FLOW_A) {
    // readLive can only check the current's decimal place against a real load (GUNKUL meters declare it 10x too high)
    const amps = `${i.toFixed(3)} A${i < 0.3 ? ' (มิเตอร์บางรุ่นแสดงกระแสต่ำสูงเกินจริง 10 เท่า)' : ''}`;
    return { level: 'suspect', text: state === 'mainOff'
      ? `ยังมีกระแส ${amps} ทั้งที่ปลดเมนแล้ว: อาจมีไฟรั่วหรือมีการต่อใช้ไฟระหว่างมิเตอร์กับเมนเบรกเกอร์`
      : `ยังมีกระแส ${amps}: อาจเป็นไฟรั่วในบ้าน หรือยังมีอุปกรณ์ต่ออยู่ ให้ปลดเบรกเกอร์ย่อยทีละวงจรแล้ววัดซ้ำเพื่อหาวงจร` };
  }
  if (n >= FLOW_A) return { level: 'suspect', text: `สายไฟไม่มีกระแส แต่นิวทรัลมี ${n.toFixed(3)} A: นิวทรัลอาจต่อร่วมกับจุดอื่น` };
  if (w >= FLOW_W) return { level: 'unknown', text: `กระแสอ่านได้ 0 แต่กำลังไฟยังอ่านได้ ${w.toFixed(0)} W ค่าขัดกัน จึงสรุปไม่ได้ ให้วัดใหม่` };
  if (!p.rows.length || phases.some((k) => column(k).some((x) => x == null))) return { level: 'unknown', text: 'อ่านกระแสไม่ครบ จึงสรุปไม่ได้ ให้วัดใหม่' };
  return { level: 'ok', text: `ไม่พบกระแสไหล${state === 'mainOff' ? 'ในช่วงมิเตอร์ถึงเมนเบรกเกอร์' : 'ขณะปลดโหลดทั้งหมด'} (ตรวจแบบมิเตอร์ ${type} เฟส) ${LIMIT}` };
}
