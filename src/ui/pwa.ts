import { shared } from './live';

type Register = (on: { onNeedRefresh: () => void; onNeedReload: () => void; onOfflineReady: () => void }) => () => Promise<void>;

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.textContent = text;
  return e;
};

/** Banners for the installed app: a new version waits for a press, and the first offline copy is announced. */
export function watchUpdates(root: HTMLElement, register: Register, reload: () => void = () => location.reload()): void {
  const banner = (text: string, label: string, onclick: () => void) => {
    const box = h('div'), msg = h('span', text);
    box.className = 'banner'; box.setAttribute('role', 'status');
    box.append(msg, Object.assign(h('button', label), { onclick }));
    root.prepend(box);
    return { box, msg };
  };
  const inUse = () => !!shared.client || shared.busy || !!shared.linking; // a reload would cut the read
  let asked = false, swapped = false, news: HTMLElement | undefined, offline = false;
  const offer = () => {
    if (news) return;
    const b = banner('มีรุ่นใหม่', 'อัปเดต', () => {
      if (inUse()) { b.msg.textContent = 'หยุดเชื่อมต่อและรอให้อ่านเสร็จก่อน แล้วกดอัปเดตอีกครั้ง'; return; }
      asked = true;
      if (swapped) { reload(); return; }
      void update();
      setTimeout(() => { if (!inUse()) reload(); }, 3000); // on the very first visit the page is not told of the swap
    });
    news = b.box;
  };
  const update = register({
    onNeedRefresh: offer,
    // The new worker has taken over, maybe because of another tab: reload only for a press here.
    onNeedReload: () => {
      swapped = true;
      if (asked && !inUse()) reload(); else offer();
    },
    onOfflineReady: () => {
      if (offline) return;
      offline = true;
      const b = banner('พร้อมใช้แบบไม่มีเน็ตแล้ว', 'ปิด', () => b.box.remove());
    },
  });
}
