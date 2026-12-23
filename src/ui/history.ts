import { loadRowsPerDay, PROFILES, readProfile, type ProfileData, TAIL } from '../profiles/history';
import { getObjectList, judgeLeak, LEAK_STATES, readSnapshot, type LeakState } from '../profiles/inspect';
import { ALARM_CAUTION, isAlarm, isEventCodeObis, meaning, OVER_V, UNDER_V } from '../profiles/events';
import { profileCsv, sapText } from '../export/profileFiles';
import { bangkokIso } from '../export/format';
import { download } from '../export/export';
import { deleteRead, listPending, listReads, saveRead, wipe, type SavedRead } from '../store/db';
import { drawProfileChart } from './chart';
import { CONNECTED, linkFree, noScaleText, shared } from './live';

declare const __BUILD__: string; // the version the app shows, from vite.config.ts

const STALL_MS = 150_000; // no new rows for this long = the meter stopped answering, also after the client's own reconnects
const EVENTS_PER_DAY = 60; // generous; the newest N entries are read, so a quiet meter just returns fewer
const MAX_EVENTS = 2000;
const MAX_TABLE = 500; // rows drawn on screen; the CSV always has every row
const LEAK_SAMPLES = 3;
const UNFINISHED = 'ยังอ่านไม่จบ'; // replaced when the read ends; stays if the page is closed mid-read

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};
const btn = (text: string, onclick: () => void) => Object.assign(h('button', text), { onclick });
const time = (ms: number | null | undefined) => (ms == null ? '—' : bangkokIso(ms).slice(0, 16).replace('T', ' '));
const KIND: Record<ProfileData['kind'], string> = { event: 'log เหตุการณ์', load: 'Load profile', billing: 'Billing', live: 'ค่าสด', log: 'log' };
const kindName = (p: ProfileData) => `${KIND[p.kind]}${p.kind === 'log' ? ` ${p.obis}` : ''}${p.note ? ` (${p.note})` : ''}`;

const unchecked = (p: ProfileData) => !p.gapless && p.kind !== 'live' && p.rows.length > 0;

/** Glue (Web Bluetooth link from the Live screen + IndexedDB): event log, voltage history, SAP file. GETs only.
 *  Every read is saved in this browser as soon as it ends (also a partial one), so nothing read in the field is lost. */
export function mountHistory(root: HTMLElement): void {
  const days = h('select');
  for (const d of [1, 3, 7, 15, 30]) days.append(Object.assign(h('option', `${d} วัน`), { value: String(d) }));
  days.append(Object.assign(h('option', 'ทั้งหมด'), { value: '0' }));
  days.value = '7';
  const evBtn = btn('log แรงดันตก', () => void run('event'));
  const loadBtn = btn('กราฟแรงดัน + ไฟล์ SAP', () => void run('load'));
  const allBtn = btn('เก็บครบทุกชุด', () => void run('all'));
  allBtn.className = 'primary';
  const stateSel = h('select');
  for (const [k, t] of Object.entries(LEAK_STATES)) stateSel.append(Object.assign(h('option', t), { value: k }));
  const leakBtn = btn('วัดไฟรั่ว', () => void run('leak'));
  const buttons = [evBtn, loadBtn, allBtn, leakBtn];
  const leakRow = h('div'); leakRow.className = 'row';
  leakRow.append(h('span', 'สภาพตอนวัด'), stateSel, leakBtn);
  const status = h('p'); status.className = 'status';
  const view = h('div');
  const list = h('div');
  const backup = async () => {
    const file = { app: __BUILD__, exportedAt: bangkokIso(Date.now()), reads: await listReads(), pending: await listPending() };
    download(`emeter-backup_${file.exportedAt.slice(0, 16).replace('T', '_').replace(':', '')}.json`, JSON.stringify(file), 'application/json');
  };
  const clear = async (all: boolean) => {
    const busy = () => {
      if (!shared.client && !shared.busy && !shared.linking) return false;
      alert('หยุดเชื่อมต่อมิเตอร์และรอให้อ่านเสร็จก่อน แล้วจึงล้างข้อมูล');
      return true;
    };
    if (busy()) return;
    const reads = (await listReads()).length, unsent = (await listPending()).reduce((n, q) => n + q.rows.length, 0);
    const count = `ข้อมูลที่อ่านไว้ ${reads} ชุด และแถวที่ยังไม่ส่งออก ${unsent} แถว`;
    if (!confirm(all
      ? `ล้างทุกอย่างในเครื่องนี้: รายชื่อมิเตอร์ รหัสผ่าน พิกัด ${count} ใช่ไหม? กู้คืนไม่ได้`
      : `ล้างรหัสผ่านทุกมิเตอร์ในเครื่องนี้ใช่ไหม? ${count} ยังอยู่`)) return;
    if (busy()) return;
    await wipe(all);
    if (all) localStorage.removeItem(CONNECTED);
    root.dispatchEvent(new Event('wiped', { bubbles: true })); // the screens still hold the old data: the app reloads
  };
  const failed = (e: Error) => alert(`ทำไม่สำเร็จ (${e.message})`);
  const wipeRow = h('div'); wipeRow.className = 'row';
  wipeRow.append(btn('ล้างเฉพาะรหัสผ่าน', () => void clear(false).catch(failed)), btn('ล้างทุกอย่าง', () => void clear(true).catch(failed)));
  const pick = h('div'); pick.className = 'row';
  pick.append(h('span', 'ย้อนหลัง'), days, evBtn, loadBtn, allBtn);
  root.append(h('h2', 'ย้อนหลัง'), h('p', 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน แล้วเลือกจำนวนวัน ปุ่ม "เก็บครบทุกชุด" อ่านย้อนหลังทั้งหมดที่มิเตอร์เก็บไว้ อาจใช้เวลานาน'), pick,
    h('h3', 'ตรวจไฟรั่ว'), h('p', 'วัดให้ครบทั้ง 3 สภาพ โดยให้เจ้าของบ้านเป็นผู้ปลดโหลดและเมนเบรกเกอร์'), leakRow, status, view,
    h('h3', 'ข้อมูลที่บันทึกไว้ในเครื่องนี้'), btn('สำรองทั้งหมด (ไฟล์เดียว)', () => void backup().catch(failed)), list,
    h('h3', 'ล้างข้อมูลในเครื่องนี้'), wipeRow);

  let reading = false; // a read may be going on with a saved one: deleting that would only bring it back
  const show = (r: SavedRead) => {
    const p = r.profile;
    const base = `${p.kind}${p.kind === 'log' ? `_${p.obis}` : ''}-${r.name}-${bangkokIso(r.at).slice(0, 16).replace(/[-:T]/g, '')}`, state = p.error ? '-incomplete' : unchecked(p) ? '-unchecked' : '';
    const actions = h('div'); actions.className = 'row';
    actions.append(btn('ดาวน์โหลด CSV', () => download(`${base}${state}.csv`, profileCsv(p), 'text/csv;charset=utf-8')));
    if (p.kind === 'load' && !p.note) actions.append(btn('ดาวน์โหลดไฟล์ SAP', () => {
      const pea = /^\d{10}$/.test(r.name) ? r.name : prompt('เลข PEA ของมิเตอร์ (10 หลัก)', r.name)?.trim();
      if (!pea) return;
      const text = sapText(pea, p);
      if (!text) { alert('ทำไฟล์ SAP ไม่ได้: ข้อมูลนี้ไม่มีคอลัมน์ demand (1.0.1.27) หรือมิเตอร์ไม่ได้บอกตัวคูณ/หน่วยของคอลัมน์นี้'); return; }
      download(`LP_${pea}_${bangkokIso(r.at).slice(0, 10).replace(/-/g, '')}${state}.txt`, text, 'text/plain');
    }));
    const parts: HTMLElement[] = [h('h3', `${r.name} · ${kindName(p)} · อ่านเมื่อ ${time(r.at)} · ${p.rows.length} แถว`)];
    if (p.error) parts.push(h('p', `อ่านไม่ครบ (${p.error}) แต่เก็บ ${p.rows.length} แถวที่อ่านได้ไว้แล้ว${p.kind === 'live' ? '' : p.gapless && p.rows.length >= TAIL ? ' เชื่อมต่อมิเตอร์นี้แล้วกดอ่านอีกครั้งเพื่ออ่านต่อ' : ' เชื่อมต่อมิเตอร์นี้แล้วกดอ่านอีกครั้ง จะอ่านใหม่ตั้งแต่ต้น'}`));
    if (p.result) parts.push(h('p', p.result));
    if (p.noScale) parts.push(h('p', noScaleText(p.noScale)));
    if (unchecked(p)) parts.push(h('p', 'ยืนยันไม่ได้ว่าทุกแถวต่อเนื่องกัน อาจมีบางแถวขาดหาย'));
    parts.push(actions);
    view.replaceChildren(...parts, ...(p.kind === 'load' ? loadView(p) : eventView(p)));
  };

  const refreshList = async () => {
    const all = await listReads();
    list.replaceChildren(...(all.length ? all.map((r) => {
      const d = h('div'); d.className = 'row';
      d.append(h('span', `${time(r.at)} · ${r.name} · ${kindName(r.profile)} ${r.profile.rows.length} แถว${r.profile.error ? ' (ไม่ครบ)' : unchecked(r.profile) ? ' (ยืนยันไม่ได้)' : ''}`),
        btn('ดู', () => show(r)),
        btn('ลบ', () => { if (reading) alert('กำลังอ่านมิเตอร์อยู่ ลบได้เมื่ออ่านเสร็จ'); else if (r.id != null && confirm('ลบข้อมูลนี้ออกจากเครื่อง?')) void deleteRead(r.id).then(refreshList); }));
      return d;
    }) : [h('p', 'ยังไม่มี')]));
  };

  shared.saved = () => void refreshList().catch(() => {});

  const run = async (what: 'event' | 'load' | 'all' | 'leak') => {
    const n = Number(days.value), state = stateSel.value as LeakState, t0 = Date.now();
    for (const b of buttons) b.disabled = true;
    // the Live poll holds the link most of the time: wait for its turn to end instead of asking the user to retry
    if (shared.busy) await linkFree((t) => { status.textContent = t; });
    const c = shared.client, m = shared.meter;
    if (!c || !m || shared.busy) {
      status.textContent = shared.busy ? 'กำลังอ่านอยู่ รอสักครู่แล้วกดใหม่' : 'เชื่อมต่อมิเตอร์ที่หน้า สด ก่อน';
      for (const b of buttons) b.disabled = false;
      return;
    }
    shared.busy = reading = true;
    let last = Date.now(), stall: ReturnType<typeof setInterval> | undefined, stopped = false, failed = 0;
    let rec: SavedRead | undefined, saving: Promise<void> = Promise.resolve(), cutOff: SavedRead[] = [];
    const kept = new Set<SavedRead>();
    const continued = (p: ProfileData) => cutOff.find((r) => r.profile.rows[0] === p.rows[0]); // the saved read `p` goes on from
    // Saved after every chunk under one id, so a closed page or a dead phone loses at most the last chunk.
    const save = (p: ProfileData, error?: string): Promise<void> => {
      if (!p.rows.length) return Promise.resolve();
      if (!rec) rec = { id: continued(p)?.id, at: Date.now(), mac: m.mac, name: m.name, profile: p };
      const r = rec, profile = structuredClone({ ...p, error });
      saving = saving.catch(() => {}).then(async () => { r.profile = profile; if (r.id == null) delete r.id; r.id = await saveRead(r); kept.add(r); });
      return saving;
    };
    const finish = async (p: ProfileData) => {
      if (stopped) return;
      await save(p, p.error);
      if (rec) show(rec);
      rec = undefined;
      await refreshList();
    };
    // Collecting everything: one set that is refused, laid out oddly or never answered doesn't stop the others (the
    // client reconnects for the next one). Two sets in a row lost to the link = the meter is out of reach.
    const carryOn = (error: string) => {
      const refusal = /data-access-result|^profile: /.test(error);
      if (what !== 'all' || stopped || shared.client !== c || (!refusal && ++failed > 1)) throw new Error(error);
    };
    const profile = async (kind: 'event' | 'load' | 'billing' | 'log', max: number | null, obis = '') => {
      if (stopped) throw new Error('stopped'); // the watchdog gave up on this run: don't start another set
      const name = kind === 'log' ? `log ${obis}` : KIND[kind], start = Date.now();
      last = start;
      status.textContent = `กำลังเตรียมอ่าน ${name}…`;
      const known = m.mac || /\d{8}/.test(m.name); // an off-list meter without its number in the name could be any meter
      cutOff = !known ? [] : (await listReads().catch(() => []))
        .filter((r) => r.profile.kind === kind && r.profile.error && r.profile.rows.length && r.mac === m.mac && r.name === m.name)
        .sort((a, b) => b.profile.rows.length - a.profile.rows.length);
      const p = await readProfile(c, kind, m.type, max, obis, (got, total, part) => {
        if (stopped) return;
        last = Date.now();
        const had = continued(part)?.profile.rows.length ?? 0;
        const left = got > had ? Math.round(((last - start) / (got - had)) * (total - got) / 60000) : 0;
        status.textContent = `${name}: ${had ? `ต่อจากแถวที่ ${had} ` : ''}อ่านแล้ว ${got}/${total} แถว${left ? ` เหลือประมาณ ${left} นาที` : ''}`;
        save(part, UNFINISHED).catch((e) => { status.textContent = `บันทึกลงเครื่องไม่ได้ (${(e as Error).message})`; });
      }, cutOff.map((r) => r.profile));
      if (stopped) return p;
      await finish(p);
      if (p.error) carryOn(p.error); else failed = 0;
      return p;
    };
    // A long read dies when the phone sleeps; the browser drops the lock whenever the page is hidden, so ask again.
    let lock: WakeLockSentinel | undefined;
    const keepAwake = async () => { if (!document.hidden) lock = await navigator.wakeLock?.request('screen').catch(() => undefined); };
    document.addEventListener('visibilitychange', keepAwake);
    await keepAwake();
    try {
      status.textContent = 'กำลังเตรียมอ่าน…';
      const watchdog = new Promise<never>((_, rej) => {
        stall = setInterval(() => { if (Date.now() - Math.max(last, c.lastRx ?? 0) > STALL_MS) rej(new Error(`มิเตอร์ไม่ตอบเกิน ${STALL_MS / 1000} วินาที`)); }, 2000);
      });
      const work = (async (): Promise<string> => {
        const live = async (samples: number, note?: string, judge?: (p: ProfileData) => string) => {
          const p = await readSnapshot(c, m.type, samples, note, (k) => { if (!stopped) { last = Date.now(); status.textContent = `วัดค่าสด ${k}/${samples}`; } });
          if (judge) p.result = judge(p);
          await finish(p);
          return p;
        };
        if (what === 'leak') {
          const p = await live(LEAK_SAMPLES, `ตรวจไฟรั่ว: ${LEAK_STATES[state]}`, (q) => {
            const r = judgeLeak(state, q, m.type);
            return `${{ ok: '✅ ไม่พบสัญญาณ', suspect: '⚠️ น่าสงสัย', unknown: '❔ สรุปไม่ได้' }[r.level]} (${LEAK_STATES[state]}): ${r.text}`;
          });
          return p.result!;
        }
        const refused: string[] = [];
        const add = async (...a: Parameters<typeof profile>) => { const p = await profile(...a); if (p.error) refused.push(kindName(p) + (p.rows.length ? ' (ได้บางส่วน)' : '')); };
        if (what === 'all') {
          await live(1).catch((e) => { carryOn((e as Error).message); refused.push(KIND.live); });
          await add('billing', null);
        }
        if (what !== 'load') await add('event', what === 'all' || !n ? null : Math.min(MAX_EVENTS, n * EVENTS_PER_DAY));
        if (what !== 'event') await add('load', what === 'all' || !n ? null : n * (await loadRowsPerDay(c)));
        if (what === 'all' && !stopped) { // last: some meters stop answering on the object list, and by now the rest is saved
          last = Date.now();
          status.textContent = 'กำลังค้นหา log อื่นในมิเตอร์…';
          const known = new Set<string>(Object.values(PROFILES).map((p) => p.obis));
          const objects = await getObjectList(c).catch((e) => { carryOn((e as Error).message); refused.push('รายการ log อื่น'); return []; });
          for (const o of objects) if (o.classId === 7 && !known.has(o.obis)) await add('log', null, o.obis);
        }
        const secs = Math.round((Date.now() - t0) / 1000);
        return (kept.size ? `เสร็จ บันทึกแล้ว ${kept.size} ชุด ใน ${secs} วินาที` : 'ไม่มีข้อมูลในช่วงนี้') + (refused.length ? ` · อ่านไม่ได้: ${refused.join(', ')}` : '');
      })();
      status.textContent = await Promise.race([work, watchdog]);
    } catch (e) {
      // The link may now be out of step (a late reply would match the next GET), so drop it. Rows read so far are already saved.
      stopped = true;
      await saving.catch(() => {});
      await refreshList().catch(() => {});
      const msg = `อ่านไม่สำเร็จ (${(e as Error).message}) ตัดการเชื่อมต่อแล้ว กด "เชื่อมต่อ" ที่หน้า สด ใหม่${kept.size ? ` — บันทึกส่วนที่อ่านได้ไว้แล้ว ${kept.size} ชุด` : ''}`;
      try { if (shared.client === c) await shared.end?.(msg); } // after Stop, a newer session is not ours to end
      finally { status.textContent = msg; }
    } finally {
      clearInterval(stall);
      document.removeEventListener('visibilitychange', keepAwake);
      void lock?.release().catch(() => {});
      shared.busy = reading = false;
      for (const b of buttons) b.disabled = false;
    }
  };

  refreshList().catch((e) => { list.textContent = `เปิดข้อมูลที่บันทึกไว้ไม่ได้ (${(e as Error).message})`; });
}

/** Rows newest first; an event log also gets the PEA meaning of each code and its under/over-voltage counts. */
function eventView(p: ProfileData): HTMLElement[] {
  const ci = p.columns.findIndex((c) => isEventCodeObis(c.obis));
  const code = (r: (number | null)[]) => (ci < 0 ? null : r[ci + 1]);
  const under = p.rows.filter((r) => UNDER_V.has(code(r) ?? -1)).length;
  const over = p.rows.filter((r) => OVER_V.has(code(r) ?? -1)).length;
  const others = p.columns.flatMap((c, i) => (i === ci ? [] : [{ c, i }]));
  const table = h('table');
  const head = table.insertRow();
  for (const t of ['เวลา', ...(ci < 0 ? [] : ['เหตุการณ์']), ...others.map(({ c }) => `${c.key}${c.unit ? ` (${c.unit})` : ''}`)]) head.append(h('th', t));
  for (const r of p.rows.slice(-MAX_TABLE).reverse()) {
    const tr = table.insertRow();
    const k = code(r);
    if (UNDER_V.has(k ?? -1) || OVER_V.has(k ?? -1)) tr.className = 'warn';
    for (const t of [time(r[0]), ...(ci < 0 ? [] : [k == null ? '—' : `${k} ${meaning(p.columns[ci], k)}`]), ...others.map(({ c, i }) => (r[i + 1] == null ? '—' : `${r[i + 1]} ${meaning(c, r[i + 1])}`.trim()))]) tr.insertCell().textContent = t;
  }
  const wrap = h('div'); wrap.className = 'scroll'; wrap.append(table);
  const more = p.rows.length > MAX_TABLE ? [h('p', `แสดง ${MAX_TABLE} แถวล่าสุดจาก ${p.rows.length} แถว ดูทั้งหมดได้ใน CSV`)] : [];
  if (ci < 0) return [...more, ...(p.columns.some((c) => isAlarm(c.obis)) ? [h('p', ALARM_CAUTION)] : []), wrap];
  return [h('p', `แรงดันตก ${under} ครั้ง · แรงดันเกิน ${over} ครั้ง (จาก ${p.rows.length} เหตุการณ์)`), ...more, wrap];
}

/** Per unit in the load profile (voltage, power, current): the lowest and highest value of each column, with when, and a chart. */
function loadView(p: ProfileData): HTMLElement[] {
  const parts = [['V'], ['W', 'kW'], ['A']].flatMap((units) => {
    const cols = p.columns.flatMap((c, i) => (units.includes(c.unit) ? [{ c, i }] : []));
    if (!cols.length) return [];
    const lines = cols.map(({ c, i }) => {
      let lo: (number | null)[] | undefined, hi: (number | null)[] | undefined;
      for (const r of p.rows) {
        const v = r[i + 1];
        if (v == null) continue;
        if (!lo || v < (lo[i + 1] as number)) lo = r;
        if (!hi || v > (hi[i + 1] as number)) hi = r;
      }
      return lo && hi ? h('p', `${c.key}: ต่ำสุด ${lo[i + 1]} ${c.unit} (${time(lo[0])}) · สูงสุด ${hi[i + 1]} ${c.unit} (${time(hi[0])})`) : h('p', `${c.key}: ไม่มีค่า`);
    });
    const box = h('div'); box.className = 'chartbox';
    const canvas = h('canvas'); box.append(canvas);
    queueMicrotask(() => drawProfileChart(canvas, p, (c) => units.includes(c.unit), cols[0].c.unit));
    return [...lines, box];
  });
  return parts.length ? parts : [h('p', 'ข้อมูลนี้ไม่มีคอลัมน์แรงดัน กำลังไฟ หรือกระแส')];
}
