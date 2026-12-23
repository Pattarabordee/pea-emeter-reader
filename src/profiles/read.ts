import type { DlmsClient } from '../dlms/client';
import { readRowsByEntry } from '../dlms/profile';
import { decodeRow } from './decode';
import type { ColumnSpec, Reading } from './templates';

const CHUNK = 25; // a dropped link repeats at most this many rows
const MAX_MOVED = 5; // rows a full buffer may drop between two requests; a meter that ignores where to start also ends here

/** Reads entries fromEntry..toEntry (1-based, inclusive). Falls back once to a plain attr-2 GET + client-side slice
 *  if the meter rejects by-entry access. `onChunk(rowsSoFar)` runs after each chunk — for progress and partial saves.
 *  A full buffer drops its oldest row when a new one comes in, so every entry number moves down by one, also mid-read.
 *  Each request therefore starts at the last row already read (`after` = the row before fromEntry, for the first one);
 *  when another row answers there, the numbers have moved and the read follows them. A meter that gives one row per
 *  answer has no room for that: up to CHUNK rows are read one by one, and kept once the row before them still stands
 *  where it did. Rows without a clock can't tell: `onUnchecked` is called before such a request. */
export async function readRange(
  client: DlmsClient, obis: string, cols: ColumnSpec[], fromEntry: number, toEntry: number,
  opts?: { after?: Reading[]; onUnchecked?: () => void; onFallback?: () => void; onChunk?: (rowsSoFar: number, rows: Reading[][]) => void },
): Promise<Reading[][]> {
  if (toEntry < fromEntry) return [];
  const out: Reading[][] = [];
  const clockAt = cols.findIndex((c) => c.kind === 'datetime');
  let last = opts?.after, moved = 0;
  const same = (a: Reading[], b?: Reading[]) => JSON.stringify(a) === JSON.stringify(b);
  try {
    for (let from = fromEntry; from <= toEntry;) {
      const again = last && clockAt >= 0 && last[clockAt].value != null ? 1 : 0;
      if (last && !again) opts?.onUnchecked?.();
      const want = Math.min(CHUNK, toEntry - from + 1) + again;
      let rows = await readRowsByEntry(client, obis, from - again, want);
      if (rows.length > want) { // the meter ignored the range: usable only when it sent the whole buffer
        if (last || rows.length < toEntry) throw new Error(`profile: asked for ${want} rows, got ${rows.length}`);
        rows = rows.slice(fromEntry - 1, toEntry);
      }
      const decode = (rs: typeof rows) => rs.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cols));
      const page = decode(rows);
      let stands = !again || !page.length || same(page.shift()!, last);
      if (stands && again && rows.length === 1) {
        for (let e = from; e < from + want - 1; e++) {
          const one = decode(await readRowsByEntry(client, obis, e, 1));
          if (one.length !== 1) throw new Error(`profile: no rows from entry ${e} of ${toEntry}`);
          page.push(one[0]);
        }
        const [before] = decode(await readRowsByEntry(client, obis, from - 1, 1));
        stands = !!before && same(before, last);
      }
      if (!stands) {
        if (++moved > MAX_MOVED || from <= 2) throw new Error('profile: the rows do not go on from the last one read');
        from--; toEntry--;
        continue;
      }
      if (!page.length) throw new Error(`profile: no rows from entry ${from} of ${toEntry}`);
      from += page.length; // a meter may cap the rows per answer
      last = page[page.length - 1];
      moved = 0;
      out.push(...page);
      opts?.onChunk?.(out.length, out);
    }
    return out;
  } catch (e) {
    // Only a meter access refusal on the first chunk triggers the slow path; anything else (timeouts, desync) propagates.
    if (last || !/data-access-result/.test(String((e as Error).message))) throw e;
  }
  opts?.onFallback?.();
  const buf = await client.get(7, obis, 2);
  if (buf.t !== 'array') throw new Error(`profile: buffer of ${obis} is not an array (got ${buf.t})`);
  const decode = (rows: typeof buf.v) => rows.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cols));
  if (buf.v.length < toEntry) { // keep what came, but never call it complete
    const rows = decode(buf.v.slice(fromEntry - 1));
    if (rows.length) opts?.onChunk?.(rows.length, rows);
    throw new Error(`profile: got ${rows.length} of ${toEntry - fromEntry + 1} rows`);
  }
  return decode(buf.v.slice(fromEntry - 1, toEntry));
}
