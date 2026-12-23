/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  readBillingMode: vi.fn(), read24hVoltage: vi.fn(), getPending: vi.fn(),
  saveRead: vi.fn(async (_r: { profile: object }) => 1),
  removePending: vi.fn(async (_mac: string, _rows: unknown[]) => {}),
  clearProgress: vi.fn(async (_mac: string) => {}), download: vi.fn(), drawLoadChart: vi.fn(),
}));
vi.mock('../profiles/billingMode', () => ({ readBillingMode: m.readBillingMode }));
vi.mock('../profiles/voltage24h', () => ({ read24hVoltage: m.read24hVoltage }));
vi.mock('../store/db', () => ({ getPending: m.getPending, clearProgress: m.clearProgress, removePending: m.removePending, saveRead: m.saveRead }));
vi.mock('../export/export', async (o) => ({ ...(await o<object>()), download: m.download }));
vi.mock('./chart', () => ({ drawLoadChart: m.drawLoadChart }));
import { mountProfiles } from './profiles';
import { shared } from './live';

const rd = (key: string, value: number | null, missing = false) => ({ key, obis: '', raw: value, scaler: 0, unit: '', value, missing });
const btn = (root: HTMLElement, t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!;
let root: HTMLElement;
beforeEach(() => {
  Object.values(m).forEach((f) => f.mockClear());
  shared.client = {} as never; shared.busy = false; shared.end = vi.fn(async () => {});
  shared.meter = { name: 'M', mac: 'AA:BB', type: 1, descriptor: 'd', password: 'secret' } as never;
  root = document.createElement('div'); mountProfiles(root);
});

describe('fast read modes', () => {
  it('จดบิล shows counts + pending; Export only downloads, and clearing is a separate confirmed step', async () => {
    m.readBillingMode.mockResolvedValue({ billing: [[]], pq: [[], []], loadAdded: [[], [], []], fullReread: false, nothingNew: false, layoutWarning: false, noScale: [] });
    m.getPending.mockResolvedValue({ rows: [[], [], [], []], from: 1, to: 4 });
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(root.textContent).toContain('โหลดใหม่ 3 แถว'));
    expect(root.textContent).toContain('รอส่งออก: 4 แถว (รายการที่ 1–4)');
    const ask = vi.fn(() => false);
    vi.stubGlobal('confirm', ask);
    const got = () => btn(root, 'ได้ไฟล์แล้ว ล้างคิว');
    expect(got().hidden).toBe(true);
    btn(root, 'ส่งออกไฟล์').click();
    await vi.waitFor(() => expect(got().hidden).toBe(false));
    got().click(); // not confirmed
    expect(m.removePending).not.toHaveBeenCalled();
    ask.mockReturnValue(true);
    m.getPending.mockResolvedValue({ rows: [[], [], [], [], []] }); // rows that came after the file was made stay
    got().click();
    await vi.waitFor(() => expect(m.removePending).toHaveBeenCalledWith('AA:BB', [[], [], [], []]));
    vi.unstubAllGlobals();
    expect(m.download.mock.calls[0][0]).toMatch(/^AA-BB_billing_\d{4}-\d\d-\d\d\.json$/);
    expect(m.download.mock.calls[0][1]).not.toContain('secret');
    expect(root.textContent).not.toContain('คำเตือน');
  });

  it('a file says which meter was read, also when another one is connected or none by then', async () => {
    m.readBillingMode.mockResolvedValue({ billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: false, noScale: [], unchecked: true });
    m.getPending.mockResolvedValue(undefined);
    m.read24hVoltage.mockResolvedValue({ rows: [[rd('clock', 0), rd('voltageL1Avg', 230)]], periodSec: 900, unchecked: false });
    for (const [button, later] of [['จดบิล (เร็ว)', { name: 'B', mac: 'BB', type: 1 }], ['แรงดัน 24 ชม.', undefined]] as const) {
      shared.meter = { name: 'M', mac: 'AA:BB', type: 1, descriptor: 'd' } as never;
      btn(root, button).click();
      await vi.waitFor(() => expect(btn(root, 'ส่งออกไฟล์').hidden).toBe(false));
      shared.meter = later as never;
      m.download.mockClear();
      btn(root, 'ส่งออกไฟล์').click();
      await vi.waitFor(() => expect(m.download).toHaveBeenCalled());
      expect(m.download.mock.calls[0][0]).toMatch(/^AA-BB_/);
      expect(m.download.mock.calls[0][1]).toContain('AA:BB');
      expect(m.download.mock.calls[0][1]).not.toContain('"BB"');
    }
    expect(m.download.mock.calls[0][1]).toContain('"M"');
  });

  it('a press while the live poll holds the link waits its turn instead of being dropped', async () => {
    m.readBillingMode.mockResolvedValue({ billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: false, noScale: [] });
    m.getPending.mockResolvedValue(undefined);
    shared.busy = true;
    btn(root, 'จดบิล (เร็ว)').click();
    expect(root.querySelector('.status')!.textContent).toContain('รอ');
    expect(m.readBillingMode).not.toHaveBeenCalled();
    shared.busy = false;
    await vi.waitFor(() => expect(m.readBillingMode).toHaveBeenCalledTimes(1));
  });

  it('a queue with unchecked rows says so on screen and in the file, also after a clean read', async () => {
    m.readBillingMode.mockResolvedValue({ billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: false, unchecked: false, noScale: ['kwhImport'] });
    m.getPending.mockResolvedValue({ rows: [[]], from: 1, to: 1, unchecked: true });
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(btn(root, 'ส่งออกไฟล์').hidden).toBe(false));
    const doubt = [...root.querySelectorAll('p')].find((p) => p.textContent!.includes('ยืนยันไม่ได้'))!;
    expect(doubt.hidden).toBe(false);
    expect(root.textContent).toContain('อ่านตัวคูณจากมิเตอร์ไม่ได้: หน่วยรับไฟ');
    btn(root, 'ส่งออกไฟล์').click();
    await vi.waitFor(() => expect(m.download).toHaveBeenCalled());
    expect(JSON.parse(m.download.mock.calls[0][1]).meta).toMatchObject({ unchecked: true, noScale: ['kwhImport'] });
  });

  it('presses of one quick read while it waits or runs make one read', async () => {
    let end: (v: unknown) => void = () => {};
    m.readBillingMode.mockReturnValue(new Promise((r) => { end = r; }));
    m.getPending.mockResolvedValue(undefined);
    shared.busy = true;
    for (let i = 0; i < 4; i++) btn(root, 'จดบิล (เร็ว)').click();
    shared.busy = false;
    await vi.waitFor(() => expect(m.readBillingMode).toHaveBeenCalledTimes(1));
    btn(root, 'จดบิล (เร็ว)').click();
    end({ billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: false, noScale: [] });
    await vi.waitFor(() => expect(shared.busy).toBe(false));
    await new Promise((r) => setTimeout(r, 250));
    expect(m.readBillingMode).toHaveBeenCalledTimes(1);
  });

  const offList = (name: string) => { shared.meter = { name, mac: '', type: 1, descriptor: 'd', password: 'secret' } as never; };
  const read = { billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: false, noScale: [] };

  it('an off-list meter is told apart by the number in its advertised name, also in the file name and on reset', async () => {
    offList('GK009900000001');
    m.readBillingMode.mockResolvedValue(read);
    m.getPending.mockResolvedValue(undefined);
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(m.readBillingMode).toHaveBeenCalledWith(expect.anything(), 'GK009900000001', 1, expect.any(Function), expect.any(Function)));
    await vi.waitFor(() => expect(btn(root, 'ส่งออกไฟล์').hidden).toBe(false));
    btn(root, 'ส่งออกไฟล์').click();
    await vi.waitFor(() => expect(m.download.mock.calls[0]?.[0]).toMatch(/^GK009900000001_billing_/));
    btn(root, 'อ่านใหม่ทั้งหมด').click();
    await vi.waitFor(() => expect(m.clearProgress).toHaveBeenCalledWith('GK009900000001'));
  });

  it.each(['มิเตอร์นอกรายชื่อ', 'METER-1234567'])('does not start or reset for a meter nothing identifies (%s)', async (name) => {
    offList(name);
    for (const b of ['จดบิล (เร็ว)', 'อ่านใหม่ทั้งหมด']) {
      btn(root, b).click();
      expect(root.querySelector('.status')!.textContent).toMatch(/เก็บครบทุกชุด.*ย้อนหลัง/);
    }
    expect(m.readBillingMode).not.toHaveBeenCalled();
    expect(m.clearProgress).not.toHaveBeenCalled();
    expect(m.removePending).not.toHaveBeenCalled();
  });

  it('จดบิล shows the layout warning when the live layout differs', async () => {
    m.readBillingMode.mockResolvedValue({ billing: [], pq: [], loadAdded: [], fullReread: false, nothingNew: true, layoutWarning: true, noScale: [] });
    m.getPending.mockResolvedValue(undefined);
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(root.textContent).toContain('คำเตือน: คอลัมน์ในมิเตอร์ไม่ตรง'));
  });

  it('แรงดัน 24 ชม. draws rows and exports wide CSV with missing never 0', async () => {
    m.read24hVoltage.mockResolvedValue({ periodSec: 900, rows: [[rd('clock', 1_700_000_000_000), rd('voltageL1', 230)], [rd('clock', null, true), rd('voltageL1', null, true)]] });
    btn(root, 'แรงดัน 24 ชม.').click();
    await vi.waitFor(() => expect(m.drawLoadChart).toHaveBeenCalledTimes(1));
    btn(root, 'ส่งออกไฟล์').click();
    const csv = m.download.mock.calls[0][1] as string;
    expect(csv).toContain('timestamp_bangkok,voltageL1');
    expect(csv).toContain('+07:00,230');
    expect(csv).toContain('missing,missing');
    expect(csv).toContain('periodSec');
  });

  it('the bill is kept as soon as it is read, and stays kept when the load read after it fails', async () => {
    m.readBillingMode.mockImplementation(async (_c, _k, _t, keep) => { await keep({ kind: 'billing', rows: [[0], [0]] }); throw new Error('link lost'); });
    const saved = vi.fn(); shared.saved = saved;
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(root.querySelector('.status')!.textContent).toContain('ไม่สำเร็จ'));
    expect(m.saveRead).toHaveBeenCalledWith(expect.objectContaining({ mac: 'AA:BB', name: 'M', profile: { kind: 'billing', rows: [[0], [0]] } }));
    expect(root.textContent).toContain('เก็บไว้ที่หน้า ย้อนหลัง แล้ว: บิล 2 แถว');
    expect(saved).toHaveBeenCalled();
    m.readBillingMode.mockReset();
  });

  it('a bill that could not be saved can be downloaded, also after pq was saved and the load read failed', async () => {
    m.saveRead.mockRejectedValueOnce(new Error('full'));
    const p = (kind: string) => ({ kind, periodSec: 0, columns: [{ key: 'kwhImport', obis: 'x', unit: 'kWh' }], rows: [[0, 7]] });
    m.readBillingMode.mockImplementation(async (_c, _k, _t, keep) => { await keep(p('billing')); await keep(p('event')); throw new Error('link lost'); });
    btn(root, 'จดบิล (เร็ว)').click();
    await vi.waitFor(() => expect(root.querySelector('.status')!.textContent).toContain('ไม่สำเร็จ'));
    expect(root.textContent).toContain('แล้ว: PQ 1 แถว');
    expect(root.textContent).toContain('บันทึกบิลลงเครื่องไม่ได้ (full)');
    btn(root, 'ดาวน์โหลดบิล (CSV)').click();
    expect(m.download.mock.calls[0][0]).toMatch(/^billing-M-\d{12}-unchecked\.csv$/);
    expect(m.download.mock.calls[0][1]).toContain(',7');
    m.readBillingMode.mockReset();
  });

  it('24 h of voltage is kept too, and a failed save says to export', async () => {
    m.read24hVoltage.mockResolvedValue({ periodSec: 900, unchecked: false, rows: [[rd('clock', 5), rd('voltageL1Avg', 230)]] });
    m.saveRead.mockRejectedValueOnce(new Error('full'));
    btn(root, 'แรงดัน 24 ชม.').click();
    await vi.waitFor(() => expect(root.textContent).toContain('บันทึกแรงดันลงเครื่องไม่ได้ (full) ให้ดาวน์โหลด'));
    expect(m.saveRead.mock.calls[0][0].profile).toMatchObject({ kind: 'load', note: 'แรงดัน 24 ชม.', gapless: true, rows: [[5, 230]] });
    expect(btn(root, 'ส่งออกไฟล์').hidden).toBe(false);
  });

  it('no voltage column shows the error, no chart, link kept', async () => {
    m.read24hVoltage.mockRejectedValue(new Error('no voltage column'));
    btn(root, 'แรงดัน 24 ชม.').click();
    await vi.waitFor(() => expect(root.querySelector('.status')!.textContent).toBe('มิเตอร์นี้ไม่มีคอลัมน์แรงดัน'));
    expect(m.drawLoadChart).not.toHaveBeenCalled();
    expect(shared.end).not.toHaveBeenCalled();
  });

  it('อ่านใหม่ทั้งหมด forgets the marker and keeps the unexported rows', async () => {
    btn(root, 'อ่านใหม่ทั้งหมด').click();
    await vi.waitFor(() => expect(m.clearProgress).toHaveBeenCalledWith('AA:BB'));
    expect(m.removePending).not.toHaveBeenCalled();
  });

  it('อ่านใหม่ทั้งหมด while busy does nothing and says busy', () => {
    shared.busy = true;
    btn(root, 'อ่านใหม่ทั้งหมด').click();
    expect(m.clearProgress).not.toHaveBeenCalled();
    expect(m.removePending).not.toHaveBeenCalled();
    expect(root.querySelector('.status')!.textContent).toContain('กำลังอ่านอยู่');
  });

  it('อ่านใหม่ทั้งหมด reports a storage failure in the status', async () => {
    m.clearProgress.mockRejectedValueOnce(new Error('idb down'));
    btn(root, 'อ่านใหม่ทั้งหมด').click();
    await vi.waitFor(() => expect(root.querySelector('.status')!.textContent).toContain('ล้างไม่สำเร็จ (idb down)'));
  });
});
