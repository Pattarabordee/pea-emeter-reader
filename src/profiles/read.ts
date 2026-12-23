import type { DlmsClient } from '../dlms/client';
import { readRowsByEntry } from '../dlms/profile';
import { decodeRow } from './decode';
import type { ColumnSpec, Reading } from './templates';

const CHUNK = 25; // a dropped link repeats at most this many rows
const OVERLAP = 2; // one row is not enough: equal events may stand next to each other
const MAX_MOVED = 5; // rows a full buffer may drop between two requests; a meter that ignores where to start also ends here

/** Reads entries fromEntry..toEntry (1-based, inclusive). Falls back once to a plain attr-2 GET + client-side slice
 *  if the meter rejects by-entry access. `onChunk(rowsSoFar)` runs after each chunk — for progress and partial saves;
 *  the next chunk waits for it, and its failure ends the read.
 *  A full buffer drops its oldest row when a new one comes in, so every entry number moves down by one, also mid-read.
 *  Each request therefore starts at the last rows already read (`after` = those before fromEntry, for the first one);
 *  when others answer there, the numbers have moved and the read follows them. A meter whose answers have no room for
 *  that is read one by one, up to CHUNK rows, kept once the rows before them still stand where they did.
 *  Rows without a clock can't tell: `onUnchecked` is called for them. */
export async function readRange(
  client: DlmsClient, obis: string, cols: ColumnSpec[], fromEntry: number, toEntry: number,
  opts?: { after?: Reading[][]; onUnchecked?: () => void; onFallback?: () => void; onChunk?: (rowsSoFar: number, rows: Reading[][]) => void | Promise<void> },
): Promise<Reading[][]> {
  if (toEntry < fromEntry) return [];
  const out: Reading[][] = [];
  const clockAt = cols.findIndex((c) => c.kind === 'datetime');
  const decode = (rows: Awaited<ReturnType<typeof readRowsByEntry>>) => rows.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cols));
  const one = async (entry: number) => {
    const rows = decode(await readRowsByEntry(client, obis, entry, 1));
    if (rows.length !== 1) throw new Error(`profile: no rows from entry ${entry} of ${toEntry}`);
    return rows[0];
  };
  const same = (x: Reading[][], y: Reading[][]) => JSON.stringify(x) === JSON.stringify(y);
  let last = opts?.after?.slice(-OVERLAP) ?? [], moved = 0, restarts = 0;
  try {
    for (let from = fromEntry; from <= toEntry;) {
      const known = last.length && clockAt >= 0 && last[last.length - 1][clockAt].value != null ? last.slice(-Math.max(1, Math.min(OVERLAP, from - 1))) : [];
      const again = known.length;
      if (last.length && !again) opts?.onUnchecked?.();
      const want = Math.min(CHUNK, toEntry - from + 1) + again;
      let rows = await readRowsByEntry(client, obis, from - again, want);
      if (rows.length > want) { // the meter ignored the range: usable only when it sent the whole buffer
        if (out.length || rows.length < toEntry) throw new Error(`profile: asked for ${want} rows, got ${rows.length}`);
        opts?.onFallback?.();
        rows = rows.slice(from - again - 1, toEntry);
      }
      const page = decode(rows), before = page.splice(0, again);
      let stands = !rows.length || same(before, known.slice(0, before.length));
      if (stands && rows.length && !page.length) {
        for (let e = from; e < from + want - again; e++) page.push(await one(e));
        // equal rows here may be the same row sent again by a meter that ignores where to start
        if (page.some((r, i) => same([r], [i ? page[i - 1] : known[again - 1]]))) opts?.onUnchecked?.();
        for (let i = 0; stands && i < again; i++) stands = same([await one(from - again + i)], [known[i]]);
      }
      if (!stands) {
        const lost = from <= 2; // the last row read is gone from the buffer
        if (++moved > MAX_MOVED || (lost && (opts?.after || ++restarts > MAX_MOVED))) throw new Error('profile: the rows do not go on from the last one read');
        toEntry--;
        if (lost) { out.length = 0; last = []; from = 1; } else from--;
        continue;
      }
      if (!page.length) throw new Error(`profile: no rows from entry ${from} of ${toEntry}`);
      from += page.length; // a meter may cap the rows per answer
      last = [...last, ...page].slice(-OVERLAP);
      moved = 0;
      out.push(...page);
      await opts?.onChunk?.(out.length, out);
    }
    return out;
  } catch (e) {
    // Only a meter access refusal on the first chunk triggers the slow path; anything else (timeouts, desync) propagates.
    if (out.length || !/data-access-result/.test(String((e as Error).message))) throw e;
  }
  opts?.onFallback?.();
  const buf = await client.get(7, obis, 2);
  if (buf.t !== 'array') throw new Error(`profile: buffer of ${obis} is not an array (got ${buf.t})`);
  if (last.length && !same(decode(buf.v.slice(fromEntry - 1 - last.length, fromEntry - 1)), last)) throw new Error('profile: the rows do not go on from the last one read');
  if (buf.v.length < toEntry) { // keep what came, but never call it complete
    const rows = decode(buf.v.slice(fromEntry - 1));
    if (rows.length) await opts?.onChunk?.(rows.length, rows);
    throw new Error(`profile: got ${rows.length} of ${toEntry - fromEntry + 1} rows`);
  }
  return decode(buf.v.slice(fromEntry - 1, toEntry));
}
