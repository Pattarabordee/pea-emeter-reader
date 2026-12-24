import type { Reading } from '../profiles/templates';

// Layout: UTF-8 BOM, then `# <key>: <json>` meta lines, then a header row, then one row per Reading.
// `record` is the 0-based index of the Reading[] in `rows`, so records stay distinguishable.
// A missing (or null) raw/value cell is empty, never 0.
const COLUMNS = ['record', 'key', 'obis', 'raw', 'scaler', 'unit', 'value', 'missing'] as const;

const esc = (s: string): string => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const num = (r: Reading, v: number | null): string => (r.missing || v === null ? '' : String(v));

export function toCsv(rows: Reading[][], meta: Record<string, unknown>): string {
  const lines = Object.entries(meta).map(([k, v]) => `# ${k}: ${JSON.stringify(v)}`);
  lines.push(COLUMNS.join(','));
  rows.forEach((record, i) =>
    record.forEach((r) =>
      lines.push([String(i), esc(r.key), esc(r.obis), num(r, r.raw), String(r.scaler), esc(r.unit), num(r, r.value), String(r.missing)].join(',')),
    ),
  );
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export function toJson(payload: unknown): string {
  return JSON.stringify(payload, null, 2);
}

// iPhone apps with their own web view (Bluefy) may ignore a download link or open the file over the app.
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** The only browser-touching function: hands the file to the browser and says so in a bar above the tabs. On iPhone the
 *  bar's button does the saving, through the share sheet, which opens only on a tap. */
export function download(filename: string, text: string, mime: string): void {
  const file = new File([text], filename, { type: mime }), ios = isIos();
  let canShare = !!navigator.canShare?.({ files: [file] });
  if (!ios) {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000); // a phone may start the download late
  }

  document.querySelector('.filebar')?.remove();
  const bar = document.createElement('div'), msg = document.createElement('span'), close = document.createElement('button');
  bar.className = 'banner filebar';
  msg.setAttribute('role', 'status');
  close.textContent = 'ปิด';
  close.onclick = () => bar.remove();
  bar.append(msg);
  if (ios) { // Chrome and Edge refuse to share CSV and JSON, and have downloaded the file anyway
    const b = document.createElement('button');
    const label = () => { b.textContent = canShare ? 'บันทึกไฟล์' : 'คัดลอกข้อมูล'; };
    label();
    b.onclick = async () => {
      b.disabled = true; // a second tap would be refused while the sheet is open
      try {
        if (canShare) await navigator.share({ files: [file] }); else await navigator.clipboard.writeText(text);
        msg.textContent = canShare ? `ส่งไฟล์ออกแล้ว: ${filename} เปิดดูว่ามีไฟล์จริงก่อนล้างข้อมูล` : `คัดลอกแล้ว วางในแอปโน้ตและตั้งชื่อว่า ${filename}`;
      } catch (e) {
        if ((e as Error).name === 'AbortError') return; // the user closed the share sheet
        msg.textContent = `ยังไม่ได้บันทึก ${filename} (${(e as Error).message}) อย่าเพิ่งปิดหน้านี้หรือล้างข้อมูล${canShare ? ' กด "คัดลอกข้อมูล" แล้ววางในแอปโน้ต' : ''}`;
        canShare = false;
        label();
      } finally { b.disabled = false; }
    };
    bar.append(b);
  }
  bar.append(close);
  document.body.append(bar);
  msg.textContent = !ios ? `สั่งดาวน์โหลดแล้ว: ${filename} เปิดดูในโฟลเดอร์ดาวน์โหลดว่ามีไฟล์จริงก่อนล้างข้อมูล`
    : canShare ? `ยังไม่ได้บันทึก: ${filename} กด "บันทึกไฟล์" แล้วเลือก "บันทึกไปยังไฟล์"`
      : `ยังไม่ได้บันทึก: ${filename} แอปนี้บันทึกไฟล์ไม่ได้ กด "คัดลอกข้อมูล" แล้ววางในแอปโน้ต`;
}
