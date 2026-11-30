/** Admin-only name helpers: the private label (if any) beats the display name and username. */
export interface NamedUser {
  username: string;
  displayName?: string | null;
  adminLabel?: string | null;
}

/** Main line for a user in admin screens. */
export const shownName = (u: NamedUser): string => u.adminLabel || u.displayName || u.username;

/** One-line form for places that mix users: "Uncle Dave (xx_dragon42_xx)", else the username. */
export const labelledUsername = (u: { username: string; adminLabel?: string | null }): string =>
  u.adminLabel ? `${u.adminLabel} (${u.username})` : u.username;
