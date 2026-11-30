export interface MainTab {
  href: string;
  label: string;
  icon: string;
}

/** The app's main destinations, shared by the Modern bottom tabs, the sidebar and the Classic drawer. */
const MAIN_TABS: readonly MainTab[] = [
  { href: "/", label: "Home", icon: "home" },
  { href: "/books", label: "Books", icon: "books" },
  { href: "/music", label: "Music", icon: "music" },
  { href: "/podcasts", label: "Podcasts", icon: "mic" },
  { href: "/library", label: "Library", icon: "library" },
];

/** Server admins only: the admin tools (users, invites, libraries). */
export const ADMIN_TAB: MainTab = { href: "/admin", label: "Admin", icon: "shield" };

/** The main destinations for this user: Admin follows Library for server admins. */
export function mainTabs(isAdmin: boolean): MainTab[] {
  return isAdmin ? [...MAIN_TABS, ADMIN_TAB] : [...MAIN_TABS];
}

/** Is `path` inside the section that `href` names? Home matches only itself. */
export function isActivePath(path: string, href: string): boolean {
  return href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`);
}
