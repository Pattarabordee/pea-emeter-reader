import { bangkokIso } from '../export/format';
import { DlmsClient } from '../dlms/client';
import { advertisedNames, connectMeter, type BleTransport } from '../ble/transport';
import { readLive } from '../profiles/live';
import { meaning } from '../profiles/events';
import type { Reading } from '../profiles/templates';
import { parseMeterList, type MeterEntry } from '../store/meterList';
import { COMMON, getPassword, listMeters, saveMeters, setPassword } from '../store/db';
import { normMac } from '../store/places';
import { readPicked } from './readFile';
import { renderDashboard } from './dashboard';

const TIMEOUT_MS = 10_000;
export const READ_TIMEOUT_MS = 200_000; // whole readLive batch, with room for the client's own reconnects
const OPEN_TIMEOUT_MS = 100_000; // SNRM + AARQ, with the same room
const INTERVAL_MS = 2_000;
export const CONNECTED = 'emeter.connected'; // localStorage: a meter has connected here (outlives a password wipe)

const LABEL: Record<string, string> = {
  clock: 'เวลา', status: 'สถานะ', eventCode: 'รหัสเหตุการณ์', alarm1: 'แจ้งเตือน 1', alarm2: 'แจ้งเตือน 2',
  kwhImport: 'หน่วยรับไฟ', kwhExport: 'หน่วยจ่ายไฟ', kwhAbsolute: 'หน่วยรวม', kwhNet: 'หน่วยสุทธิ',
  maxDemandImport: 'ความต้องการสูงสุด (รับ)', maxDemandExport: 'ความต้องการสูงสุด (จ่าย)', demandImport: 'ความต้องการ (รับ)', demandExport: 'ความต้องการ (จ่าย)',
};
/** What the screens say of columns whose scale the meter would not give. */
export const noScaleText = (keys: string[]) => `อ่านตัวคูณจากมิเตอร์ไม่ได้: ${keys.map((k) => label(k)).join(', ')} เป็นค่าดิบ ยังไม่ใช่หน่วยจริง`;
export const label = (key: string) => LABEL[key] ?? key.replace(/^voltageL(\d)(Min|Avg)?$/, (_, l, k) => `แรงดัน L${l}${k === 'Min' ? ' ต่ำสุด' : k === 'Avg' ? ' เฉลี่ย' : ''}`);

/** Pure: value+unit, OBIS and raw per row. A missing reading shows "—", never 0. */
export function renderReadings(el: HTMLElement, readings: Reading[]): void {
  const table = document.createElement('table');
  table.innerHTML = '<thead><tr><th>ชื่อ</th><th>ค่า</th><th>OBIS</th><th>ค่าดิบ</th></tr></thead>';
  const body = document.createElement('tbody');
  for (const r of readings) {
    const tr = document.createElement('tr');
    if (r.missing) tr.className = 'missing';
    const val = r.missing || r.value === null ? '—' : r.key === 'clock' ? bangkokIso(r.value).slice(0, 19).replace('T', ' ') : `${r.value}${r.unit ? ' ' + r.unit : ''} ${meaning(r, r.value)}`.trim();
    const raw = r.missing || r.raw === null ? '—' : String(r.raw);
    for (const t of [label(r.key), val, r.obis, raw]) tr.appendChild(document.createElement('td')).textContent = t;
    body.appendChild(tr);
  }
  table.appendChild(body);
  el.replaceChildren(table);
}

// The DLMS codec is timer-free; the response timeout lives here.
export async function withTimeout<T>(p: Promise<T>, what: string, ms = TIMEOUT_MS): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: no response in ${ms / 1000}s`)), ms); })]);
  } finally { clearTimeout(t); }
}

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};

/** The one connected link, shared with the stored-data screens. `busy` serialises GETs: the Live poll skips a tick while a profile read runs, or is `waiting` to. */
export const shared: {
  client?: DlmsClient; meter?: MeterEntry; busy: boolean; waiting?: boolean; linking?: boolean; // linking = from pressing connect until connected or given up
  saved?: () => void; // a read was saved outside the history screen: its list is out of date
  end?: (msg: string) => Promise<void>;
  pick?: (mac: string, label: string, phase?: string) => boolean; // select a meter by MAC (from the map), adding it when it isn't in the imported list
} = { busy: false };

/** Waits for the read that holds the link (mostly the Live poll) to end. False = it still holds it after 210 s. */
export async function linkFree(say: (text: string) => void): Promise<boolean> {
  for (let i = 0; shared.busy && i < 2100; i++) { shared.waiting = true; say('รอการอ่านค่าสดจบรอบ…'); await new Promise((r) => setTimeout(r, 100)); }
  shared.waiting = false;
  return !shared.busy;
}

/** The way in, for someone who has not read a meter with this device yet. */
function howTo(): HTMLDetailsElement {
  const d = h('details'), steps = h('ol');
  steps.append(...[
    'เข้าใกล้มิเตอร์ และเปิด Bluetooth',
    'เลือกมิเตอร์: จากรายชื่อ (ไฟล์ .txt) หรือแตะจุดในหน้า แผนที่ หรือติ๊ก "มิเตอร์นอกรายชื่อ"',
    'ใส่รหัสผ่านมิเตอร์',
    'กด "เชื่อมต่อ" แล้วเลือกชื่อมิเตอร์ในหน้าต่าง Bluetooth',
    'ไปที่ ย้อนหลัง แล้วกด "เก็บครบทุกชุด"',
  ].map((t) => h('li', t)));
  d.append(h('summary', 'วิธีใช้'), steps,
    h('p', 'ถ้าสัญญาณหลุด แอปจะต่อใหม่เอง ถ้าต่อไม่ได้ ให้เข้าใกล้มิเตอร์ กด "เชื่อมต่อ" อีกครั้ง แล้วกด "เก็บครบทุกชุด" ข้อมูลที่อ่านได้แล้วถูกเก็บไว้ในเครื่อง'));
  return d;
}

/** Glue (Web Bluetooth + interval): field-verified, not unit-tested. */
export function mountLive(root: HTMLElement): void {
  const picker = h('select');
  const file = h('input'); file.type = 'file'; file.accept = '.txt';
  const pw = h('input'); pw.type = 'password'; pw.placeholder = 'รหัสผ่านมิเตอร์'; pw.autocomplete = 'off';
  const connect = h('button', 'เชื่อมต่อ');
  const stop = h('button', 'หยุดเชื่อมต่อ'); stop.disabled = true;
  const help = howTo();
  help.open = !localStorage.getItem(CONNECTED);
  if (help.open) void getPassword(COMMON).then((p) => { if (p) help.open = false; }); // connected before the flag existed
  const status = h('p'); status.className = 'status';
  const whose = h('h3'); // the meter the values below came from: they stay on screen after the link ends
  const out = h('div');
  let valuesOf: string | undefined; // MAC they were read from, '' off-list
  const clearValues = () => { if (!session && valuesOf !== (offList.checked ? '' : picker.value)) { whose.textContent = ''; out.replaceChildren(); } };
  // Off-list mode: connect to a meter not in the .txt list by scanning. Web Bluetooth has no MAC, so the user
  // picks the device in the chooser (by advertised name) and supplies the password + phase here.
  const offList = h('input'); offList.type = 'checkbox';
  const offLabel = h('label'); offLabel.append(offList, ' มิเตอร์นอกรายชื่อ (สแกนเอง)');
  const typeSel = h('select');
  typeSel.append(Object.assign(h('option', '1 เฟส'), { value: '1' }), Object.assign(h('option', '3 เฟส'), { value: '3' }));
  const typeRow = h('div'); typeRow.className = 'row'; typeRow.hidden = true;
  typeRow.append(h('span', 'ชนิดมิเตอร์'), typeSel);
  root.append(h('h2', 'ค่าสด'), help, file, picker, offLabel, typeRow, pw, connect, stop, status, whose, out);
  offList.onchange = () => {
    typeRow.hidden = !offList.checked;
    picker.hidden = offList.checked;
    clearValues();
    void loadPw();
  };

  let meters: MeterEntry[] = [];
  // The Bluetooth chooser is narrowed to the selected meter by advertised name: the list's name, or the GIS serial
  // when it was picked on the map. A meter whose names matched nothing goes in noFilter and gets the full list next time.
  const serials = new Map<string, string>();
  const noFilter = new Set<string>();
  const current = () => meters.find((m) => m.mac === picker.value);
  const refreshList = async () => {
    meters = await listMeters();
    picker.replaceChildren(...meters.map((m) => Object.assign(h('option', `${m.name} (${m.mac}) — เลือกชื่อนี้ในหน้าต่าง Bluetooth`), { value: m.mac })));
    clearValues();
    await loadPw();
  };
  // A stored password needs no typing: the box is hidden until a connect fails (the stored one may be wrong).
  // An off-list meter has no key of its own: it gets the common password (the last one that worked).
  const loadPw = async () => {
    const m = offList.checked ? undefined : current();
    pw.value = (await getPassword(m?.mac ?? COMMON)) ?? '';
    pw.hidden = !!pw.value;
  };
  picker.onchange = () => { clearValues(); void loadPw(); };
  file.onchange = async () => {
    const f = file.files?.[0];
    if (!f) return;
    try {
      const text = await readPicked(f);
      const list = parseMeterList(text);
      if (!list.length) {
        status.textContent = /(^|,)\s*lat\s*,/im.test(text.split(/\r?\n/, 1)[0])
          ? 'นี่คือไฟล์พิกัด (.csv) ให้โหลดที่แท็บ "แผนที่" ช่องนี้ใช้ไฟล์รายชื่อมิเตอร์ (.txt) ที่มีรหัสผ่าน'
          : 'ไม่พบมิเตอร์ในไฟล์นี้ ต้องเป็นไฟล์รายชื่อมิเตอร์ (.txt): ชื่อ,MAC,รหัสผ่าน,ชนิด 1/3,คำอธิบาย';
        return;
      }
      await saveMeters(list);
      await refreshList();
      status.textContent = `โหลดรายชื่อ ${list.length} มิเตอร์แล้ว`;
    } catch (e) { status.textContent = `นำเข้าไฟล์ไม่ได้ (${(e as Error).message})`; }
  };

  const why = (e: unknown) => (/^AARE missing/.test((e as Error).message)
    ? `มิเตอร์ไม่ตอบหลังส่งรหัสผ่าน: เข้าใกล้มิเตอร์และตรวจรหัสให้แน่ใจ แล้วกด "เชื่อมต่อ" อีกครั้งเดียว (${(e as Error).message})`
    : /^AARE rejected/.test((e as Error).message)
    ? `มิเตอร์ปฏิเสธ รหัสผ่านอาจไม่ถูก: ตรวจรหัสก่อน อย่าลองซ้ำหลายครั้ง (${(e as Error).message})`
    : (e as Error).message === 'link lost'
    ? 'Bluetooth หลุดและต่อใหม่ไม่ได้: เข้าใกล้มิเตอร์แล้วกด "เชื่อมต่อ" ใหม่' : `เกิดข้อผิดพลาด (${(e as Error).message})`);
  const sameMeter = new Set<string>(); // MAC + advertised name the user said belong together
  let timer: ReturnType<typeof setInterval> | undefined;
  let session: { transport: BleTransport; client: DlmsClient } | undefined;

  let shown = ''; // meter and time of the values on screen
  let attempt = 0; // Stop during a connect makes that connect stale
  const end = async (msg: string) => {
    attempt++;
    clearInterval(timer);
    timer = undefined;
    const s = session;
    session = undefined;
    shared.client = undefined; shared.meter = undefined; shared.linking = false;
    if (s) {
      s.client.closed = true;
      try { await withTimeout(s.client.release(), 'release'); } catch { /* link may already be gone */ }
      s.transport.disconnect();
    }
    if (out.hasChildNodes()) whose.textContent = `ค่าล่าสุดของ ${shown} (ไม่ได้เชื่อมต่อแล้ว)`;
    clearValues(); // another meter was picked meanwhile
    connect.disabled = false; stop.disabled = true;
    status.textContent = msg;
  };

  shared.end = end; // lets other screens drop a possibly desynced session
  shared.pick = (mac, label, phase = '') => {
    let m = meters.find((x) => normMac(x.mac) === normMac(mac));
    if (!m) { // not in the .txt list: usable for this visit, with the common password or one typed in
      m = { name: label, mac, password: '', type: phase.startsWith('3') ? 3 : 1, descriptor: 'จากแผนที่' };
      meters.push(m);
      picker.append(Object.assign(h('option', `${m.name} (${m.mac})`), { value: m.mac }));
    }
    offList.checked = false; typeRow.hidden = true; picker.hidden = false;
    picker.value = m.mac;
    serials.set(m.mac, label);
    clearValues();
    void loadPw();
    status.textContent = `เลือก ${label} แล้ว กด "เชื่อมต่อ" แล้วเลือกชื่อ ${m.name} ในหน้าต่าง Bluetooth`;
    return true;
  };
  stop.onclick = () => void end('หยุดเชื่อมต่อแล้ว');

  connect.onclick = async () => {
    const listed = current();
    if (!offList.checked && !listed) { status.textContent = 'นำเข้าไฟล์รายชื่อแล้วเลือกมิเตอร์ก่อน หรือติ๊ก "มิเตอร์นอกรายชื่อ"'; return; }
    pw.value = pw.value.trim(); // a pasted password often carries a trailing space or newline
    if (!pw.value) { pw.hidden = false; status.textContent = 'ใส่รหัสผ่านมิเตอร์ก่อน'; return; }
    // as they are at this press: a pick on the map may change all of them while this one still connects
    const off = offList.checked, secret = pw.value, type = Number(typeSel.value) as 1 | 3;
    connect.disabled = true; stop.disabled = false; shared.linking = true;
    const mine = ++attempt;
    status.textContent = 'กำลังเชื่อมต่อ… เลือกมิเตอร์ในหน้าต่าง Bluetooth';
    try {
      const names = listed && !off && !noFilter.has(listed.mac)
        ? [...new Set([listed.name, serials.get(listed.mac)].filter((s): s is string => !!s))] : [];
      const { transport, name, reopen } = await connectMeter(undefined, names, () => mine !== attempt).catch((e) => { // first await after the click keeps the user gesture
        if (!names.length || (e as Error).name !== 'NotFoundError') throw e;
        noFilter.add(listed!.mac);
        throw new Error(`ไม่ได้เลือก ${names.join(' / ')}: ถ้ารายการว่าง กด "เชื่อมต่อ" อีกครั้งเพื่อแสดงมิเตอร์ทั้งหมด`);
      });
      if (mine !== attempt) { transport.disconnect(); return; }
      const digits = (s?: string) => s?.match(/\d{8,}/)?.[0];
      const seen = digits(name), known = listed && !off ? [listed.name, serials.get(listed.mac)].filter((s): s is string => !!s) : [];
      const isKnown = (k: string) => { const w = digits(k); return (!!name && advertisedNames([k]).includes(name)) || (!!seen && !!w && (seen.endsWith(w) || w.endsWith(seen))); };
      if (listed && !off && !known.some(isKnown) && !sameMeter.has(listed.mac + name)) { // also a name that tells nothing: only the user can say
        if (!confirm(`เลือก ${name || 'เครื่องที่ไม่แสดงชื่อ'} ในหน้าต่าง Bluetooth แต่มิเตอร์ที่ตั้งไว้คือ ${listed.name} ข้อมูลจะถูกบันทึกเป็นของ ${listed.name} เป็นเครื่องเดียวกันใช่ไหม?`)) {
          transport.disconnect();
          throw new Error(`ยกเลิก: ${name || 'เครื่องที่เลือก'} ไม่ใช่ ${listed.name}`);
        }
        if (seen) sameMeter.add(listed.mac + name); // only what the user confirmed, and only a name that tells devices apart
      }
      // Off-list meter has no MAC (Web Bluetooth hides it); label it by the advertised name and don't persist the password.
      const m: MeterEntry = listed && !off ? listed
        : { name: name || 'มิเตอร์นอกรายชื่อ', mac: '', password: secret, type, descriptor: 'นอกรายชื่อ (สแกน)' };
      // When the link drops mid-read the client reconnects through this (no chooser) and asks again; every screen
      // shares this client, so Billing/Load/PQ reads recover the same way. Not after Stop: end() clears `session`.
      const client: DlmsClient = new DlmsClient(transport, {
        clientAddr: 32, serverAddr: 1, password: new TextEncoder().encode(secret),
        reopen: async () => {
          if (session?.client !== client) throw new Error('stopped');
          status.textContent = 'Bluetooth หลุด กำลังต่อใหม่…';
          const t = await reopen();
          if (session?.client !== client) { t.disconnect(); throw new Error('stopped'); }
          session.transport = t;
          return t;
        },
      });
      session = { transport, client };
      await withTimeout(client.open(), 'associate', OPEN_TIMEOUT_MS);
      if (mine !== attempt) return;
      whose.textContent = ''; out.replaceChildren(); // not before: a failed connect keeps the last values
      shared.client = client; shared.meter = m; shared.linking = false;
      localStorage.setItem(CONNECTED, '1');
      help.open = false;
      if (m.mac) await setPassword(m.mac, secret); // only a password that worked is persisted; off-list has no stable key
      await setPassword(COMMON, secret);
      pw.hidden = true; // it worked: nothing to retype (an earlier failed try may have shown the box)
      const tick = async () => {
        if (shared.busy || shared.waiting || session?.client !== client) return;
        shared.busy = true;
        try {
          const values = await withTimeout(readLive(client, m.type), 'read', READ_TIMEOUT_MS);
          if (session?.client !== client) return;
          renderDashboard(out, values);
          valuesOf = m.mac;
          shown = `${m.name} · ${new Date().toLocaleTimeString('th-TH')}`;
          whose.textContent = m.name;
          status.textContent = `${m.name} · อัปเดต ${new Date().toLocaleTimeString()}`;
        } catch (e) {
          if (session?.client !== client) return; // stopped meanwhile: a newer session is not ours to end
          // A register that hangs must not lock a waiting History out: its first GET reconnects.
          if (shared.waiting && client.lost && !/no response in/.test((e as Error).message)) return;
          await end(why(e));
        } finally { shared.busy = false; }
      };
      await tick();
      if (session?.client === client) timer = setInterval(() => void tick(), INTERVAL_MS);
    } catch (e) {
      if (mine !== attempt) return; // our own Stop cut the link: keep its message
      pw.hidden = false;
      await end(why(e));
    }
  };

  refreshList().catch((e) => { status.textContent = `เปิดรายชื่อมิเตอร์ไม่ได้ (${(e as Error).message})`; });
}
