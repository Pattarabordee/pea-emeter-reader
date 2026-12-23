import { getCaptureObjects, getEntriesInUse, readRowsByEntry } from '../dlms/profile';
import { decodeRow } from '../profiles/decode';
import { billingTemplate, eventTemplate, loadTemplate, verifyCapture, type ColumnSpec, type Reading } from '../profiles/templates';
import { download, toCsv, toJson } from '../export/export';
import { bangkokIso, exportName, meterKey } from '../export/format';
import { readBillingMode } from '../profiles/billingMode';
import { read24hVoltage } from '../profiles/voltage24h';
import { clearPending, clearProgress, getPending, removePending } from '../store/db';
import { drawLoadChart } from './chart';
import { READ_TIMEOUT_MS, renderReadings, shared, withTimeout } from './live';

const PAGE_SIZE = 10;

/** Pure. `from` is a 1-based entry; page is clamped to [0, lastPage]; total 0 -> count 0 (caller must not read). */
export function pageRange(total: number, pageSize: number, page: number): { from: number; count: number } {
  if (total <= 0) return { from: 1, count: 0 };
  const last = Math.ceil(total / pageSize) - 1;
  const p = Math.min(Math.max(page, 0), last);
  const from = p * pageSize + 1;
  return { from, count: Math.min(pageSize, total - from + 1) };
}

const TABS = [
  { id: 'billing', label: 'บิล (Billing)', obis: '1.0.98.1.0.255', tpl: billingTemplate },
  { id: 'load', label: 'โหลด (Load profile)', obis: '1.0.99.1.0.255', tpl: loadTemplate },
  { id: 'event', label: 'เหตุการณ์ PQ', obis: '0.0.99.98.0.255', tpl: eventTemplate },
] as const;

/** Pure. Wide CSV: meta lines, then `timestamp_bangkok,<voltage keys>`; unreadable cells are 'missing', never 0. */
export function voltageCsv(rows: Reading[][], meta: Record<string, unknown>): string {
  const keys: string[] = [];
  for (const r of rows) for (const x of r) if (x.key.startsWith('voltage') && !keys.includes(x.key)) keys.push(x.key);
  const num = (x?: Reading) => (x && !x.missing && x.value !== null && Number.isFinite(x.value) ? String(x.value) : 'missing');
  const lines = Object.entries(meta).map(([k, v]) => `# ${k}: ${JSON.stringify(v)}`);
  lines.push(['timestamp_bangkok', ...keys].join(','));
  for (const r of rows) {
    const c = r.find((x) => x.key === 'clock');
    const ts = c && !c.missing && c.value !== null && Number.isFinite(c.value) && c.value > 0 ? bangkokIso(c.value) : 'missing';
    lines.push([ts, ...keys.map((k) => num(r.find((x) => x.key === k)))].join(','));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';
}

const LAYOUT_WARN = " — คำเตือน: คอลัมน์ในมิเตอร์ไม่ตรงกับแบบที่ตั้งไว้ ใช้คอลัมน์ตามมิเตอร์";
const NO_KEY = 'มิเตอร์นี้ไม่มีเลขให้แยกจากตัวอื่น ใช้ปุ่ม "เก็บครบทุกชุด" ที่หน้า ย้อนหลัง แทน';
const MODE_TIMEOUT_MS = READ_TIMEOUT_MS * 10; // a whole mode read is hundreds of sequential GETs, not one batch

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};

/** Glue (DLMS/BLE/Chart.js): field-verified. Uses the link opened by the Live screen (`shared`). Read-only: GET only. */
export function mountProfiles(root: HTMLElement): void {
  const tabs = h('div'); tabs.className = 'profile-tabs';
  const nav = h('div');
  const status = h('p'); status.className = 'status';
  const out = h('div');
  const canvas = h('canvas'); canvas.hidden = true;
  const csv = h('button', 'ส่งออก CSV'), json = h('button', 'ส่งออก JSON');
  const first = h('button', '«'), prev = h('button', '‹'), next = h('button', '›'), last = h('button', '»');
  const pos = h('span');
  nav.append(first, prev, pos, next, last);
  const exp = h('div');
  exp.append(csv, json);
  const modes = h('div');
  const modeOut = h('div');
  const modeCanvas = h('canvas'); modeCanvas.hidden = true;
  const modeExp = h('button', 'ส่งออกไฟล์'); modeExp.hidden = true;
  const got = h('button', 'ได้ไฟล์แล้ว ล้างคิว'); got.hidden = true;
  root.append(h('h2', 'อ่านแบบเร็ว'), modes, modeOut, modeCanvas, modeExp, got, h('h2', 'ข้อมูลในมิเตอร์'), tabs, status, nav, out, canvas, exp);

  let tab: (typeof TABS)[number] | undefined;
  let cols: ColumnSpec[] = [];
  let total = 0, page = 0;
  let rows: Reading[][] = [];

  const load = async (t = tab, tot = total, cs = cols, pg = page) => {
    const c = shared.client;
    if (!c || !t) return;
    const { from, count } = pageRange(tot, PAGE_SIZE, pg);
    const p = Math.floor((from - 1) / PAGE_SIZE);
    const raw = count > 0 ? await withTimeout(readRowsByEntry(c, t.obis, from, count), 'read rows', READ_TIMEOUT_MS) : [];
    rows = raw.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cs));
    out.replaceChildren(...rows.map((r, i) => {
      const d = h('div');
      const b = h('div');
      renderReadings(b, r);
      d.append(h('h4', `รายการที่ ${from + i}`), b);
      return d;
    }));
    // commit state only after the reads and decode succeeded
    tab = t; total = tot; cols = cs; page = p;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    pos.textContent = ` ${tab.label}: หน้า ${page + 1}/${pages} (${total} รายการ) `;
    first.disabled = prev.disabled = page <= 0;
    next.disabled = last.disabled = page >= pages - 1;
    canvas.hidden = tab.id !== 'load' || rows.length === 0;
    if (!canvas.hidden) drawLoadChart(canvas, rows);
    status.textContent = total === 0 ? 'ไม่มีข้อมูลในมิเตอร์' : `อ่านแล้ว ${rows.length} แถว`;
  };

  // One GET at a time on the shared link (Live polling pauses while shared.busy).
  const guarded = async (fn: () => Promise<void>) => {
    if (!shared.client || shared.busy) { if (!shared.client) status.textContent = 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน'; return; }
    shared.busy = true;
    try { await fn(); } catch (e) {
      // DlmsClient has one orphan-able waiter and no cancel: a late reply would be matched to the next GET (silent off-by-one). Drop the link.
      const msg = `อ่านไม่สำเร็จ (${(e as Error).message}) ตัดการเชื่อมต่อแล้ว กด "เชื่อมต่อ" ที่หน้า สด ใหม่`;
      try { await shared.end?.(msg); } finally { status.textContent = msg; }
    } finally { shared.busy = false; }
  };

  // Fast read modes: same guarded() busy/timeout/teardown path as the tabs.
  let exportFn: (() => Promise<void>) | undefined;
  const metaOf = () => ({ name: shared.meter?.name ?? '', mac: shared.meter?.mac ?? '', descriptor: shared.meter?.descriptor ?? '' });
  const keyOf = () => shared.meter && meterKey(shared.meter.mac, shared.meter.name);
  const billingMode = async () => {
    if (shared.meter && !keyOf()) { status.textContent = NO_KEY; return; }
    await guarded(readBilling);
  };
  const readBilling = async () => {
    const c = shared.client!, m = shared.meter!, key = keyOf()!;
    status.textContent = 'กำลังอ่าน…'; modeCanvas.hidden = true; modeExp.hidden = true; got.hidden = true;
    const r = await withTimeout(readBillingMode(c, key, m.type), 'billing mode', MODE_TIMEOUT_MS);
    const pend = await getPending(key);
    modeOut.replaceChildren(
      h('p', `บิล ${r.billing.length} · PQ ${r.pq.length} · โหลดใหม่ ${r.loadAdded.length} แถว${r.fullReread ? ' (อ่านใหม่ทั้งหมด)' : r.nothingNew ? ' (ไม่มีข้อมูลใหม่)' : ''}`),
      h('p', `รอส่งออก: ${pend ? `${pend.rows.length} แถว${pend.from ? ` (รายการที่ ${pend.from}–${pend.to})` : ''}` : 'ไม่มี'}`),
    );
    exportFn = async () => {
      const rows = (await getPending(key))?.rows ?? [];
      download(exportName(key, 'billing') + '.json', toJson({ meta: metaOf(), billing: r.billing, pq: r.pq, loadPending: rows }), 'application/json');
      // a click on a download link says nothing about the file being saved: the queue waits for the user's word
      got.hidden = rows.length === 0;
      got.onclick = () => {
        if (!confirm(`ล้าง ${rows.length} แถวที่อยู่ในไฟล์ออกจากคิว? ตรวจก่อนว่าไฟล์อยู่ในเครื่องแล้ว`)) return;
        void removePending(key, rows)
          .then(() => { got.hidden = true; status.textContent = `ล้างคิวแล้ว ${rows.length} แถว`; })
          .catch((e) => { status.textContent = `ล้างคิวไม่ได้ (${(e as Error).message})`; });
      };
    };
    modeExp.hidden = false;
    status.textContent = 'อ่านบิลเสร็จแล้ว';
    if (r.layoutWarning) status.textContent += LAYOUT_WARN;
  };
  const voltageMode = () => guarded(async () => {
    const c = shared.client!, m = shared.meter!;
    status.textContent = 'กำลังอ่าน…'; modeCanvas.hidden = true; modeExp.hidden = true; got.hidden = true; modeOut.replaceChildren();
    let v: Awaited<ReturnType<typeof read24hVoltage>>;
    try { v = await withTimeout(read24hVoltage(c, m.type), '24h voltage', MODE_TIMEOUT_MS); } catch (e) {
      if ((e as Error).message === 'no voltage column') { status.textContent = 'มิเตอร์นี้ไม่มีคอลัมน์แรงดัน'; return; } // clean refusal; link still in sync
      throw e;
    }
    modeOut.replaceChildren(h('p', `${v.rows.length} แถว ทุก ${v.periodSec} วินาที`));
    modeCanvas.hidden = v.rows.length === 0;
    if (!modeCanvas.hidden) drawLoadChart(modeCanvas, v.rows);
    exportFn = async () => download(exportName(keyOf() ?? 'offlist', 'voltage24h') + '.csv', voltageCsv(v.rows, { ...metaOf(), periodSec: v.periodSec }), 'text/csv;charset=utf-8');
    modeExp.hidden = v.rows.length === 0;
    status.textContent = 'อ่านแรงดันเสร็จแล้ว';
  });
  const reset = h('button', 'อ่านใหม่ทั้งหมด');
  reset.onclick = () => {
    if (!shared.meter) { status.textContent = 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน'; return; }
    const key = keyOf();
    if (!key) { status.textContent = NO_KEY; return; }
    if (shared.busy) { status.textContent = 'กำลังอ่านอยู่ รอให้เสร็จก่อน'; return; } // in-flight read may setProgress/appendPending after our clear
    void Promise.all([clearProgress(key), clearPending(key)])
      .then(() => { status.textContent = 'ล้างจุดที่จำไว้แล้ว จดบิลครั้งต่อไปจะอ่านใหม่ทั้งหมด'; })
      .catch((e) => { status.textContent = `ล้างไม่สำเร็จ (${(e as Error).message})`; });
  };
  modes.append(
    Object.assign(h('button', 'จดบิล (เร็ว)'), { onclick: () => void billingMode() }),
    Object.assign(h('button', 'แรงดัน 24 ชม.'), { onclick: () => void voltageMode() }),
    reset,
  );
  modeExp.onclick = () => { if (exportFn) void exportFn().catch((e) => { status.textContent = `ส่งออกไม่สำเร็จ (${(e as Error).message})`; }); };

  const open = (t: (typeof TABS)[number]) => guarded(async () => {
    const c = shared.client!, m = shared.meter!;
    status.textContent = 'กำลังอ่าน…';
    const tot = await withTimeout(getEntriesInUse(c, t.obis), 'entries', READ_TIMEOUT_MS);
    const v = verifyCapture(t.tpl(m.type), await withTimeout(getCaptureObjects(c, t.obis), 'capture objects', READ_TIMEOUT_MS));
    await load(t, tot, v.columns, 0);
    if (!v.ok) status.textContent += LAYOUT_WARN;
  });
  const go = (p: number) => guarded(async () => { if (tab) { page = p; await load(); } });

  tabs.append(...TABS.map((t) => Object.assign(h('button', t.label), { onclick: () => void open(t) })));
  first.onclick = () => void go(0);
  prev.onclick = () => void go(page - 1);
  next.onclick = () => void go(page + 1);
  last.onclick = () => void go(Math.ceil(total / PAGE_SIZE) - 1);

  const meta = () => ({ meter: shared.meter?.name ?? '', mac: shared.meter?.mac ?? '', profile: tab?.label ?? '', obis: tab?.obis ?? '', page: page + 1, exportedAt: new Date().toISOString() });
  const fname = (ext: string) => `${tab?.id ?? 'profile'}-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
  csv.onclick = () => { if (tab && rows.length) download(fname('csv'), toCsv(rows, meta()), 'text/csv;charset=utf-8'); };
  json.onclick = () => { if (tab && rows.length) download(fname('json'), toJson({ meta: meta(), rows }), 'application/json'); };
}
