// Icons by IconSaga · iconsaga.com (IconSaga License 1.0, https://iconsaga.com/license)
// Part of this app only: to use an icon elsewhere, get it from iconsaga.com.
const ICONS = {
  live: '<path d="M14 3Q14.5 2.5 14.5 3.5L13 10.5H18.5Q19.5 10.5 19 11L10 21Q9.5 21.5 9.5 20.5L11 13.5H5.5Q4.5 13.5 5 13Z"/>', // lightning-bolt
  map: '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.4"/>', // location-pin
  history: '<circle cx="11" cy="8" r="4.5"/><path d="M14.3 11.3 18 15"/><path d="M3 17h9"/><path d="M6 21h11"/>', // search-history
  bill: '<path d="M8 2.5h8q1.5 0 1.5 1.5v17.5L14.75 19.5 12 21.5 9.25 19.5 6.5 21.5V4q0-1.5 1.5-1.5z"/><path d="M9.5 8h5M9.5 12h5"/>', // receipt
  load: '<path d="M4 4v15a1 1 0 0 0 1 1h15"/><path d="M7.5 15.5l3.5-4 3 2.5 5-6"/>', // line-chart
  alert: '<path d="M10.3 4.2a2 2 0 0 1 3.4 0l7.4 12.8a2 2 0 0 1-1.7 3H4.6a2 2 0 0 1-1.7-3z"/><path d="M12 9.5v4M12 16.8h.01"/>', // warning
  current: '<path d="M11 8L17 2.5"/><path d="M13 2.6A4.5 4.5 0 0 0 9 10.35L10 12"/><path d="M16.4 8A4.5 4.5 0 0 1 15 10.35L14 12"/><rect x="7" y="12" width="10" height="9" rx="2"/><rect x="10" y="15" width="4" height="3" rx="0.6"/>', // clamp-ammeter
  power: '<path d="M3 18v-3a9 9 0 0 1 18 0v3z"/><path d="M12 15l4-5"/><circle cx="19" cy="6.5" r="1" fill="currentColor" stroke="none"/>', // kpi-gauge
  voltage: '<path d="M8 12H5a3 3 0 0 0-3 3v3M16 9h6M16 15h6"/><rect x="8" y="6" width="8" height="12" rx="2"/>', // electrical-plug
};
export type IconName = keyof typeof ICONS;

/** Decorative: the text beside it carries the meaning. */
export function icon(name: IconName): SVGSVGElement {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', class: 'ic', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) s.setAttribute(k, v);
  s.innerHTML = ICONS[name]; // constant markup from this file
  return s;
}
