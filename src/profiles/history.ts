import type { DlmsClient } from '../dlms/client';
import { getCaptureObjects, getCapturePeriod, getEntriesInUse, readRowsByEntry } from '../dlms/profile';
import { decodeRow } from './decode';
import { readRange } from './read';
import { billingTemplate, eventTemplate, loadTemplate, verifyCapture, type ColumnSpec, type Reading } from './templates';

// Whole-profile reads with each column scaled by the meter's own scaler_unit. Shared by the web app and the laptop tool.
export const PROFILES = {
  billing: { obis: '1.0.98.1.0.255', template: billingTemplate },
  event: { obis: '0.0.99.98.0.255', template: eventTemplate },
  load: { obis: '1.0.99.1.0.255', template: loadTemplate },
} as const;
export type ProfileKind = keyof typeof PROFILES | 'log'; // 'log' = any other ProfileGeneric in the object list
const UNITS: Record<number, string> = { 27: 'W', 28: 'VA', 29: 'var', 30: 'Wh', 31: 'VAh', 32: 'varh', 33: 'A', 35: 'V', 44: 'Hz', 255: '' };

export type ProfileColumn = { key: string; obis: string; unit: string; scaler: number };
export type ProfileData = {
  kind: ProfileKind | 'live'; note?: string; result?: string; // result = what the app concluded from it, as shown then
  obis: string; error?: string; periodSec: number; entries: number;
  columns: ProfileColumn[]; rows: (number | null)[][]; // rows[i][0] = epoch ms, then one cell per column
  noScale?: string[]; // keys of columns whose scale the meter would not give: their values are raw
  gapless?: true; // every request was checked against the rows before it. Limit: of a run of equal rows, some may still be missing
};

/** scaler_unit of a captured register: class 3/4 attr 3, class 5 (demand register) attr 4. Null when unreadable. */
export async function scalerUnitOf(client: DlmsClient, classId: number, obis: string): Promise<{ scaler: number; unit: string } | null> {
  const attr = classId === 3 || classId === 4 ? 3 : classId === 5 ? 4 : 0;
  if (!attr) return null;
  try {
    const d = await client.get(classId, obis, attr);
    if (d.t !== 'structure' || d.v.length < 2) return null;
    const [s, u] = d.v;
    if (!('v' in s) || typeof s.v !== 'number' || u.t !== 'enum') return null;
    return { scaler: s.v, unit: UNITS[u.v] ?? '' };
  } catch (e) {
    if (client.lost) throw e; // a dead link is not "no scaler"
    return null;
  }
}

/** A profile's columns as this meter captures them, each scaled as the meter declares. ok = the layout is the template's.
 *  noScale = keys of registers whose scale could not be read: raw values, with no unit claimed for them. */
export async function scaledColumns(client: DlmsClient, obis: string, template: ColumnSpec[]): Promise<{ ok: boolean; columns: ColumnSpec[]; noScale: string[] }> {
  const objects = await getCaptureObjects(client, obis);
  const { ok, columns } = verifyCapture(template, objects), cols = [...columns], noScale: string[] = [];
  for (const [i, c] of cols.entries()) {
    if (c.kind === 'datetime') continue;
    // Voltage registers (1.0.{12,32,52,72}.x) are x0.01 on PEA meters whatever the meter declares (field: logs
    // showed 2129 V for 212.9 V with the meter's own scaler). Force -2 V; other columns take their scaler_unit.
    if (/^1\.\d+\.(12|32|52|72)\.\d+\.\d+\.255$/.test(c.obis)) { cols[i] = { ...c, scaler: -2, unit: 'V' }; continue; }
    const su = await scalerUnitOf(client, objects[i]?.classId ?? 0, c.obis);
    if (su && (su.unit || !c.unit)) cols[i] = { ...c, scaler: su.scaler, unit: su.unit };
    else if (c.unit || [3, 4, 5].includes(objects[i]?.classId)) { cols[i] = { ...c, scaler: 0, unit: '' }; noScale.push(c.key); }
  }
  return { ok, columns: cols, noScale };
}

/** Rows read by the quick modes, in the shape the saved reads use. */
export function asProfile(kind: ProfileKind, rows: Reading[][], o: { unchecked: boolean; noScale?: string[]; periodSec?: number; note?: string }): ProfileData {
  const at = rows[0]?.findIndex((r) => r.key === 'clock') ?? -1, rest = (r: Reading[]) => r.filter((_, i) => i !== at);
  return {
    kind, obis: kind === 'log' ? '' : PROFILES[kind].obis, periodSec: o.periodSec ?? 0, entries: rows.length,
    columns: rest(rows[0] ?? []).map((r) => ({ key: r.key, obis: r.obis, unit: r.unit, scaler: r.scaler })),
    rows: rows.map((r) => [at < 0 ? null : r[at].value, ...rest(r).map((x) => x.value)]),
    ...(o.note && { note: o.note }), ...(o.noScale?.length && { noScale: o.noScale }), ...(!o.unchecked && { gapless: true as const }),
  };
}

/** Rows per day of the load profile (capture period; 15 min when unreadable). */
export async function loadRowsPerDay(client: DlmsClient): Promise<number> {
  const period = await getCapturePeriod(client, PROFILES.load.obis).catch((e) => { if (client.lost) throw e; return 900; });
  return Math.ceil(86400 / (Number.isFinite(period) && period > 0 ? period : 900));
}

/** Where a cut-off read goes on. Entry numbers move when a full buffer drops its oldest rows, so the place is found by
 *  content: the first wanted row must be among the saved ones, and the last saved row must stand as many entries later
 *  as it does in the saved read. Only gapless reads qualify: a hole would make that count wrong. Equal events, also in
 *  pairs, can come again later, so the last TAIL saved rows are compared; with fewer than that still in the meter, reading again costs little. */
export const TAIL = 25;
async function resumePoint(partials: ProfileData[], from: number, entries: number,
  read: (entry: number, count: number) => Promise<{ read: Reading[]; cells: ProfileData['rows'][0] }[]>) {
  const [first] = await read(from, 1), text = JSON.stringify(first?.cells);
  if (first?.cells[0] == null) return undefined; // no clock: nothing to recognise a row by
  for (const { rows, gapless } of partials) {
    const at = rows.findIndex((r) => JSON.stringify(r) === text);
    const last = from + rows.length - 1 - at;
    if (!gapless || at < 0 || rows.slice(at + 1).some((r) => JSON.stringify(r) === text)) continue;
    if (last - from + 1 < TAIL || last > entries || rows[rows.length - 1][0] == null) continue;
    const tail = await read(last - TAIL + 1, TAIL);
    if (JSON.stringify(tail.map((r) => r.cells)) === JSON.stringify(rows.slice(-TAIL))) return { rows, next: last + 1, after: tail.map((r) => r.read) };
  }
  return undefined;
}

/** One profile: capture objects, per-column scaler_unit, then entries (the last `maxEntries`, or all when null).
 *  Never throws: a failure is returned as `error`, and the rows read before it are kept. `onRows` gets the
 *  same object after every chunk, so a caller that gives up (timeout) still has the partial read.
 *  `partials` = earlier reads of this meter that were cut off: the first one that fits is continued, not read again;
 *  its row objects are then the start of the result's `rows`. */
export async function readProfile(client: DlmsClient, kind: ProfileKind, type: 1 | 3, maxEntries: number | null, logObis = '',
  onRows?: (n: number, total: number, partial: ProfileData) => void, partials: ProfileData[] = []): Promise<ProfileData> {
  // A 'log' has no template: verifyCapture derives its columns from the meter's own capture_objects.
  const { obis, template } = kind === 'log' ? { obis: logObis, template: (): ColumnSpec[] => [] } : PROFILES[kind];
  const out: ProfileData = { kind, obis, periodSec: 0, entries: 0, columns: [], rows: [], gapless: true };
  try {
    out.periodSec = await getCapturePeriod(client, obis).catch((e) => { if (client.lost) throw e; return 0; });
    const { columns: cols, noScale } = await scaledColumns(client, obis, template(type));
    if (noScale.length) out.noScale = noScale;
    const clockAt = cols.findIndex((c) => c.kind === 'datetime');
    out.columns = cols.filter((_, i) => i !== clockAt).map((c) => ({ key: c.key, obis: c.obis, unit: c.unit, scaler: c.scaler }));
    const shape = (rows: Reading[][]) => rows.map((r) => [clockAt >= 0 ? r[clockAt].value : null, ...r.filter((_, i) => i !== clockAt).map((x) => x.value)]);
    out.entries = await getEntriesInUse(client, obis);
    const from = maxEntries == null ? 1 : Math.max(1, out.entries - maxEntries + 1);
    if (out.entries) {
      const fits = partials.filter((p) => p.obis === obis && JSON.stringify(p.columns) === JSON.stringify(out.columns));
      const some = async (entry: number, count: number) => {
        const got: Reading[][] = [];
        while (got.length < count) { // a meter may cap the rows per answer
          const rows = await readRowsByEntry(client, obis, entry + got.length, count - got.length);
          if (!rows.length || rows.length > count - got.length) return [];
          got.push(...rows.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cols)));
        }
        return got.map((read) => ({ read, cells: shape([read])[0] }));
      };
      const had = fits.length ? await resumePoint(fits, from, out.entries, some).catch((e) => { if (client.lost) throw e; return undefined; }) : undefined;
      const kept = had?.rows ?? [], start = had?.next ?? from, want = kept.length + out.entries - start + 1;
      out.rows = kept;
      if (had) onRows?.(kept.length, want, out);
      const rows = await readRange(client, obis, cols, start, out.entries, {
        after: had?.after,
        onUnchecked: () => { delete out.gapless; },
        onChunk: (n, soFar) => { out.rows = [...kept, ...shape(soFar)]; onRows?.(kept.length + n, want, out); },
      });
      out.rows = [...kept, ...shape(rows)];
    }
  } catch (e) {
    out.error = (e as Error).message;
  }
  return out;
}
