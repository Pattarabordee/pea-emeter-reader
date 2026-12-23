import { HdlcSession, type HdlcEvent } from './hdlc-session';
import { buildAarq, DEFAULT_INITIATE, parseAare, type InitiateParams } from './acse';
import { ByteReader, decodeData } from './axdr';
import { buildGetNormal, buildGetNext, parseGetResponse, type SelectiveAccess } from './get';
import { obisToBytes } from './obis';
import type { DlmsData } from './types';
import { decodeHdlc } from './hdlc';

export interface Transport {
  /** `once`: the transport must not send this frame again by itself. */
  write(b: Uint8Array, once?: boolean): Promise<void>;
  /** `cb` returns false for a frame that answers nothing (a repeat, or damaged): the transport keeps waiting. */
  onData(cb: (b: Uint8Array) => unknown): void;
  /** Optional: call `cb` when the link under this transport is gone. */
  onLost?(cb: () => void): void;
}

const LLC_TX = [0xe6, 0xe6, 0x00]; // client -> meter
const LLC_RX = [0xe6, 0xe7, 0x00]; // meter -> client
const MAX_RECONNECTS = 3;
const RECONNECT_TIMEOUT_MS = 20_000; // longer than the BLE transport's own limit for one connect

export class DlmsClient {
  private session: HdlcSession;
  private queue: Array<HdlcEvent | Error> = [];
  private waiter?: { resolve: (e: HdlcEvent) => void; reject: (e: Error) => void };
  lost = false; // the link is gone or out of step: only a fresh one helps
  closed = false; // set when the user stops: no more reconnects
  lastRx = 0; // when the last useful frame came in: a long answer is progress
  private passwordSent = false;
  private passwordOk = false;
  private wantRr = false;

  /** `reopen` (optional) brings up a fresh link to the same meter. With it, a GET that dies because the link
   *  dropped reconnects, associates again and is asked again. Field run 2026-11-19: with a weak signal the link
   *  dropped within about 2 s, while reconnecting took about 1 s. */
  constructor(private t: Transport, private readonly o: { clientAddr: number; serverAddr: number; password: Uint8Array; reopen?: () => Promise<Transport> }) {
    this.session = new HdlcSession(o.clientAddr, o.serverAddr);
    this.bind(t);
  }

  private bind(t: Transport): void {
    t.onData((b) => (t === this.t ? this.handleFrame(b) : undefined)); // a replaced transport may still deliver: ignore it
    t.onLost?.(() => {
      if (t !== this.t) return;
      this.lost = true;
      this.push(new Error('link lost'));
    });
  }

  private async reconnect(): Promise<void> {
    const reopen = this.o.reopen!;
    const t = await Promise.race([
      reopen(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('reconnect: no link in 20s')), RECONNECT_TIMEOUT_MS)),
    ]);
    this.t = t;
    this.session = new HdlcSession(this.o.clientAddr, this.o.serverAddr);
    this.queue = [];
    this.waiter = undefined;
    this.lost = false;
    this.bind(t);
    await this.associate();
  }

  // Events are queued, so a transport that delivers synchronously inside write() works too.
  private push(e: HdlcEvent | Error): void {
    const w = this.waiter;
    if (w) {
      this.waiter = undefined;
      if (e instanceof Error) w.reject(e); else w.resolve(e);
    } else this.queue.push(e);
  }

  private handleFrame(b: Uint8Array): boolean | void {
    try { decodeHdlc(b); } catch { return false; } // bytes went missing on the way: the resend brings the frame again
    try {
      const ev = this.session.onReceive(b);
      if (ev.kind === 'repeat' || (ev.kind === 'rr' && !this.wantRr)) return false;
      this.lastRx = Date.now();
      if (ev.kind === 'needMore') this.t.write(ev.rr).catch((e) => this.broke(e));
      else this.push(ev);
    } catch (e) {
      this.broke(e);
    }
  }

  private broke(e: unknown): void {
    this.lost = true;
    this.push(e as Error);
  }

  private next(): Promise<HdlcEvent> {
    const e = this.queue.shift();
    if (e) return e instanceof Error ? Promise.reject(e) : Promise.resolve(e);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }

  private async expect<K extends HdlcEvent['kind']>(kind: K): Promise<Extract<HdlcEvent, { kind: K }>> {
    const e = await this.next();
    if (e.kind !== kind) throw new Error(`HDLC: expected ${kind}, got ${e.kind}`);
    return e as Extract<HdlcEvent, { kind: K }>;
  }

  private async send(b: Uint8Array, once?: boolean): Promise<void> {
    try { await this.t.write(b, once); } catch (e) { this.lost = true; throw e; }
  }

  /** Send one APDU (LLC-prefixed), pacing segments on the meter's RR, and return the response APDU without LLC. */
  private async request(apdu: Uint8Array, once?: boolean): Promise<Uint8Array> {
    const llc = new Uint8Array([...LLC_TX, ...apdu]);
    const frames = this.session.sendInfo(llc);
    for (let i = 0; i < frames.length; i++) {
      this.wantRr = i < frames.length - 1;
      await this.send(frames[i], once);
      if (this.wantRr) await this.expect('rr');
    }
    const { apdu: resp } = await this.expect('info');
    if (LLC_RX.some((v, i) => resp[i] !== v)) throw new Error('DLMS: bad LLC header in response');
    return resp.subarray(3);
  }

  /** SNRM/UA, then AARQ. If the meter refuses only the xDLMS InitiateRequest (not the password),
   *  retry on the same link with each of `alternatives` in turn. Returns the parameters it accepted. */
  async associate(alternatives: InitiateParams[] = []): Promise<InitiateParams> {
    await this.send(this.session.snrm());
    await this.expect('ua');
    const tried: string[] = [];
    for (const p of [DEFAULT_INITIATE, ...alternatives]) {
      this.passwordSent = true;
      const aare = parseAare(await this.request(buildAarq(this.o.password, p), !this.passwordOk).catch((e) => {
        throw this.passwordOk ? e : new Error(`AARE missing: ${(e as Error).message}`);
      }));
      if (aare.accepted) { this.passwordOk = true; return p; }
      tried.push(aare.diagnostic);
      if (!aare.diagnostic.includes('confirmed-service-error initiate')) break; // e.g. wrong password: don't retry
    }
    throw new Error(`AARE rejected: ${tried.join(' | ')}`);
  }

  /** associate(), started over on a fresh link when the link drops meanwhile. A password
   *  that has not worked yet is sent once only: a refusal, or no answer to it, is final (meters may lock). */
  async open(): Promise<void> {
    await this.retry(async (fresh) => { if (!fresh) await this.associate(); });
  }

  async get(classId: number, obis: string, attr: number, access?: SelectiveAccess): Promise<DlmsData> {
    return this.retry(() => this.getOnce(classId, obis, attr, access));
  }

  /** `fresh` = this try began with a reconnect, which has associated already. */
  private async retry<T>(run: (fresh: boolean) => Promise<T>): Promise<T> {
    let err: unknown;
    for (let attempt = 0; attempt <= MAX_RECONNECTS; attempt++) {
      try {
        const fresh = this.lost && !!this.o.reopen;
        if (fresh) {
          await new Promise((r) => setTimeout(r, 500 * Math.max(1, attempt))); // Android often refuses a connect right after a drop
          if (this.closed) throw new Error('stopped');
          await this.reconnect();
        }
        return await run(fresh);
      } catch (e) {
        err = e;
        if (this.closed || !this.lost || !this.o.reopen || (this.passwordSent && !this.passwordOk)) throw e; // a refusal or a decode error: reconnecting would not help
      }
    }
    throw err;
  }

  private async getOnce(classId: number, obis: string, attr: number, access?: SelectiveAccess): Promise<DlmsData> {
    let resp = parseGetResponse(await this.request(buildGetNormal(classId, obisToBytes(obis), attr, access)));
    if ('data' in resp) return decodeData(new ByteReader(resp.data));
    // Block transfer: concatenate every block's raw bytes, decode once at the end.
    const parts: Uint8Array[] = [];
    for (;;) {
      if (!('block' in resp)) throw new Error('GET: unexpected non-block response mid-transfer');
      parts.push(resp.block.raw);
      if (resp.block.last) break;
      const n: number = resp.block.blockNumber;
      resp = parseGetResponse(await this.request(buildGetNext(n)));
      if ('block' in resp && resp.block.blockNumber !== n + 1) { this.lost = true; throw new Error(`GET: block ${resp.block.blockNumber} after ${n}`); }
    }
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let p = 0;
    for (const part of parts) { all.set(part, p); p += part.length; }
    return decodeData(new ByteReader(all));
  }

  async release(): Promise<void> {
    await this.t.write(this.session.disconnect()); // DISC; the UA reply is not awaited
  }
}
