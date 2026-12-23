import { openDB } from 'idb';
import { scaled } from '../profiles/decode';
import { isGuess, type ColumnSpec, type Reading } from '../profiles/templates';
import type { ProfileData } from '../profiles/history';
import type { Place } from './places';
import type { MeterEntry } from './meterList';

// DB "emeter": store `meters` (key mac; includes the imported password) and
// store `passwords` (key mac -> user override). getPassword prefers the override.
// v2 adds `loadProgress` (mac -> Progress) and `pending` (mac -> PendingRec).
// v3 adds `history` (auto id -> SavedRead): every history read, kept so nothing read in the field is lost.
// v4 adds `places` (mac -> Place): meter positions from the GIS file, for the map.
const db = () =>
  openDB('emeter', 4, {
    upgrade(d, oldVersion) {
      if (oldVersion < 1) {
        d.createObjectStore('meters', { keyPath: 'mac' });
        d.createObjectStore('passwords');
      }
      if (oldVersion < 2) {
        d.createObjectStore('loadProgress');
        d.createObjectStore('pending');
      }
      if (oldVersion < 3) d.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
      if (oldVersion < 4) d.createObjectStore('places', { keyPath: 'mac' });
    },
  });

/** Replaces all stored positions (a new GIS file is the whole list). */
export async function savePlaces(places: Place[]): Promise<void> {
  const tx = (await db()).transaction('places', 'readwrite');
  await tx.store.clear();
  await Promise.all([...places.map((p) => tx.store.put(p)), tx.done]);
}

export async function listPlaces(): Promise<Place[]> {
  return (await db()).getAll('places');
}

export type SavedRead = { id?: number; at: number; mac: string; name: string; profile: ProfileData };

export async function saveRead(r: SavedRead): Promise<number> {
  return (await (await db()).put('history', r)) as number;
}

/** Newest first. */
export async function listReads(): Promise<SavedRead[]> {
  const all = (await (await db()).getAll('history')) as SavedRead[];
  return all.reverse().map((r) => {
    const p = r.profile, guessed = p.kind === 'live' ? [] : p.columns.filter((c) => isGuess(c.unit)).map((c) => c.key);
    return guessed.length ? { ...r, profile: { ...p, columns: p.columns.map((c) => (isGuess(c.unit) ? { ...c, unit: '' } : c)), noScale: [...(p.noScale ?? []), ...guessed] } } : r;
  });
}

export async function deleteRead(id: number): Promise<void> {
  await (await db()).delete('history', id);
}

/** `tail` = contents of the last rows up to lastEntry, to know the place again when a full buffer has moved it or a clock
 *  set back has repeated a row (absent in older versions). */
export type Progress = { lastEntry: number; lastClock: number; tail?: string[] };
// Rows tagged with their entry index so overlapping appends replace by index.
// `older` holds unexported rows from before the last read from entry 1: their entry numbers are no longer the buffer's.
// `redo` = a read from entry 1 has begun and not ended: `older` may hold rows it has yet to reach. `joined` = its first
// row was in the queue, so nothing is missing before it.
type PendingRec = { entries: [number, Reading[]][]; older?: Reading[][]; unchecked?: boolean; redo?: { joined: boolean } };

const doubtful = (q: PendingRec) => !!q.unchecked || !q.older; // versions without `older` did not check
const byEntry = (e: PendingRec['entries']) => [...e].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
/** A queued row without the units that older versions guessed. */
const honest = (row: Reading[]) => row.map((r) => (isGuess(r.unit) ? { ...r, unit: '' } : r));
export const content = (row: Reading[]) => JSON.stringify(row.map((r) => [r.key, r.raw]));

export async function getProgress(mac: string): Promise<Progress | undefined> {
  return (await db()).get('loadProgress', mac);
}

export async function setProgress(mac: string, p: Progress): Promise<void> {
  await (await db()).put('loadProgress', p, mac);
}

export async function clearProgress(mac: string): Promise<void> {
  await (await db()).delete('loadProgress', mac);
}

const clockOf = (r: Reading[]) => r[0]?.value ?? null;
const byClock = (rows: Reading[][]) => (rows.every((r) => clockOf(r) !== null) ? [...rows].sort((a, b) => clockOf(a)! - clockOf(b)!) : rows);

export async function appendPending(mac: string, rows: Reading[][], meta: { from: number; to: number; unchecked?: boolean }): Promise<void> {
  const tx = (await db()).transaction('pending', 'readwrite');
  const cur: PendingRec | undefined = await tx.store.get(mac);
  let older = cur?.older ?? [], entries = cur?.entries ?? [];
  let hole = false, redo = cur?.redo;
  if (meta.from > 1 && older.length) { // maybe the rest of a read from the start: a row is held once. Outside one, one without a clock could be another row
    const held = new Set(rows.filter((r) => redo || r[0]?.raw != null).map(content));
    older = older.filter((r) => !held.has(content(r)));
  }
  if (meta.from === 1) {
    // Read from the start: it replaces the queue, except rows the meter no longer holds.
    const held = new Set(rows.map(content));
    const queued = [...older, ...byEntry(entries)], first = rows.find((r) => clockOf(r) !== null) ?? rows[0], start = first && clockOf(first);
    const run = redo && entries.length ? byEntry(entries) : queued; // the rows known to follow each other
    const joined = !run.length || run.some((r) => content(r) === content(first));
    older = byClock(queued.filter((r) => !held.has(content(r))));
    // The queue does not reach the oldest row the meter still holds: it may have overwritten rows in between.
    // A queue that is all later is no hole; finishPending tells once the read has passed it.
    hole = !joined && !(start != null && run.every((r) => clockOf(r) !== null && clockOf(r)! >= start));
    redo = { joined: joined && (redo?.joined ?? true) };
    entries = [];
  }
  // Once unchecked, the queue stays so until those rows are gone.
  const kept = entries.length + older.length > 0, unchecked = !!meta.unchecked || hole || (kept && doubtful(cur!));
  const byIdx = new Map(entries);
  rows.forEach((row, i) => byIdx.set(meta.from + i, row));
  await Promise.all([tx.store.put({ entries: [...byIdx], older, unchecked, redo }, mac), tx.done]);
}

/** The load read has reached the end of the meter's buffer. */
export async function finishPending(mac: string): Promise<void> {
  const tx = (await db()).transaction('pending', 'readwrite');
  const cur: PendingRec | undefined = await tx.store.get(mac);
  // queued rows the meter no longer holds, and nothing that ties them to those it does
  if (cur?.redo) void tx.store.put({ ...cur, redo: undefined, unchecked: doubtful(cur) || (!cur.redo.joined && !!cur.older?.length) }, mac);
  await tx.done;
}

/** A full buffer has dropped its `by` oldest rows: the marker and the queued rows get the numbers they have now. */
export async function moveEntries(mac: string, p: Progress, by: number): Promise<void> {
  const tx = (await db()).transaction(['pending', 'loadProgress'], 'readwrite');
  const cur: PendingRec | undefined = await tx.objectStore('pending').get(mac);
  if (cur) {
    const moved = cur.entries.map(([n, r]): [number, Reading[]] => [n - by, r]);
    void tx.objectStore('pending').put({ ...cur, unchecked: doubtful(cur), older: byClock([...(cur.older ?? []), ...byEntry(moved.filter(([n]) => n < 1))]), entries: moved.filter(([n]) => n >= 1) }, mac);
  }
  void tx.objectStore('loadProgress').put({ ...p, lastEntry: p.lastEntry - by }, mac);
  await tx.done;
}

/** `from`/`to` are the entry numbers of the last read; older rows come first and have none. */
export async function getPending(mac: string): Promise<{ rows: Reading[][]; from?: number; to?: number; unchecked: boolean } | undefined> {
  const cur: PendingRec | undefined = await (await db()).get('pending', mac);
  const rows = [...(cur?.older ?? []), ...byEntry(cur?.entries ?? [])].map(honest);
  if (!rows.length) return undefined;
  const nums = cur!.entries.map((e) => e[0]);
  const unchecked = doubtful(cur!) || (!!cur!.redo && !!cur!.older?.length);
  return nums.length ? { rows, from: Math.min(...nums), to: Math.max(...nums), unchecked } : { rows, unchecked };
}

/** Every queue with the key it is filed under, for the backup. */
export async function listPending(): Promise<{ key: string; rows: Reading[][]; from?: number; to?: number; unchecked: boolean }[]> {
  const keys = (await (await db()).getAllKeys('pending')) as string[];
  const all = await Promise.all(keys.map(async (key) => ({ key, ...(await getPending(key))! })));
  return all.filter((q) => q.rows);
}

/** `all` empties every store; otherwise only the passwords go, also the ones that came with the meter list. */
export async function wipe(all: boolean): Promise<void> {
  const d = await db();
  const names = all ? [...d.objectStoreNames] : ['passwords', 'meters'];
  const tx = d.transaction(names, 'readwrite');
  if (all) await Promise.all([...names.map((n) => tx.objectStore(n).clear()), tx.done]);
  else {
    const meters = tx.objectStore('meters');
    const list: MeterEntry[] = await meters.getAll();
    await Promise.all([tx.objectStore('passwords').clear(), ...list.map((m) => meters.put({ ...m, password: '' })), tx.done]);
  }
}

/** Gives queued rows the scales the meter declares: older versions queued them raw under a unit that was a guess. */
export async function rescalePending(mac: string, cols: ColumnSpec[]): Promise<void> {
  const tx = (await db()).transaction('pending', 'readwrite');
  const cur: PendingRec | undefined = await tx.store.get(mac);
  if (!cur) return tx.done;
  const by = new Map(cols.map((c) => [c.key + c.obis, c]));
  const fix = (row: Reading[]) => row.map((r) => {
    const c = by.get(r.key + r.obis);
    return !c || r.raw === null ? r : { ...r, scaler: c.scaler, unit: c.unit, value: scaled(r.raw, c.scaler) };
  });
  await Promise.all([tx.store.put({ ...cur, entries: cur.entries.map(([n, r]) => [n, fix(r)]), ...(cur.older && { older: cur.older.map(fix) }) }, mac), tx.done]);
}

/** Drops exactly these rows (what a saved file holds); anything queued since stays. */
export async function removePending(mac: string, rows: Reading[][]): Promise<void> {
  const id = (r: Reading[]) => JSON.stringify(honest(r)), gone = new Set(rows.map(id));
  const tx = (await db()).transaction('pending', 'readwrite');
  const cur: PendingRec | undefined = await tx.store.get(mac);
  const entries = (cur?.entries ?? []).filter((e) => !gone.has(id(e[1])));
  const older = (cur?.older ?? []).filter((r) => !gone.has(id(r)));
  await Promise.all([entries.length || older.length ? tx.store.put({ ...cur, entries, older, unchecked: doubtful(cur!) }, mac) : tx.store.delete(mac), tx.done]);
}

export async function saveMeters(meters: MeterEntry[]): Promise<void> {
  const tx = (await db()).transaction('meters', 'readwrite');
  await Promise.all([...meters.map((m) => tx.store.put(m)), tx.done]);
}

export async function listMeters(): Promise<MeterEntry[]> {
  return (await db()).getAll('meters');
}

export async function setPassword(mac: string, pw: string): Promise<void> {
  await (await db()).put('passwords', pw, mac);
}

/** Key in `passwords` for the last password that worked on any meter: the fallback for a meter with none of its own
 *  (in the field every meter shares one password). */
export const COMMON = '*';

export async function getPassword(mac: string): Promise<string | undefined> {
  const d = await db();
  return (await d.get('passwords', mac)) || (await d.get('meters', mac))?.password || (await d.get('passwords', COMMON));
}
