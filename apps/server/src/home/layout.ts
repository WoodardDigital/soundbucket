import {
  defaultHomeLayout,
  HOME_MAX_PINS,
  HOME_MAX_ROWS,
  HomeLayout,
  type HomeLayout as HomeLayoutT,
  type HomeRow,
  type Pin,
  pinKey,
} from "@soundbucket/api";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { homeLayouts } from "../db/schema.js";

export type PinResult =
  | { ok: true; layout: HomeLayoutT; changed: boolean }
  | { ok: false; error: "row_full" | "layout_full" | "row_not_found" };

/** Appends `pin` to a pinned row (`rowId`, else the first one; none: a "Pinned" row is added on top). */
export function addPin(
  layout: HomeLayoutT,
  pin: Pin,
  rowId: string | undefined,
  newRowId: () => string,
): PinResult {
  const rows = layout.rows.map((r) => ({ ...r }));
  let row: HomeRow | undefined;
  if (rowId !== undefined) {
    row = rows.find((r) => r.id === rowId && r.kind === "pinned");
    if (!row) return { ok: false, error: "row_not_found" };
  } else {
    row = rows.find((r) => r.kind === "pinned");
  }
  if (!row) {
    if (rows.length >= HOME_MAX_ROWS) return { ok: false, error: "layout_full" };
    let id = newRowId();
    while (rows.some((r) => r.id === id)) id = newRowId();
    row = { id, kind: "pinned", title: "Pinned", pins: [] };
    rows.unshift(row);
  }
  const pins = row.pins ?? [];
  if (pins.some((p) => pinKey(p) === pinKey(pin))) {
    return { ok: true, layout, changed: false };
  }
  if (pins.length >= HOME_MAX_PINS) return { ok: false, error: "row_full" };
  row.pins = [...pins, pin];
  return { ok: true, layout: { ...layout, rows }, changed: true };
}

/** Removes `pin` from one pinned row (`rowId`) or from every row. */
export function removePin(
  layout: HomeLayoutT,
  pin: Pin,
  rowId: string | undefined,
): { layout: HomeLayoutT; changed: boolean } {
  let changed = false;
  const rows = layout.rows.map((r) => {
    if (r.kind !== "pinned" || !r.pins || (rowId !== undefined && r.id !== rowId)) return r;
    const pins = r.pins.filter((p) => pinKey(p) !== pinKey(pin));
    if (pins.length === r.pins.length) return r;
    changed = true;
    return { ...r, pins };
  });
  return { layout: changed ? { ...layout, rows } : layout, changed };
}

/** One JSON document per member; no row means the default layout. */
export function createHomeLayoutStore(deps: { db: Db; now: () => number }) {
  const { db, now } = deps;
  return {
    get(userId: string): { layout: HomeLayoutT; isDefault: boolean; updatedAt: number | null } {
      const row = db.select().from(homeLayouts).where(eq(homeLayouts.userId, userId)).get();
      if (row) {
        try {
          const parsed = HomeLayout.safeParse(JSON.parse(row.layoutJson));
          if (parsed.success) {
            return { layout: parsed.data, isDefault: false, updatedAt: row.updatedAt };
          }
        } catch {
          // A document this server version cannot read falls back to the default.
        }
      }
      return { layout: defaultHomeLayout(), isDefault: true, updatedAt: null };
    },

    put(userId: string, layout: HomeLayoutT): number {
      const t = now();
      const values = { layoutJson: JSON.stringify(layout), updatedAt: t };
      db.insert(homeLayouts)
        .values({ userId, ...values })
        .onConflictDoUpdate({ target: homeLayouts.userId, set: values })
        .run();
      return t;
    },

    reset(userId: string): void {
      db.delete(homeLayouts).where(eq(homeLayouts.userId, userId)).run();
    },
  };
}

export type HomeLayoutStore = ReturnType<typeof createHomeLayoutStore>;
