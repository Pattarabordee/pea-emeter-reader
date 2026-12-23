import type { Transport } from '../dlms/client';
import { recordFrame } from '../debug/capture';
import { SERVICE_UUIDS } from './uuids';

const FLAG = 0x7e;

/** Split into ordered pieces of at most `mtu` bytes (last may be shorter). */
export function chunk(bytes: Uint8Array, mtu: number): Uint8Array<ArrayBuffer>[] {
  if (!Number.isInteger(mtu) || mtu <= 0) throw new Error('mtu must be a positive integer');
  const out: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < bytes.length; i += mtu) out.push(bytes.slice(i, i + mtu));
  return out;
}

/**
 * Reassembles 0x7E..0x7E HDLC frames from arbitrary notification boundaries.
 * State: `buf` is null when idle (garbage before a flag is dropped), else the open frame.
 * A flag right after another flag (empty body) just restarts the frame; a flag that closes
 * a non-empty frame emits it and stays open, so a flag shared between two frames still works.
 */
export class FrameReassembler {
  private buf: number[] | null = null;

  reset(): void { this.buf = null; }

  feed(bytes: Uint8Array): Uint8Array[] {
    const out: Uint8Array<ArrayBuffer>[] = [];
    for (const b of bytes) {
      const buf = this.buf;
      if (!buf) {
        if (b === FLAG) this.buf = [FLAG];
        continue;
      }
      if (b === FLAG && buf.length === 1) continue; // consecutive flags: still the opener
      buf.push(b);
      // Same convention as hdlc.ts: total = len + 2, len = ((b1 & 7) << 8) | b2. No byte stuffing,
      // so a 0x7E inside the body is data; only close at the declared length.
      const len = buf.length >= 3 && (buf[1] & 0xf0) === 0xa0 ? ((buf[1] & 7) << 8) | buf[2] : 0;
      if (len >= 7) {
        if (buf.length < len + 2) continue;
        if (b === FLAG) out.push(Uint8Array.from(buf));
        this.buf = b === FLAG ? [FLAG] : null; // bad closing byte: resync on next flag
      } else if (b === FLAG) {
        // implausible header: fall back to flag-delimiting
        out.push(Uint8Array.from(buf));
        this.buf = [FLAG];
      }
    }
    return out;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const RESEND_MS = 3000; // of silence, counted from the last byte; the first reply frame arrives within 0.5 s in the field
const MAX_RESENDS = 2;
export const GIVE_UP_MS = 15_000; // after the last resend: long, because a meter preparing a big answer is not a dead one
const CONNECT_TRIES = 3;
const CONNECT_MS = 15_000;

export class BleTransport implements Transport {
  private cb: (b: Uint8Array) => unknown = () => {};
  private readonly re = new FrameReassembler();
  // Field run 2026-11-19 (5 to 30 m): reads failed by stalling with the link still up, never by a refusal. So a frame
  // that gets no reply is sent again as it was (an HDLC retransmission: same sequence numbers).
  /** Frames sent again because nothing came back. Callers may reset it. */
  resent = 0;
  private last?: Uint8Array;
  private again = 0;
  private timer?: ReturnType<typeof setTimeout>;

  /**
   * chunkSize: Web Bluetooth has no requestMtu; the browser negotiates the ATT MTU itself.
   * 20 is the guaranteed minimum payload (safe default); the field test may raise it.
   */
  constructor(
    private readonly server: BluetoothRemoteGATTServer,
    private readonly writeChar: BluetoothRemoteGATTCharacteristic,
    notifyChar: BluetoothRemoteGATTCharacteristic,
    private readonly chunkSize = 20,
    private readonly delayMs = 10,
    private readonly mine: () => boolean = () => true, // false once a newer connect owns the device's one GATT object
  ) {
    const onBytes = (ev: Event) => {
      const dv = (ev.target as BluetoothRemoteGATTCharacteristic).value;
      if (!dv) return;
      if (this.last) this.arm(); // bytes are arriving: a long answer is not silence
      for (const f of this.re.feed(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength))) {
        recordFrame('rx', f); // whole reassembled frame; read-only tee
        clearTimeout(this.timer);
        const asked = this.last;
        this.last = undefined; // answered: nothing to send again (cb may already write the next frame)
        if (this.cb(f) === false && asked && !this.last) { this.last = asked; this.arm(); } // a repeat or a damaged frame: the answer is still to come
      }
    };
    notifyChar.addEventListener('characteristicvaluechanged', onBytes);
    // A dropped link ends this transport for good. `server` is the device's one GATT object and reads "connected"
    // again after a reconnect, so without this a pending resend would fire into the next session.
    this.onLost(() => { clearTimeout(this.timer); this.last = undefined; notifyChar.removeEventListener('characteristicvaluechanged', onBytes); });
  }

  onData(cb: (b: Uint8Array) => unknown): void {
    this.cb = cb;
  }

  /** Call `cb` once when the radio link drops (also fires for our own disconnect()). */
  onLost(cb: () => void): void {
    this.server.device.addEventListener('gattserverdisconnected', cb, { once: true });
  }

  /** `once`: never sent again by itself. */
  async write(b: Uint8Array, once = false): Promise<void> {
    recordFrame('tx', b); // whole frame, before chunking
    this.last = b;
    this.again = once ? MAX_RESENDS : 0;
    await this.send(b);
    if (this.last === b) this.arm(); // the answer may have come before the write settled
  }

  private arm(): void {
    clearTimeout(this.timer);
    const spent = this.again >= MAX_RESENDS;
    this.timer = setTimeout(() => {
      if (!this.last || !this.server.connected) return;
      // Silent with the link still up: drop the link, so onLost fires and the client reconnects and asks again.
      if (spent) { this.disconnect(); return; }
      this.again++; this.resent++;
      this.re.reset(); // half a reply would swallow the start of the repeated one
      const b = this.last;
      recordFrame('tx', b);
      const again = () => { if (this.last === b) this.arm(); };
      this.send(b).then(again, again); // a failed write counts as silence; a lost link has cleared `last`
    }, spent ? GIVE_UP_MS : RESEND_MS);
  }

  // One frame at a time: a late answer may start the next request while a resend is still going out in pieces.
  private sending: Promise<void> = Promise.resolve();
  private send(b: Uint8Array): Promise<void> {
    const p = this.sending.then(() => this.sendNow(b));
    this.sending = p.catch(() => {});
    return p;
  }

  private async sendNow(b: Uint8Array): Promise<void> {
    const noResp = this.writeChar.properties.writeWithoutResponse;
    const parts = chunk(b, this.chunkSize);
    for (const [i, p] of parts.entries()) {
      if (noResp) {
        await this.writeChar.writeValueWithoutResponse(p);
        if (i < parts.length - 1) await sleep(this.delayMs);
      } else await this.writeChar.writeValueWithResponse(p);
    }
  }

  disconnect(): void {
    clearTimeout(this.timer);
    this.last = undefined;
    if (this.server.connected && this.mine()) this.server.disconnect();
  }
}

/** Names a meter may advertise, given its serial or list name. Field scans: IPOWER advertises the bare serial,
 *  K.Y. puts RE in front of it and GUNKUL puts GK00. */
export function advertisedNames(names: string[]): string[] {
  return [...new Set(names.flatMap((n) => (/^\d+$/.test(n) ? [n, `RE${n}`, `GK00${n}`] : [n])))];
}

/** requestDevice options: narrow the chooser to one meter by advertised name, else show every BLE device like nRF's
 *  "No Filter". Field run 2026-11-21 (Khon Kaen): Blue Peacock and Ericsson meters advertise no service UUID, so a
 *  service filter leaves the chooser empty — acceptAllDevices lists them; the user picks, then we discover the service. */
export function deviceRequest(names: string[]): RequestDeviceOptions {
  return names.length
    ? { filters: advertisedNames(names).map((name) => ({ name })), optionalServices: SERVICE_UUIDS }
    : { acceptAllDevices: true, optionalServices: SERVICE_UUIDS };
}

/** Chooser-based connect (cannot target a MAC; Web Bluetooth hides it). Returns the transport and the device's
 *  advertised name (usually the serial), which labels an off-list meter. `stale` = the user pressed Stop: no more tries. Glue: field-verified, not run in CI. */
export async function connectMeter(chunkSize?: number, names: string[] = [], stale: () => boolean = () => false): Promise<{ transport: BleTransport; name: string; reopen: () => Promise<BleTransport> }> {
  const device = await navigator.bluetooth.requestDevice(deviceRequest(names));
  // reopen: a new link to the same device with no chooser (field run 2026-11-19: Bluefy reconnects in about 1 s)
  const reopen = () => openTransport(device, chunkSize);
  for (let n = 1; ; n++) {
    try { return { transport: await reopen(), name: device.name ?? '', reopen }; } catch (e) {
      if (n >= CONNECT_TRIES) throw e; // a first connect often fails on a weak signal and works a moment later
      await sleep(500 * n);
      if (stale()) throw e;
    }
  }
}

const owner = new WeakMap<BluetoothRemoteGATTServer, object>(); // the newest connect; an older one must not cut its link

/** One try, bounded: a connect or a service search that hangs is cut off, so the caller can try again. */
async function openTransport(device: BluetoothDevice, chunkSize?: number): Promise<BleTransport> {
  const gatt = device.gatt;
  if (!gatt) throw new Error('device has no GATT');
  const me = {}, mine = () => owner.get(gatt) === me;
  owner.set(gatt, me);
  if (gatt.connected) { gatt.disconnect(); await sleep(500); } // a transport left over from the last try must not keep listening
  let timer: ReturnType<typeof setTimeout> | undefined, over = false;
  if (!mine()) throw new Error('stopped');
  try {
    return await Promise.race([
      openOnce(gatt, () => over || !mine(), mine, chunkSize),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('ต่อ Bluetooth ไม่ติด')), CONNECT_MS); }),
    ]);
  } catch (e) {
    over = true;
    if (mine()) gatt.disconnect(); // also cancels a connect still in progress
    throw e;
  } finally { clearTimeout(timer); }
}

async function openOnce(gatt: BluetoothRemoteGATTServer, over: () => boolean, mine: () => boolean, chunkSize?: number): Promise<BleTransport> {
  const server = await gatt.connect();
  let chars: BluetoothRemoteGATTCharacteristic[] = [];
  for (const s of SERVICE_UUIDS) {
    try {
      chars = await (await server.getPrimaryService(s)).getCharacteristics();
      break;
    } catch {
      /* service not present on this device, try next */
    }
  }
  // Select by property, like the PEA app's displayGattServices.
  const writeChar = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
  const notifyChar = chars.find((c) => c.properties.notify);
  if (!writeChar || !notifyChar) {
    throw new Error('write/notify characteristics not found');
  }
  await notifyChar.startNotifications();
  if (over()) throw new Error('too late'); // a newer try owns the link by now
  return new BleTransport(server, writeChar, notifyChar, chunkSize, undefined, mine);
}
