import { fileTimestamp } from "../lib/files.js";

export const BACKUP_NAME_PREFIX = "soundbucket-";
export const BACKUP_NAME_SUFFIX = ".sqlite.zst";

const NAME_RE =
  /^soundbucket-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.sqlite\.zst$/;

/** `soundbucket-<YYYY-MM-DDTHH-mm-ss-SSSZ>.sqlite.zst` */
export function formatBackupName(date: Date): string {
  return `${BACKUP_NAME_PREFIX}${fileTimestamp(date)}${BACKUP_NAME_SUFFIX}`;
}

/** The backup's timestamp, or null when the name is not a SoundBucket backup name. */
export function parseBackupName(name: string): Date | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
  if (Number.isNaN(date.getTime())) return null;
  // Reject overflowed values such as month 13 or day 31 in a 30-day month.
  return formatBackupName(date) === name ? date : null;
}
