import type { DlmsClient } from '../dlms/client';
import { getEntriesInUse } from '../dlms/profile';
import { appendPending, getProgress, rescalePending, setProgress } from '../store/db';
import { asProfile, scaledColumns, type ProfileData } from './history';
import { readRange } from './read';
import { billingTemplate, eventTemplate, loadTemplate, type ColumnSpec, type Reading } from './templates';

const BILLING = '1.0.98.1.0.255';
const LOAD = '1.0.99.1.0.255';
const PQ = '0.0.99.98.0.255';

const full = async (client: DlmsClient, obis: string, cols: ColumnSpec[], onUnchecked: () => void) =>
  readRange(client, obis, cols, 1, await getEntriesInUse(client, obis), { onUnchecked });

/** Mode A: Billing + PQ are snapshots re-read in full; Load is read as a delta since the stored marker.
 *  `keep` gets each snapshot as soon as it is read: the load read after them takes longest and may lose the link. */
export async function readBillingMode(client: DlmsClient, mac: string /* meterKey */, type: 1 | 3, keep: (p: ProfileData) => Promise<void> = async () => {}): Promise<{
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
  let from = 1, fullReread = false, nothingNew = false, after: Reading[][] | undefined;
  if (p) {
    const [row] = p.lastEntry <= E ? await readRange(client, LOAD, cols, p.lastEntry, p.lastEntry) : [];
    if (!row || row[0].value !== p.lastClock) fullReread = true;
    else if (E === p.lastEntry) nothingNew = true;
    else { from = p.lastEntry + 1; after = [row]; }
  }
  let loadUnchecked = false;
  const loadAdded = nothingNew ? [] : await readRange(client, LOAD, cols, from, E, { after, onUnchecked: () => { loadUnchecked = true; } });
  if (loadAdded.length) {
    await appendPending(mac, loadAdded, { from, to: E, unchecked: loadUnchecked });
    const lastClock = loadAdded[loadAdded.length - 1][0].value;
    // an unreadable clock can't anchor the next delta check, so leave the marker alone and re-read next visit
    if (lastClock !== null) await setProgress(mac, { lastEntry: E, lastClock });
  }
  return { billing, pq, loadAdded, fullReread, nothingNew, layoutWarning, unchecked: unchecked || loadUnchecked,
    noScale: [...new Set([...vb.noScale, ...vp.noScale, ...vl.noScale])] };
}
