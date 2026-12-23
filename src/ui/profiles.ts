import { getEntriesInUse, readRowsByEntry } from '../dlms/profile';
import { ALARM_CAUTION, isAlarm } from '../profiles/events';
import { profileCsv } from '../export/profileFiles';
import { decodeRow } from '../profiles/decode';
import { asProfile, scaledColumns, type ProfileData } from '../profiles/history';
import { billingTemplate, eventTemplate, loadTemplate, type ColumnSpec, type Reading } from '../profiles/templates';
import { download, toCsv, toJson } from '../export/export';
import { bangkokIso, exportName, meterKey } from '../export/format';
import { readBillingMode } from '../profiles/billingMode';
import { read24hVoltage } from '../profiles/voltage24h';
import { clearProgress, getPending, removePending, saveRead } from '../store/db';
import { drawLoadChart } from './chart';
import { linkFree, noScaleText, READ_TIMEOUT_MS, renderReadings, shared, withTimeout } from './live';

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

const LAYOUT_WARN = "คำเตือน: คอลัมน์ในมิเตอร์ไม่ตรงกับแบบที่ตั้งไว้ ใช้คอลัมน์ตามมิเตอร์";
const UNCHECKED = 'ยืนยันไม่ได้ว่าทุกแถวต่อเนื่องกัน อาจมีบางแถวขาดหาย';
const NO_KEY = 'มิเตอร์นี้ไม่มีเลขให้แยกจากตัวอื่น ใช้ปุ่ม "เก็บครบทุกชุด" ที่หน้า ย้อนหลัง แทน';
const MODE_TIMEOUT_MS = READ_TIMEOUT_MS * 10; // a whole mode read is hundreds of sequential GETs, not one batch

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};

/** Whose data it is, taken when it is read: by the time of the export another meter may be connected, or none. */
type Source = { name: string; mac: string; descriptor: string };
const source = (): Source => ({ name: shared.meter?.name ?? '', mac: shared.meter?.mac ?? '', descriptor: shared.meter?.descriptor ?? '' });

/** Glue (DLMS/BLE/Chart.js): field-verified. Uses the link opened by the Live screen (`shared`). Read-only: GET only. */
export function mountProfiles(root: HTMLElement): void {
  const tabs = h('div'); tabs.className = 'profile-tabs';
  const nav = h('div');
  const status = h('p'); status.className = 'status';
  const warn = h('p'); // about the rows on screen, so it stays while they do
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
  root.append(h('h2', 'อ่านแบบเร็ว'), modes, modeOut, modeCanvas, modeExp, got, h('h2', 'ข้อมูลในมิเตอร์'), tabs, status, nav, warn, out, canvas, exp);

  let tab: (typeof TABS)[number] | undefined;
  type Layout = { ok: boolean; columns: ColumnSpec[]; noScale: string[] };
  let layout: Layout = { ok: true, columns: [], noScale: [] };
  let total = 0, page = 0;
  let rows: Reading[][] = [];
  let readFrom: Source | undefined, readBy: unknown; // the meter and the connection `rows` came from

  const load = async (t = tab, tot = total, lay = layout, pg = page) => {
    const c = shared.client;
    if (!c || !t) return;
    const src = source();
    const { from, count } = pageRange(tot, PAGE_SIZE, pg);
    const p = Math.floor((from - 1) / PAGE_SIZE);
    const raw = count > 0 ? await withTimeout(readRowsByEntry(c, t.obis, from, count), 'read rows', READ_TIMEOUT_MS) : [];
    const got = raw.map((r) => decodeRow(r.t === 'structure' ? r.v : [], lay.columns));
    out.replaceChildren(...got.map((r, i) => {
      const d = h('div');
      const b = h('div');
      renderReadings(b, r);
      d.append(h('h4', `รายการที่ ${from + i}`), b);
      return d;
    }));
    // commit state only after the reads and decode succeeded
    rows = got; readFrom = src; readBy = c; csv.disabled = json.disabled = got.length === 0; tab = t; total = tot; layout = lay; page = p;
    warn.textContent = [...(lay.ok ? [] : [LAYOUT_WARN]), ...(lay.noScale.length ? [noScaleText(lay.noScale)] : []), ...(got.length && lay.columns.some((c) => isAlarm(c.obis)) ? [ALARM_CAUTION] : [])].join(' — ');
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    pos.textContent = ` ${src.name} · ${tab.label}: หน้า ${page + 1}/${pages} (${total} รายการ) `;
    first.disabled = prev.disabled = page <= 0;
    next.disabled = last.disabled = page >= pages - 1;
    canvas.hidden = tab.id !== 'load' || rows.length === 0;
    if (!canvas.hidden) drawLoadChart(canvas, rows);
    status.textContent = total === 0 ? 'ไม่มีข้อมูลในมิเตอร์' : `อ่านแล้ว ${rows.length} แถว`;
  };

  // One GET at a time on the shared link (Live polling pauses while shared.busy).
  // While the link is in use, one press of each kind waits: the last tab or page asked for, and one of each quick read.
  type Kind = 'tab' | 'billing' | 'voltage';
  const queued = new Map<Kind, () => Promise<void>>();
  let running: Kind | undefined;
  const guarded = async (kind: Kind, fn: () => Promise<void>) => {
    const ready = () => { if (!shared.client) status.textContent = 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน'; return !!shared.client; };
    if (!ready()) return;
    if (shared.busy) {
      if (kind === running && kind !== 'tab') return; // it is being read now
      const waits = queued.has(kind);
      queued.set(kind, fn);
      if (waits) return;
      const free = await linkFree((t) => { status.textContent = t; });
      fn = queued.get(kind)!;
      queued.delete(kind);
      if (!free) { status.textContent = 'กำลังอ่านอยู่ รอสักครู่แล้วกดใหม่'; return; }
      if (!ready()) return;
    }
    shared.busy = true; running = kind;
    try { await fn(); } catch (e) {
      // DlmsClient has one orphan-able waiter and no cancel: a late reply would be matched to the next GET (silent off-by-one). Drop the link.
      const msg = `อ่านไม่สำเร็จ (${(e as Error).message}) ตัดการเชื่อมต่อแล้ว กด "เชื่อมต่อ" ที่หน้า สด ใหม่`;
      try { await shared.end?.(msg); } finally { status.textContent = msg; }
    } finally { shared.busy = false; running = undefined; }
  };

  // Fast read modes: same guarded() busy/timeout/teardown path as the tabs.
  let exportFn: (() => Promise<void>) | undefined;
  /** Quick reads go to the list of saved reads at once, so closing the page or reading something else loses nothing. */
  const keeper = (src: Source) => {
    const line = h('div'), ok = h('p');
    line.append(ok);
    const names: string[] = [];
    const keep = async (what: string, profile: ProfileData) => {
      const at = bangkokIso(Date.now()).slice(0, 16).replace(/\D/g, '');
      try {
        await saveRead({ at: Date.now(), mac: src.mac, name: src.name, profile });
        names.push(`${what} ${profile.rows.length} แถว`);
        ok.textContent = `เก็บไว้ที่หน้า ย้อนหลัง แล้ว: ${names.join(', ')}`;
        shared.saved?.();
      } catch (e) { // its own file at once: the export button comes only after the whole read
        line.append(h('p', `บันทึก${what}ลงเครื่องไม่ได้ (${(e as Error).message}) ให้ดาวน์โหลดก่อนอ่านใหม่หรือปิดหน้านี้`),
          Object.assign(h('button', `ดาวน์โหลด${what} (CSV)`), { onclick: () => download(`${profile.kind}-${src.name}-${at}${profile.gapless ? '' : '-unchecked'}.csv`, profileCsv(profile), 'text/csv;charset=utf-8') }));
      }
    };
    return { line, keep };
  };
  const keyOf = () => shared.meter && meterKey(shared.meter.mac, shared.meter.name);
  const billingMode = async () => {
    if (shared.meter && !keyOf()) { status.textContent = NO_KEY; return; }
    await guarded('billing', readBilling);
  };
  const readBilling = async () => {
    const c = shared.client!, m = shared.meter!, key = keyOf(), src = source();
    if (!key) { status.textContent = NO_KEY; return; } // another meter was connected while this waited its turn
    status.textContent = 'กำลังอ่าน…'; modeCanvas.hidden = true; modeExp.hidden = true; got.hidden = true;
    const kept = keeper(src);
    const load = h('p');
    modeOut.replaceChildren(kept.line, load); // on screen from the start: if the load read fails, it says what is safe
    const r = await withTimeout(readBillingMode(c, key, m.type, (p) => kept.keep(p.kind === 'billing' ? 'บิล' : 'PQ', p),
      (n, total) => { load.textContent = `กราฟโหลด: เก็บแล้ว ${n}/${total} แถว ถ้าอ่านไม่จบ กด "จดบิล (เร็ว)" อีกครั้งเพื่ออ่านต่อ`; }), 'billing mode', MODE_TIMEOUT_MS);
    const left = h('p'), doubt = h('p', UNCHECKED);
    const showQueue = async () => {
      const pend = await getPending(key);
      doubt.hidden = !r.unchecked && !pend?.unchecked;
      left.textContent = `รอส่งออก: ${pend ? `${pend.rows.length} แถว${pend.from ? ` (รายการที่ ${pend.from}–${pend.to})` : ''}` : 'ไม่มี'}`;
    };
    await showQueue();
    modeOut.replaceChildren(
      h('p', `${src.name} · บิล ${r.billing.length} · PQ ${r.pq.length} · โหลดใหม่ ${r.loadAdded.length} แถว${r.fullReread ? ' (อ่านใหม่ทั้งหมด)' : r.nothingNew ? ' (ไม่มีข้อมูลใหม่)' : ''}`),
      kept.line, left, doubt,
      ...(r.layoutWarning ? [h('p', LAYOUT_WARN)] : []), ...(r.noScale.length ? [h('p', noScaleText(r.noScale))] : []),
    );
    exportFn = async () => {
      const pend = await getPending(key), rows = pend?.rows ?? [];
      download(exportName(key, 'billing') + '.json', toJson({ meta: { ...src, unchecked: r.unchecked || !!pend?.unchecked, noScale: r.noScale }, billing: r.billing, pq: r.pq, loadPending: rows }), 'application/json');
      // a click on a download link says nothing about the file being saved: the queue waits for the user's word
      got.hidden = rows.length === 0;
      got.onclick = () => {
        if (!confirm(`ล้าง ${rows.length} แถวที่อยู่ในไฟล์ออกจากคิว? ตรวจก่อนว่าไฟล์อยู่ในเครื่องแล้ว`)) return;
        void removePending(key, rows)
          .then(showQueue).then(() => { got.hidden = true; status.textContent = `ล้างคิวแล้ว ${rows.length} แถว`; })
          .catch((e) => { status.textContent = `ล้างคิวไม่ได้ (${(e as Error).message})`; });
      };
    };
    modeExp.hidden = false;
    status.textContent = 'อ่านบิลเสร็จแล้ว';
  };
  const voltageMode = () => guarded('voltage', async () => {
    const c = shared.client!, m = shared.meter!, key = keyOf() ?? 'offlist', src = source();
    status.textContent = 'กำลังอ่าน…'; modeCanvas.hidden = true; modeExp.hidden = true; got.hidden = true; modeOut.replaceChildren();
    let v: Awaited<ReturnType<typeof read24hVoltage>>;
    try { v = await withTimeout(read24hVoltage(c, m.type), '24h voltage', MODE_TIMEOUT_MS); } catch (e) {
      if ((e as Error).message === 'no voltage column') { status.textContent = 'มิเตอร์นี้ไม่มีคอลัมน์แรงดัน'; return; } // clean refusal; link still in sync
      throw e;
    }
    const kept = keeper(src);
    if (v.rows.length) await kept.keep('แรงดัน', asProfile('load', v.rows, { unchecked: v.unchecked, periodSec: v.periodSec, note: 'แรงดัน 24 ชม.' }));
    modeOut.replaceChildren(h('p', `${src.name} · ${v.rows.length} แถว ทุก ${v.periodSec} วินาที`), kept.line, ...(v.unchecked ? [h('p', UNCHECKED)] : []));
    modeCanvas.hidden = v.rows.length === 0;
    if (!modeCanvas.hidden) drawLoadChart(modeCanvas, v.rows);
    exportFn = async () => download(exportName(key, 'voltage24h') + '.csv', voltageCsv(v.rows, { ...src, periodSec: v.periodSec, unchecked: v.unchecked }), 'text/csv;charset=utf-8');
    modeExp.hidden = v.rows.length === 0;
    status.textContent = 'อ่านแรงดันเสร็จแล้ว';
  });
  const reset = h('button', 'อ่านใหม่ทั้งหมด');
  reset.onclick = () => {
    if (!shared.meter) { status.textContent = 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน'; return; }
    const key = keyOf();
    if (!key) { status.textContent = NO_KEY; return; }
    if (shared.busy) { status.textContent = 'กำลังอ่านอยู่ รอให้เสร็จก่อน'; return; } // in-flight read may setProgress after our clear
    void clearProgress(key)
      .then(() => { status.textContent = 'จดบิลครั้งต่อไปจะอ่านใหม่ทั้งหมด แถวที่ยังไม่ส่งออกยังอยู่'; })
      .catch((e) => { status.textContent = `ล้างไม่สำเร็จ (${(e as Error).message})`; });
  };
  modes.append(
    Object.assign(h('button', 'จดบิล (เร็ว)'), { onclick: () => void billingMode() }),
    Object.assign(h('button', 'แรงดัน 24 ชม.'), { onclick: () => void voltageMode() }),
    reset,
  );
  modeExp.onclick = () => { if (exportFn) void exportFn().catch((e) => { status.textContent = `ส่งออกไม่สำเร็จ (${(e as Error).message})`; }); };

  const clear = () => { rows = []; tab = undefined; pos.textContent = warn.textContent = ''; canvas.hidden = true; out.replaceChildren(); first.disabled = prev.disabled = next.disabled = last.disabled = csv.disabled = json.disabled = true; };
  clear();
  const open = (t: (typeof TABS)[number]) => {
    if (shared.client) clear(); // what is on screen is another profile, maybe of another meter
    return guarded('tab', () => readTab(t));
  };
  const readTab = async (t: (typeof TABS)[number]) => {
    const c = shared.client!, m = shared.meter!;
    status.textContent = 'กำลังอ่าน…';
    const tot = await withTimeout(getEntriesInUse(c, t.obis), 'entries', READ_TIMEOUT_MS);
    const v = await withTimeout(scaledColumns(c, t.obis, t.tpl(m.type)), 'capture objects', READ_TIMEOUT_MS);
    await load(t, tot, v, 0);
  };
  const go = (p: number) => guarded('tab', async () => {
    if (!tab) return;
    if (JSON.stringify(readFrom) !== JSON.stringify(source()) || (!readFrom?.mac && readBy !== shared.client)) { await readTab(tab); return; } // another meter: its own first page
    await load(tab, total, layout, p);
  });

  tabs.append(...TABS.map((t) => Object.assign(h('button', t.label), { onclick: () => void open(t) })));
  first.onclick = () => void go(0);
  prev.onclick = () => void go(page - 1);
  next.onclick = () => void go(page + 1);
  last.onclick = () => void go(Math.ceil(total / PAGE_SIZE) - 1);

  const meta = () => ({ meter: readFrom?.name ?? '', mac: readFrom?.mac ?? '', profile: tab?.label ?? '', obis: tab?.obis ?? '', page: page + 1, layoutWarning: !layout.ok, noScale: layout.noScale, exportedAt: new Date().toISOString() });
  const fname = (ext: string) => `${tab?.id ?? 'profile'}-${readFrom?.name || 'offlist'}-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`;
  csv.onclick = () => { if (tab && rows.length) download(fname('csv'), toCsv(rows, meta()), 'text/csv;charset=utf-8'); };
  json.onclick = () => { if (tab && rows.length) download(fname('json'), toJson({ meta: meta(), rows }), 'application/json'); };
}
