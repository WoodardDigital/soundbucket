/** Pure helpers for reordering a playlist (3a.10 `PUT /order`, 3b.2). */

/** Move the item at `from` so it ends up at index `to` (clamped). Returns a new array. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const target = Math.max(0, Math.min(out.length - 1, to));
  const [item] = out.splice(from, 1);
  out.splice(target, 0, item as T);
  return out;
}

/**
 * The id list to send: the visible tracks in their new order followed by the unavailable entries
 * (the server requires every entry, including those the client cannot see).
 */
export function orderPayload(
  tracks: readonly { id: string }[],
  unavailableIds: readonly string[],
): string[] {
  return [...tracks.map((t) => t.id), ...unavailableIds];
}

/**
 * Index the dragged row (currently at `self`) lands on: the number of OTHER rows whose mid-point
 * is above the pointer. `mids` are the rows' mid-points, top to bottom.
 */
export function dropIndex(pointerY: number, mids: readonly number[], self: number): number {
  let idx = 0;
  mids.forEach((m, j) => {
    if (j !== self && pointerY > m) idx++;
  });
  return idx;
}
