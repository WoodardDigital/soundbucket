/**
 * File-level re-link (`PHASE3-SPEC.md` 3a.4 step 6b). Pure: a new file whose `size|etag` signature
 * matches exactly one lost file (and no other new file) is that file under a new key. Album-level
 * re-link reuses `relink.ts` (`planRelinks`).
 */

export interface NewFileSig {
  key: string;
  size: number;
  etag: string | null;
}

export interface LostFileSig {
  id: string;
  size: number;
  etag: string | null;
  /** Epoch ms the file went missing, or null when it only vanished from this listing. */
  missingSince: number | null;
}

export interface FileRelinkPlan {
  relinks: { key: string; fileId: string }[];
  ambiguous: { key: string; lostFiles: number; newFiles: number }[];
}

const sig = (f: { size: number; etag: string | null }): string | null =>
  f.etag ? `${f.size}|${f.etag}` : null;

export function planFileRelinks(opts: {
  newFiles: NewFileSig[];
  lost: LostFileSig[];
  now: number;
  graceMs: number;
}): FileRelinkPlan {
  const lostBySig = new Map<string, LostFileSig[]>();
  for (const f of opts.lost) {
    if (f.missingSince !== null && opts.now - f.missingSince >= opts.graceMs) continue;
    const s = sig(f);
    if (!s) continue;
    const list = lostBySig.get(s);
    if (list) list.push(f);
    else lostBySig.set(s, [f]);
  }
  const newBySig = new Map<string, NewFileSig[]>();
  for (const f of opts.newFiles) {
    const s = sig(f);
    if (!s || !lostBySig.has(s)) continue;
    const list = newBySig.get(s);
    if (list) list.push(f);
    else newBySig.set(s, [f]);
  }
  const plan: FileRelinkPlan = { relinks: [], ambiguous: [] };
  for (const [s, news] of newBySig) {
    const lost = lostBySig.get(s) ?? [];
    if (news.length === 1 && lost.length === 1) {
      plan.relinks.push({ key: (news[0] as NewFileSig).key, fileId: (lost[0] as LostFileSig).id });
    } else {
      for (const n of news)
        plan.ambiguous.push({ key: n.key, lostFiles: lost.length, newFiles: news.length });
    }
  }
  return plan;
}
