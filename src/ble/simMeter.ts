import { decodeHdlc, encodeHdlc } from '../dlms/hdlc';

// Test only (nothing in the app imports it): a meter behind a fake navigator.bluetooth, down to notification pieces,
// HDLC segments and DLMS blocks, so the real transport, client and screens run unchanged. The replies follow the
// standard and what the field runs showed; they are not a recording of a GUNKUL meter.
/** silent = one answer lost; hang = no more answers on this link; cut = part of an answer lost. */
type Fault = 'silent' | 'hang' | 'drop' | 'twice' | 'cut' | undefined;
export type SimOptions = {
  name: string; password: string;
  rows?: Record<string, number>; // entries per profile obis
  /** Called for every GET with its number (1-based, over the whole visit): what goes wrong with the answer. */
  fault?: (n: number, obis: string, attr: number) => Fault;
  failConnects?: number; // the first connects fail
  pieceBytes?: number; // size of one notification
  replyMs?: number; // before an answer starts
  dropped?: () => number; // rows a full buffer has pushed out: every entry number moves down by this
  maxRows?: number; // rows per answer, whatever was asked
  hangUpOnPassword?: boolean; // a wrong password is answered by dropping the link
};

const AARE_OK = '6129a109060760857405080101a203020100a305a103020100be10040e0800065f1f0400007e1f04000007';
const AARE_NO = '6117a109060760857405080101a203020101a305a10302010d';
const hex = (h: string) => h.match(/../g)!.map((x) => parseInt(x, 16));
const u16 = (n: number) => [0x12, n >> 8, n & 255];
const u32 = (n: number) => [0x06, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const octet = (b: number[]) => [0x09, b.length, ...b];
const len = (n: number) => (n < 128 ? [n] : [0x82, n >> 8, n & 255]);
const obisBytes = (o: string) => o.split('.').map(Number);
const T0 = Date.UTC(2026, 0, 1);
const clock = (i: number) => {
  const d = new Date(T0 + i * 900_000), y = d.getUTCFullYear();
  return octet([y >> 8, y & 255, d.getUTCMonth() + 1, d.getUTCDate(), 0xff, d.getUTCHours(), d.getUTCMinutes(), 0, 0, 0x80, 0, 0]);
};

// class 3 registers: raw, scaler, unit. Voltage is declared 10x too high, as GUNKUL meters do.
const REGISTERS: Record<string, [number, number, number]> = {
  '1.0.12.7.0.255': [22950, -1, 35], '1.0.31.7.0.255': [873, -2, 33], '1.0.1.7.0.255': [11697, -2, 27],
  '1.0.2.7.0.255': [0, -2, 27], '1.0.9.7.0.255': [20293, -2, 28], '1.0.13.7.0.255': [593, -3, 255],
};
type Col = [cls: number, obis: string, cell: (i: number) => number[]];
const CLOCK: Col = [8, '0.0.1.0.0.255', clock];
const COLUMNS: Record<string, Col[]> = {
  '1.0.98.1.0.255': [CLOCK, [3, '1.0.1.8.0.255', (i) => u32(1000 + i)]],
  '0.0.99.98.0.255': [CLOCK, [1, '0.0.96.11.0.255', (i) => [0x11, i % 2 ? 85 : 202]], [3, '1.0.12.7.0.255', (i) => u16(i % 2 ? 22000 : 18680)]],
  '1.0.99.1.0.255': [CLOCK, [1, '0.0.96.10.1.255', () => [0x11, 0]], [3, '1.0.12.27.0.255', (i) => u16(22000 + (i % 500))], [3, '1.0.1.27.0.255', (i) => u32(i % 900)]],
  '0.0.99.98.1.255': [CLOCK, [1, '0.0.96.11.1.255', () => [0x11, 1]]],
};

export function installSimMeter(o: SimOptions) {
  const rows = o.rows ?? { '1.0.98.1.0.255': 6, '0.0.99.98.0.255': 40, '1.0.99.1.0.255': 300, '0.0.99.98.1.255': 5 };
  const log = { requests: [] as RequestDeviceOptions[], connects: 0, gets: 0, aarqs: 0, tags: new Set<number>() };
  const wr = Object.assign(new EventTarget(), {
    properties: { writeWithoutResponse: true },
    writeValueWithoutResponse: async (p: Uint8Array) => { if (!gatt.connected) throw new Error('GATT Server is disconnected'); receive(p); },
  });
  const nt = Object.assign(new EventTarget(), { properties: { notify: true }, value: undefined as DataView | undefined, startNotifications: async () => {} });
  const device = Object.assign(new EventTarget(), { name: o.name, gatt: undefined as unknown });
  const gatt = {
    connected: false, device,
    connect: async (): Promise<unknown> => {
      if (++log.connects <= (o.failConnects ?? 0)) throw new Error('Connection attempt failed.');
      link++; rx = []; hung = false; gatt.connected = true;
      return gatt;
    },
    disconnect: () => { if (!gatt.connected) return; gatt.connected = false; link++; device.dispatchEvent(new Event('gattserverdisconnected')); },
    getPrimaryService: async () => ({ getCharacteristics: async () => [wr, nt] }),
  };
  device.gatt = gatt;

  let hung = false, link = 0, rx: number[] = [], ns = 0, nr = 0, associated = false;
  let segments: number[][] = [], blocks: number[][] = [];
  let lastFrame: Uint8Array | undefined, lastNs = -1;

  const notify = (frame: Uint8Array, cut = false) => {
    const size = o.pieceBytes ?? 20, at = link;
    for (let p = 0, k = 0; p < frame.length; p += size, k++) {
      if (cut && k === 1) continue; // one notification lost on the way
      const piece = frame.slice(p, p + size);
      setTimeout(() => { if (link === at) { nt.value = new DataView(piece.buffer); nt.dispatchEvent(new Event('characteristicvaluechanged')); } }, o.replyMs ?? 1);
    }
  };
  const frame = (control: number, info?: number[], segmented = false) =>
    encodeHdlc({ dest: 0x41, src: 0x03, control, info: info && Uint8Array.from(info), segmented });
  const nextSegment = (fault?: Fault) => {
    const s = segments.shift()!;
    lastFrame = frame((nr << 5) | 0x10 | (ns << 1), s, segments.length > 0);
    ns = (ns + 1) & 7;
    if (fault === 'silent') return;
    notify(lastFrame, fault === 'cut');
    if (fault === 'twice') notify(lastFrame);
  };
  const reply = (apdu: number[], fault?: Fault) => {
    const all = [0xe6, 0xe7, 0, ...apdu];
    segments = [];
    for (let p = 0; p < all.length; p += 128) segments.push(all.slice(p, p + 128));
    nextSegment(fault);
  };

  function receive(p: Uint8Array): void {
    if (hung) return;
    rx.push(...p);
    const n = ((rx[1] & 7) << 8 | rx[2]) + 2;
    if (rx.length < 3 || rx.length < n) return;
    const f = decodeHdlc(Uint8Array.from(rx.splice(0, n)));
    if (f.control === 0x93) { ns = nr = 0; lastNs = -1; associated = false; segments = []; lastFrame = frame(0x73); return notify(lastFrame); }
    if (f.control === 0x53) return notify(frame(0x73));
    if (f.control & 1) { // RR: the next segment, or the last one again when it asks for that
      if (f.control >> 5 === ns && segments.length) nextSegment(); else if (lastFrame) notify(lastFrame);
      return;
    }
    const theirs = (f.control >> 1) & 7;
    if (theirs === lastNs) { if (lastFrame) notify(lastFrame); return; } // a retransmission: same answer again
    lastNs = theirs; nr = (theirs + 1) & 7;
    const a = Array.from(f.info!.subarray(3));
    log.tags.add(a[0]);
    if (a[0] === 0x60) {
      log.aarqs++;
      associated = String.fromCharCode(...a).includes(o.password);
      if (!associated && o.hangUpOnPassword) { setTimeout(gatt.disconnect, 1); return; }
      return reply(hex(associated ? AARE_OK : AARE_NO));
    }
    if (!associated) return;
    const next = a[1] === 2;
    const cls = (a[3] << 8) | a[4], obis = next ? 'next-block' : a.slice(5, 11).join('.'), attr = next ? 0 : a[11];
    log.gets++;
    const fault = o.fault?.(log.gets, obis, attr);
    if (fault === 'hang') { hung = true; return; }
    if (fault === 'drop') { setTimeout(gatt.disconnect, 1); return; }
    if (next) return reply(blocks.shift()!, fault);
    const data = answer(cls, obis, attr, a.slice(12));
    if (!data) return reply([0xc4, 1, 0xc1, 1, 4], fault);
    if (data.length <= 400) return reply([0xc4, 1, 0xc1, 0, ...data], fault);
    blocks = [];
    for (let q = 0, b = 1; q < data.length; q += 400, b++) {
      const raw = data.slice(q, q + 400);
      blocks.push([0xc4, 2, 0xc1, q + 400 >= data.length ? 1 : 0, 0, 0, b >> 8, b & 255, 0, ...len(raw.length), ...raw]);
    }
    reply(blocks.shift()!, fault);
  }

  function answer(cls: number, obis: string, attr: number, access: number[]): number[] | undefined {
    if (cls === 15) {
      const all = [...Object.keys(REGISTERS).map((x) => [3, x] as const), ...Object.keys(COLUMNS).map((x) => [7, x] as const)];
      return [0x01, all.length, ...all.flatMap(([c, x]) => [0x02, 4, ...u16(c), 0x11, 0, ...octet(obisBytes(x)), 0x02, 0])];
    }
    if (cls === 3 && REGISTERS[obis]) {
      const [raw, scaler, unit] = REGISTERS[obis];
      return attr === 3 ? [0x02, 2, 0x0f, scaler & 255, 0x16, unit] : u32(raw);
    }
    const cols = cls === 7 ? COLUMNS[obis] : undefined;
    if (!cols) return undefined;
    const total = rows[obis] ?? 0;
    if (attr === 7) return u32(total);
    if (attr === 4) return u32(900);
    if (attr === 3) return [0x01, cols.length, ...cols.flatMap(([c, x]) => [0x02, 4, ...u16(c), ...octet(obisBytes(x)), 0x0f, 2, ...u16(0)])];
    const num = (at: number) => ((access[at] << 24) | (access[at + 1] << 16) | (access[at + 2] << 8) | access[at + 3]) >>> 0;
    // selective access by entry: 01 02 02 04 | 06 from(4) | 06 to(4) | ...
    const from = access[0] ? num(5) : 1, to = Math.min(total, access[0] ? num(10) : total, from + (o.maxRows ?? total) - 1);
    const out: number[] = [];
    for (let i = from; i <= to; i++) out.push(0x02, cols.length, ...cols.flatMap(([, , cell]) => cell(i + (o.dropped?.() ?? 0))));
    return [0x01, ...len(Math.max(0, to - from + 1)), ...out];
  }

  const bluetooth = {
    requestDevice: async (r: RequestDeviceOptions) => {
      log.requests.push(r);
      const names = 'filters' in r ? r.filters!.map((f) => f.name) : undefined;
      if (names && !names.includes(o.name)) throw Object.assign(new Error('User cancelled the requestDevice() chooser.'), { name: 'NotFoundError' });
      return device;
    },
  };
  Object.defineProperty(navigator, 'bluetooth', { value: bluetooth, configurable: true });
  return log;
}
