import type { DlmsClient } from '../dlms/client';
import { readRowsByEntry } from '../dlms/profile';
import { decodeRow } from './decode';
import type { ColumnSpec, Reading } from './templates';

const CHUNK = 25; // a dropped link repeats at most this many rows

/** Reads entries fromEntry..toEntry (1-based, inclusive). Falls back once to a plain attr-2 GET + client-side slice
 *  if the meter rejects by-entry access. `onChunk(rowsSoFar)` runs after each chunk — for progress and partial saves. */
export async function readRange(
  client: DlmsClient, obis: string, cols: ColumnSpec[], fromEntry: number, toEntry: number,
  opts?: { onFallback?: () => void; onChunk?: (rowsSoFar: number, rows: Reading[][]) => void },
): Promise<Reading[][]> {
  if (toEntry < fromEntry) return [];
  const out: Reading[][] = [];
  try {
    for (let from = fromEntry; from <= toEntry;) {
      const want = Math.min(CHUNK, toEntry - from + 1);
      let rows = await readRowsByEntry(client, obis, from, want);
      if (rows.length > want) { // the meter ignored the range: usable only when it sent the whole buffer
        if (out.length || rows.length < toEntry) throw new Error(`profile: asked for ${want} rows, got ${rows.length}`);
        rows = rows.slice(fromEntry - 1, toEntry);
      }
      if (!rows.length) throw new Error(`profile: no rows from entry ${from} of ${toEntry}`);
      from += rows.length; // a meter may cap the rows per answer
      for (const r of rows) out.push(decodeRow(r.t === 'structure' ? r.v : [], cols));
      opts?.onChunk?.(out.length, out);
    }
    return out;
  } catch (e) {
    // Only a meter access refusal on the first chunk triggers the slow path; anything else (timeouts, desync) propagates.
    if (out.length > 0 || !/data-access-result/.test(String((e as Error).message))) throw e;
  }
  opts?.onFallback?.();
  const buf = await client.get(7, obis, 2);
  if (buf.t !== 'array') throw new Error(`profile: buffer of ${obis} is not an array (got ${buf.t})`);
  const decode = (rows: typeof buf.v) => rows.map((r) => decodeRow(r.t === 'structure' ? r.v : [], cols));
  if (buf.v.length < toEntry) { // keep what came, but never call it complete
    if (buf.v.length) opts?.onChunk?.(buf.v.length, decode(buf.v));
    throw new Error(`profile: got ${buf.v.length} of ${toEntry} rows`);
  }
  return decode(buf.v.slice(fromEntry - 1, toEntry));
}
