import { clearFrames, exportFrames, frameCount, setCaptureEnabled } from '../debug/capture';
import { download } from '../export/export';
import { mountLive, shared } from './live';
import { mountProfiles } from './profiles';
import { mountHistory } from './history';
import { mountMap } from './map';
import { icon, type IconName } from './icons';

declare const __BUILD__: string; // build time (Thai), from vite.config.ts: tells a cached old version from the current one

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

export function mountApp(root: HTMLElement): void {
  root.replaceChildren();
  const appbar = el('header', 'appbar');
  const sub = el('div', 'sub');
  appbar.append(el('h1', '', 'PEA E-Meter Reader'), sub);
  const main = el('main');
  const nav = el('nav', 'tabbar');
  root.append(appbar, main, nav);
  main.addEventListener('wiped', () => location.reload());

  const hasBt = 'bluetooth' in navigator;
  if (!hasBt) {
    const warn = el('p', '', 'Web Bluetooth ใช้ไม่ได้ในเบราว์เซอร์นี้ — ใช้ Chrome/Edge บน Android หรือ Windows (iPhone ใช้แอป Bluefy)');
    warn.setAttribute('role', 'alert');
    main.append(warn);
  }
  const live = el('section');
  const mapSec = el('section');
  const hist = el('section');
  const stored = el('section');
  main.append(live, mapSec, hist, stored);
  // Without navigator.bluetooth the Connect UI is not mounted; the rest of the shell (map, saved reads) still loads.
  if (hasBt) mountLive(live);
  mountHistory(hist);
  mountProfiles(stored);
  const show = (s: HTMLElement) => { for (const x of [live, mapSec, hist, stored]) x.hidden = x !== s; };
  const showMap = mountMap(mapSec, (p) => {
    if (!shared.pick) return 'เบราว์เซอร์นี้ใช้ Bluetooth ไม่ได้ — ใช้ Chrome บน Android หรือ Windows';
    shared.pick(p.mac, p.serial || p.mac, p.phase);
    selectTab(0);
    return '';
  });

  // debug controls tucked into a disclosure at the bottom of the Live screen
  const adv = el('details', 'adv');
  const cbLabel = el('label');
  const cb = el('input'); cb.type = 'checkbox';
  cb.addEventListener('change', () => setCaptureEnabled(cb.checked));
  cbLabel.append(cb, ' เก็บ raw frames (debug; AARQ มีรหัสผ่าน)');
  const dl = el('button', '', 'ดาวน์โหลด frames (.jsonl)');
  dl.addEventListener('click', () => { if (frameCount()) download('frames.jsonl', exportFrames() + '\n', 'application/x-ndjson'); });
  const clr = el('button', '', 'ล้าง frames');
  clr.addEventListener('click', clearFrames);
  const bench = el('a', '', 'หน้าทดสอบ T1 (จับเวลาอ่านมิเตอร์)');
  bench.href = 'bench.html'; // relative, so it follows the Pages base path
  const benchP = el('p');
  benchP.append(bench);
  adv.append(el('summary', '', 'ขั้นสูง (debug)'), cbLabel, dl, clr, benchP);
  live.append(adv, el('p', 'status', `รุ่น ${__BUILD__} · Icons by IconSaga · iconsaga.com`));

  // Billing/Load/PQ click the profile tab buttons mountProfiles renders (first div of the section), in that order.
  const profileBtns = () => stored.querySelectorAll<HTMLButtonElement>('div > button');
  const tabs: { icon: IconName; label: string; title: string; sec: HTMLElement; profileTab?: number }[] = [
    { icon: 'live', label: 'สด', title: 'อ่านค่าสด', sec: live },
    { icon: 'map', label: 'แผนที่', title: 'แผนที่มิเตอร์', sec: mapSec },
    { icon: 'history', label: 'ย้อนหลัง', title: 'ย้อนหลัง / ไฟล์ SAP', sec: hist },
    { icon: 'bill', label: 'บิล', title: 'บิลย้อนหลัง (Billing)', sec: stored, profileTab: 0 },
    { icon: 'load', label: 'โหลด', title: 'กราฟโหลด (Load profile)', sec: stored, profileTab: 1 },
    { icon: 'alert', label: 'PQ', title: 'เหตุการณ์คุณภาพไฟ (Power Quality)', sec: stored, profileTab: 2 },
  ];
  const selectTab = (i: number): void => {
    const t = tabs[i];
    show(t.sec);
    buttons.forEach((b, j) => {
      const on = tabs[j].sec === t.sec && tabs[j].profileTab === t.profileTab;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    sub.textContent = t.title;
    if (t.sec === mapSec) showMap();
    if (t.profileTab != null) profileBtns()[t.profileTab]?.click();
  };
  const buttons = tabs.map((t, i) => {
    const b = el('button');
    b.append(icon(t.icon), el('span', 'lb', t.label));
    b.addEventListener('click', () => selectTab(i));
    nav.append(b);
    return b;
  });
  selectTab(0);
}
