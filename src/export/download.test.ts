// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { download } from './export';

const ANDROID = 'Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile', IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile';
const setup = (userAgent: string, more: object = {}) => vi.stubGlobal('navigator', { userAgent, maxTouchPoints: 5, ...more });
const bar = () => document.querySelector('.filebar')!;
const button = (t: string) => [...bar().querySelectorAll('button')].find((b) => b.textContent === t);
let clicked: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  document.body.replaceChildren();
  Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() });
  clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('download', () => {
  it('saves the file and says so, one bar at a time', () => {
    setup(ANDROID, { canShare: () => true }); // Chrome says so for every file, then refuses CSV and JSON
    download('a.csv', 'x', 'text/csv');
    download('b.csv', 'x', 'text/csv');
    expect(clicked).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('.filebar')).toHaveLength(1);
    expect(bar().textContent).toContain('สั่งดาวน์โหลดแล้ว: b.csv');
    expect(button('บันทึกไฟล์')).toBeUndefined();
    expect(bar().querySelectorAll('button')).toHaveLength(1);
    button('ปิด')!.click();
    expect(document.querySelector('.filebar')).toBeNull();
  });

  it('on iPhone saves through the share sheet, with the same content, and follows no link', async () => {
    const share = vi.fn(async (_: ShareData) => {});
    setup(IPHONE, { canShare: () => true, share });
    download('a.json', '{"ก":1}', 'application/json');
    expect(clicked).not.toHaveBeenCalled();
    expect(bar().textContent).toContain('ยังไม่ได้บันทึก: a.json');
    button('บันทึกไฟล์')!.click();
    await vi.waitFor(() => expect(bar().textContent).toContain('ส่งไฟล์ออกแล้ว'));
    const f = share.mock.calls[0][0].files![0];
    expect([f.name, f.size]).toEqual(['a.json', new TextEncoder().encode('{"ก":1}').length]);
  });

  it('a closed share sheet is not called saved; a failed one is said', async () => {
    const writeText = vi.fn(async () => {}), share = vi.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AbortError' })).mockRejectedValueOnce(new Error('denied'));
    setup(IPHONE, { canShare: () => true, share, clipboard: { writeText } });
    download('a.csv', 'x', 'text/csv');
    button('บันทึกไฟล์')!.click();
    await new Promise((r) => setTimeout(r));
    expect(bar().textContent).toContain('ยังไม่ได้บันทึก: a.csv กด');
    button('บันทึกไฟล์')!.click();
    await vi.waitFor(() => expect(bar().textContent).toContain('(denied) อย่าเพิ่งปิดหน้านี้'));
    button('คัดลอกข้อมูล')!.click(); // another way out
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('x'));
  });

  it('a double tap shares once', async () => {
    let done = () => {};
    const share = vi.fn(() => new Promise<void>((r) => { done = r; }));
    setup(IPHONE, { canShare: () => true, share });
    download('a.csv', 'x', 'text/csv');
    const b = button('บันทึกไฟล์')!;
    b.click(); b.click();
    expect(share).toHaveBeenCalledTimes(1);
    done();
    await vi.waitFor(() => expect(b.disabled).toBe(false));
    expect(bar().textContent).toContain('ส่งไฟล์ออกแล้ว');
  });

  it('on an iPhone app that cannot share files, the data can be copied', async () => {
    const writeText = vi.fn(async () => {});
    setup(IPHONE, { clipboard: { writeText } });
    download('a.csv', 'data', 'text/csv');
    button('คัดลอกข้อมูล')!.click();
    await vi.waitFor(() => expect(bar().textContent).toContain('คัดลอกแล้ว'));
    expect(writeText).toHaveBeenCalledWith('data');
  });
});
