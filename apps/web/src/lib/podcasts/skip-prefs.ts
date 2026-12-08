/** Skip settings helpers (YOUTUBE-ADSKIP-SPEC 6, D6). Pure. */
import type { SegmentCategory, SkipMode, SkipPrefsResponse } from "@soundbucket/api";

export const SKIP_CATEGORIES: { id: SegmentCategory; label: string }[] = [
  { id: "sponsor", label: "Sponsors" },
  { id: "selfpromo", label: "Self-promotion" },
  { id: "intro", label: "Intros" },
  { id: "outro", label: "Outros" },
];

export const SKIP_MODES: { id: SkipMode; label: string }[] = [
  { id: "auto", label: "Skip automatically" },
  { id: "button", label: "Show a button" },
  { id: "off", label: "Off" },
];

export const modeLabel = (m: SkipMode): string => SKIP_MODES.find((x) => x.id === m)?.label ?? m;

/** The mode in force for a show: its override, else the member's default. */
export function effectiveMode(
  prefs: SkipPrefsResponse,
  itemId: string,
  category: SegmentCategory,
): SkipMode {
  return prefs.shows[itemId]?.[category] ?? prefs.default[category];
}

/** The prefs after one local change, so the UI can update before (and roll back after) the save. */
export function withChange(
  prefs: SkipPrefsResponse,
  itemId: string | null,
  category: SegmentCategory,
  mode: SkipMode | null,
): SkipPrefsResponse {
  if (itemId === null) {
    if (mode === null) return prefs;
    return { ...prefs, default: { ...prefs.default, [category]: mode } };
  }
  const own = { ...(prefs.shows[itemId] ?? {}) };
  if (mode === null) delete own[category];
  else own[category] = mode;
  const shows = { ...prefs.shows };
  if (Object.keys(own).length === 0) delete shows[itemId];
  else shows[itemId] = own;
  return { ...prefs, shows };
}
