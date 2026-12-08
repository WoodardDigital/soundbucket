/**
 * Skip segments on the web player (YOUTUBE-ADSKIP-SPEC 7.1 and 7.2). Pure: the engine feeds in the
 * playback position and acts on what comes back. Audio is never cut; a skip is a seek.
 */
import type { EpisodeSegment, EpisodeSegmentsResponse, SegmentCategory } from "@soundbucket/api";

/** Look-ahead for `auto` skips: `timeupdate` fires about 4 times a second. */
export const SKIP_LOOKAHEAD_MS = 300;
/** How long the "Skipped sponsor. Undo" toast stays up. */
export const SKIP_TOAST_MS = 5000;
/** A segment ending this close to the end of the file seeks to the very end. */
export const END_SNAP_MS = 1000;
/** A seek landing this close to our own skip target is ours, not the member's. */
const OWN_SEEK_TOLERANCE_MS = 1500;

export const CATEGORY_LABEL: Record<SegmentCategory, string> = {
  sponsor: "Sponsor",
  selfpromo: "Self-promo",
  intro: "Intro",
  outro: "Outro",
};

/** Button text per category (spec 7.1 rule 3). */
export const SKIP_BUTTON_LABEL: Record<SegmentCategory, string> = {
  sponsor: "Skip sponsor",
  selfpromo: "Skip promo",
  intro: "Skip intro",
  outro: "Skip outro",
};

/** Lower-case noun for the toast: "Skipped sponsor". */
export const SKIP_TOAST_NOUN: Record<SegmentCategory, string> = {
  sponsor: "sponsor",
  selfpromo: "promo",
  intro: "intro",
  outro: "outro",
};

/** Scrubber mark colours, one per category. */
export const CATEGORY_COLOR: Record<SegmentCategory, string> = {
  sponsor: "#e0a030",
  selfpromo: "#c06ad0",
  intro: "#4aa3d8",
  outro: "#4cae7a",
};

/** Where an auto skip seeks to: the segment end, or the end of the file when it is within a second of it. */
export function skipTarget(seg: EpisodeSegment, durationMs: number | null): number {
  if (durationMs && durationMs > 0 && seg.endMs >= durationMs - END_SNAP_MS) return durationMs;
  return seg.endMs;
}

/**
 * Segment ranges belong to one file. The stream says which file it plays (`null` for the publisher's
 * enclosure); when both ids are known they must be equal. When either is null, the segments response
 * is trusted.
 */
export function segmentsApply(
  streamFileId: string | null | undefined,
  segmentsFileId: string | null | undefined,
): boolean {
  if (!streamFileId || !segmentsFileId) return true;
  return streamFileId === segmentsFileId;
}

export class SkipTracker {
  fileId: string | null = null;
  durationMs: number | null = null;
  segments: EpisodeSegment[] = [];
  /** Undone by the member this playback session: never auto-skipped again. */
  private allowed = new Set<string>();
  /** The member sought into these: no auto skip until the position leaves them. */
  private held = new Set<string>();
  private ownTargetMs: number | null = null;

  /** Replace the list. Per-segment memory is kept only for segments that are still there. */
  set(resp: EpisodeSegmentsResponse): void {
    this.fileId = resp.fileId;
    this.durationMs = resp.durationMs;
    // Rule 1: ranges belong to one file. No file means no segments.
    this.segments =
      resp.fileId === null ? [] : [...resp.segments].sort((a, b) => a.startMs - b.startMs);
    const ids = new Set(this.segments.map((s) => s.id));
    for (const set of [this.allowed, this.held])
      for (const id of set) if (!ids.has(id)) set.delete(id);
  }

  clear(): void {
    this.fileId = null;
    this.durationMs = null;
    this.segments = [];
    this.allowed.clear();
    this.held.clear();
    this.ownTargetMs = null;
  }

  /** The segment the position is inside, if any. */
  active(posMs: number): EpisodeSegment | null {
    return this.segments.find((s) => posMs >= s.startMs && posMs < s.endMs) ?? null;
  }

  /**
   * Called on each time update during normal playback. Returns the segment to skip (with the position
   * to seek to), or null. Rule 2: `auto` segments entered during normal playback; rule 4: not one the
   * member scrubbed into, not one they undid.
   */
  tick(posMs: number): { segment: EpisodeSegment; toMs: number } | null {
    for (const id of this.held) {
      const s = this.segments.find((x) => x.id === id);
      if (!s || posMs < s.startMs - SKIP_LOOKAHEAD_MS || posMs >= s.endMs) this.held.delete(id);
    }
    for (const s of this.segments) {
      if (s.action !== "auto" || this.allowed.has(s.id) || this.held.has(s.id)) continue;
      if (posMs + SKIP_LOOKAHEAD_MS >= s.startMs && posMs < s.endMs) {
        const toMs = skipTarget(s, this.durationMs);
        this.ownTargetMs = toMs;
        return { segment: s, toMs };
      }
    }
    return null;
  }

  /** The member sought (the `seeked` event). A seek we made ourselves is ignored. */
  userSeeked(posMs: number): void {
    if (this.ownTargetMs !== null && Math.abs(posMs - this.ownTargetMs) <= OWN_SEEK_TOLERANCE_MS) {
      this.ownTargetMs = null;
      return;
    }
    this.ownTargetMs = null;
    for (const s of this.segments) {
      if (posMs + SKIP_LOOKAHEAD_MS >= s.startMs && posMs < s.endMs) this.held.add(s.id);
    }
  }

  /** The button was tapped: remember the seek is ours. Returns the seek target. */
  buttonTarget(seg: EpisodeSegment): number {
    const toMs = skipTarget(seg, this.durationMs);
    this.ownTargetMs = toMs;
    return toMs;
  }

  /** Undo of an auto skip: the segment is user-allowed for this session. */
  allow(id: string): void {
    this.allowed.add(id);
    this.held.add(id);
  }

  /** Drop one segment (the member turned it off or reported it). */
  remove(id: string): void {
    this.segments = this.segments.filter((s) => s.id !== id);
    this.allowed.delete(id);
    this.held.delete(id);
  }
}
