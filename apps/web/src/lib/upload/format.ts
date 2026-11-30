/** Byte units for the quota UI. Decimal (1 GB = 1e9) to match `formatBytes`. */
import { formatBytes } from "../format";

export const MAX_QUOTA_BYTES = 2 ** 50;
export type SizeUnit = "MB" | "GB";
const FACTOR: Record<SizeUnit, number> = { MB: 1e6, GB: 1e9 };

/** "3.2 GB", "10 GB" (no trailing ".0"). */
export function compactBytes(bytes: number): string {
  return formatBytes(bytes).replace(/\.0 /, " ");
}

/** Number typed into a field plus its unit, to whole bytes. `null` when it isn't a valid allowance. */
export function parseSize(value: string, unit: SizeUnit): number | null {
  const text = value.trim().replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return null;
  const bytes = Math.round(n * FACTOR[unit]);
  if (!Number.isSafeInteger(bytes) || bytes > MAX_QUOTA_BYTES) return null;
  return bytes;
}

/** Field value and unit that show `bytes` best: GB, or MB when under 1 GB. */
export function toField(bytes: number): { value: string; unit: SizeUnit } {
  if (bytes > 0 && bytes < FACTOR.GB) {
    return { value: String(Math.round((bytes / FACTOR.MB) * 1000) / 1000), unit: "MB" };
  }
  return { value: String(Math.round((bytes / FACTOR.GB) * 1000) / 1000), unit: "GB" };
}

/** "3.2 GB of 10 GB used" */
export function usageLine(used: number, max: number | null): string {
  return max === null
    ? `${compactBytes(used)} used`
    : `${compactBytes(used)} of ${compactBytes(max)} used`;
}

export function freeBytes(used: number, max: number): number {
  return Math.max(0, max - used);
}

/** The summary line used elsewhere: exactly "N of M libraries · X of Y used". */
export function quotaSummary(q: {
  ownedLibraries: number;
  maxLibraries: number | null;
  usedBytes: number;
  maxStorageBytes: number | null;
}): string {
  const libs =
    q.maxLibraries === null
      ? "No library limit"
      : `${q.ownedLibraries} of ${q.maxLibraries} libraries`;
  return `${libs} · ${usageLine(q.usedBytes, q.maxStorageBytes)}`;
}
