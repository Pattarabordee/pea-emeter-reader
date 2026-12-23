import type { DlmsClient } from '../dlms/client';
import { getEntriesInUse } from '../dlms/profile';
import { appendPending, content, finishPending, getProgress, moveEntries, rescalePending, setProgress, type Progress } from '../store/db';
import { asProfile, scaledColumns, TAIL, type ProfileData } from './history';
import { readRange } from './read';
import { billingTemplate, eventTemplate, loadTemplate, type ColumnSpec, type Reading } from './templates';

const BILLING = '1.0.98.1.0.255';
const LOAD = '1.0.99.1.0.255';
const SAVE_MS = 5000; // each save rewrites the whole queue
const PQ = '0.0.99.98.0.255';

const full = async (client: DlmsClient, obis: string, cols: ColumnSpec[], onUnchecked: () => void) =>
  readRange(client, obis, cols, 1, await getEntriesInUse(client, obis), { onUnchecked });

/** The marked row's entry now, or undefined. A full buffer moves every row down as new ones come in, so when the row
 *  is not where it was, look for its clock below (rows stand in time order; where a clock set back breaks that, nothing fits and all is read again).
 *  A clock can come again, so the rows before it must be the same too. */
async function findMarker(client: DlmsClient, cols: ColumnSpec[], p: Progress): Promise<{ entry: number; row: Reading[] } | undefined> {
  let whole = false; // each look costs this meter its whole buffer
  const at = async (entry: number) => (await readRange(client, LOAD, cols, entry, entry, { onFallback: () => { whole = true; } }))[0];
  for (let lo = 1, hi = p.lastEntry, entry = hi; lo <= hi; entry = (lo + hi) >> 1) {
    const row = await at(entry), clock = row?.[0].value;
    if (clock === p.lastClock) {
      const n = p.tail?.length ?? 0;
      if (n > entry) return undefined; // the meter has dropped some of them
      const stand = n ? await readRange(client, LOAD, cols, entry - n + 1, entry) : [];
      return stand.every((r, i) => content(r) === p.tail![i]) ? { entry, row } : undefined;
    }
    if (clock == null || !p.tail || whole) return undefined;
    if (clock > p.lastClock) hi = entry - 1; else lo = entry + 1;
  }
  return undefined;
}

/** Mode A: Billing + PQ are snapshots re-read in full; Load is read as a delta since the stored marker.
 *  `keep` gets each snapshot as soon as it is read: the load read after them takes longest and may lose the link.
 *  Its rows are queued and the marker moved while it is read, so the next call goes on where this one was cut off. */
export async function readBillingMode(client: DlmsClient, mac: string /* meterKey */, type: 1 | 3, keep: (p: ProfileData) => Promise<void> = async () => {},
  onLoad: (saved: number, total: number) => void = () => {}): Promise<{
  billing: Reading[][]; pq: Reading[][]; loadAdded: Reading[][]; fullReread: boolean; nothingNew: boolean; layoutWarning: boolean; unchecked: boolean; noScale: string[];
}> {
  let unchecked = false;
  const vb = await scaledColumns(client, BILLING, billingTemplate(type));
  const vp = await scaledColumns(client, PQ, eventTemplate(type));
  const vl = await scaledColumns(client, LOAD, loadTemplate(type));
  const layoutWarning = !vb.ok || !vp.ok || !vl.ok; // same rule as the legacy tabs
  const snapshot = async (kind: 'billing' | 'event', obis: string, v: typeof vb) => {
    let doubt = false;
    const rows = await full(client, obis, v.columns, () => { doubt = unchecked = true; });
    if (rows.length) await keep(asProfile(kind, rows, { unchecked: doubt, noScale: v.noScale }));
    return rows;
  };
  const billing = await snapshot('billing', BILLING, vb);
  const pq = await snapshot('event', PQ, vp);
  const cols = vl.columns;
  await rescalePending(mac, cols.filter((c) => c.kind !== 'datetime' && !vl.noScale.includes(c.key)));
  const E = await getEntriesInUse(client, LOAD);
  const p = await getProgress(mac);
  let from = 1, before: string[] = [], fullReread = false, nothingNew = false, after: Reading[][] | undefined;
  if (p) {
    const found = p.lastEntry <= E ? await findMarker(client, cols, p) : undefined;
    if (found && found.entry < p.lastEntry) await moveEntries(mac, p, p.lastEntry - found.entry);
    if (!found) fullReread = true;
    else if (E === found.entry) nothingNew = true;
    else { from = found.entry + 1; after = [found.row]; before = p.tail ?? []; }
  }
  let loadUnchecked = false;
  let saved = 0, newest: Reading[] | undefined;
  let got: Reading[][] = [], savedAt = 0;
  const save = async (rows: Reading[][]) => {
    if (saved && rows[saved - 1] !== newest) saved = 0; // the read has started over
    if (rows.length <= saved) return;
    const to = from + rows.length - 1, last = rows[rows.length - 1];
    await appendPending(mac, rows.slice(saved), { from: from + saved, to, unchecked: loadUnchecked });
    saved = rows.length; newest = last; savedAt = Date.now();
    // an unreadable clock can't anchor the next delta check, so leave the marker alone and re-read next visit
    if (last[0].value !== null) await setProgress(mac, { lastEntry: to, lastClock: last[0].value, tail: [...before, ...rows.slice(-TAIL).map(content)].slice(-TAIL) });
    onLoad(saved, E - from + 1);
  };
  const loadAdded = nothingNew ? [] : await readRange(client, LOAD, cols, from, E, { after, onUnchecked: () => { loadUnchecked = true; }, onChunk: (_, rows) => {
    got = rows;
    return Date.now() - savedAt >= SAVE_MS ? save(rows) : undefined;
  } }).catch(async (e) => { await save(got).catch(() => {}); throw e; });
  await save(loadAdded); // a meter that refuses by-entry reads sends all rows at once, without a chunk
  await finishPending(mac);
  return { billing, pq, loadAdded, fullReread, nothingNew, layoutWarning, unchecked: unchecked || loadUnchecked,
    noScale: [...new Set([...vb.noScale, ...vp.noScale, ...vl.noScale])] };
}
