// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { watchUpdates } from './pwa';
import { shared } from './live';

let root: HTMLElement;
let sw: { onNeedRefresh: () => void; onNeedReload: () => void; onOfflineReady: () => void };
const update = vi.fn(async () => {}), reload = vi.fn();
const press = (t: string) => [...root.querySelectorAll('button')].find((b) => b.textContent === t)!.click();

beforeEach(() => {
  update.mockClear(); reload.mockClear();
  shared.client = undefined; shared.busy = false;
  root = document.createElement('div');
  watchUpdates(root, (o) => { sw = o; return update; }, reload);
});

describe('installed app', () => {
  it('offers a new version and takes it only when pressed, never while the meter is in use', () => {
    expect(root.textContent).toBe('');
    sw.onNeedRefresh();
    sw.onNeedRefresh();
    expect(root.textContent).toContain('มีรุ่นใหม่');
    expect(root.querySelectorAll('button')).toHaveLength(1);
    shared.client = {} as never; press('อัปเดต');
    shared.client = undefined; shared.busy = true; press('อัปเดต');
    expect(update).not.toHaveBeenCalled();
    expect(root.textContent).toContain('หยุดเชื่อมต่อ');
    shared.busy = false; press('อัปเดต');
    expect(update).toHaveBeenCalledTimes(1);
    sw.onNeedReload();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload by itself when another tab took the new version, or a meter was connected meanwhile', () => {
    sw.onNeedReload();
    expect(reload).not.toHaveBeenCalled();
    shared.client = {} as never; press('อัปเดต');
    expect(reload).not.toHaveBeenCalled();
    shared.client = undefined; press('อัปเดต');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('leaves a connection being set up alone, and reloads on a first visit too, where no swap is reported', () => {
    vi.useFakeTimers();
    sw.onNeedRefresh();
    shared.linking = true; press('อัปเดต');
    expect(update).not.toHaveBeenCalled();
    shared.linking = false; press('อัปเดต');
    vi.advanceTimersByTime(3000);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('says once that it now works offline', () => {
    sw.onOfflineReady();
    sw.onOfflineReady();
    expect(root.textContent!.match(/พร้อมใช้แบบไม่มีเน็ตแล้ว/g)).toHaveLength(1);
    press('ปิด');
    expect(root.textContent).toBe('');
  });
});
