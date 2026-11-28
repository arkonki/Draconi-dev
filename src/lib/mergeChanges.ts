/**
 * Three-way merge of one value: `base` is what this browser loaded, `mine` is what it wants to save, `theirs` is
 * what the server has now because someone else saved in between. Changes that do not overlap are combined; when
 * both sides changed the same thing differently the merge gives up instead of picking one.
 *
 * - Plain objects merge key by key, so one person can change the money while another changes the inventory.
 * - Lists of objects that each have an `id` (inventory items, weapons) merge item by item: one person can add a
 *   sword while another drops a rope, and both stay. Their order follows the server, with new items of mine after.
 * - Anything else (numbers, text, other lists) only merges when at most one side changed it.
 */
export type MergeResult = { ok: true; value: unknown } | { ok: false };

const ABSENT = Symbol('absent');
type Slot = unknown | typeof ABSENT;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether two values hold the same data, whatever order their keys are in. */
export function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if ((left ?? null) === null && (right ?? null) === null) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => sameValue(entry, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  return [...keys].every((key) => sameValue(leftRecord[key], rightRecord[key]));
}

const sameSlot = (left: Slot, right: Slot) => (left === ABSENT || right === ABSENT ? left === right : sameValue(left, right));

/** Items keyed by id, or null when the list is not a list of objects with distinct string ids. */
function byId(list: unknown): Map<string, unknown> | null {
  if (!Array.isArray(list)) return null;
  const items = new Map<string, unknown>();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id || items.has(item.id)) return null;
    items.set(item.id, item);
  }
  return items;
}

function mergeSlot(base: Slot, mine: Slot, theirs: Slot): { ok: true; value: Slot } | { ok: false } {
  if (sameSlot(mine, base)) return { ok: true, value: theirs };
  if (sameSlot(theirs, base)) return { ok: true, value: mine };
  if (sameSlot(mine, theirs)) return { ok: true, value: mine };
  if (base === ABSENT || mine === ABSENT || theirs === ABSENT) return { ok: false };

  if (isPlainObject(base) && isPlainObject(mine) && isPlainObject(theirs)) {
    const merged: Record<string, unknown> = {};
    const keys = new Set([...Object.keys(theirs), ...Object.keys(mine), ...Object.keys(base)]);
    for (const key of keys) {
      const slot = (record: Record<string, unknown>) => (key in record ? record[key] : ABSENT);
      const result = mergeSlot(slot(base), slot(mine), slot(theirs));
      if (!result.ok) return result;
      if (result.value !== ABSENT) merged[key] = result.value;
    }
    return { ok: true, value: merged };
  }

  const baseItems = byId(base);
  const myItems = byId(mine);
  const theirItems = byId(theirs);
  if (baseItems && myItems && theirItems) {
    const ids = [...theirItems.keys(), ...[...myItems.keys()].filter((id) => !theirItems.has(id))];
    const merged: unknown[] = [];
    for (const id of new Set([...ids, ...baseItems.keys()])) {
      const slot = (items: Map<string, unknown>) => (items.has(id) ? items.get(id) : ABSENT);
      const result = mergeSlot(slot(baseItems), slot(myItems), slot(theirItems));
      if (!result.ok) return result;
      if (result.value !== ABSENT) merged.push(result.value);
    }
    return { ok: true, value: merged };
  }

  return { ok: false };
}

export function mergeChange(base: unknown, mine: unknown, theirs: unknown): MergeResult {
  const result = mergeSlot(base, mine, theirs);
  return result.ok ? { ok: true, value: result.value === ABSENT ? undefined : result.value } : { ok: false };
}

/**
 * Rebuilds a save of `updates` (made against `base`) on top of `fresh`. Returns the fields to save, or null when
 * someone else changed the same part of a field.
 */
export function rebaseUpdates<T extends object>(base: T, updates: Partial<T>, fresh: T): Partial<T> | null {
  const read = (record: object, key: string) => (record as Record<string, unknown>)[key];
  const rebased: Record<string, unknown> = {};
  for (const key of Object.keys(updates)) {
    const result = mergeChange(read(base, key), read(updates, key), read(fresh, key));
    if (!result.ok) return null;
    rebased[key] = result.value;
  }
  return rebased as Partial<T>;
}
