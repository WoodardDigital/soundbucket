/**
 * Multi-select state for lists of songs or albums. One instance per list; the page owns it, rows
 * and the SelectionBar read it. Ids keep the order they were picked in, so pages that need display
 * order use `pick()`.
 */
export class Selection {
  /** Selection mode is on (rows toggle instead of playing or opening). */
  active = $state(false);
  private chosen = $state<Set<string>>(new Set());
  /** Last row toggled, the start of a shift-click range. */
  private anchor: string | null = null;

  /** `max` caps the selection (the API takes 500 songs or 100 albums per request). */
  constructor(readonly max = Number.POSITIVE_INFINITY) {}

  get count(): number {
    return this.chosen.size;
  }

  get full(): boolean {
    return this.chosen.size >= this.max;
  }

  has(id: string): boolean {
    return this.chosen.has(id);
  }

  /** Start selecting, optionally with one row already picked (long-press). */
  enter(id?: string): void {
    this.active = true;
    if (id !== undefined) this.add([id]);
    if (id !== undefined) this.anchor = id;
  }

  /** Leave selection mode and forget everything picked. */
  exit(): void {
    this.active = false;
    this.chosen = new Set();
    this.anchor = null;
  }

  /** Untick everything but stay in selection mode. */
  clear(): void {
    this.chosen = new Set();
    this.anchor = null;
  }

  /** Returns false when the cap stopped it from being added. */
  toggle(id: string): boolean {
    this.anchor = id;
    if (this.chosen.has(id)) {
      const next = new Set(this.chosen);
      next.delete(id);
      this.chosen = next;
      return true;
    }
    return this.add([id]) > 0;
  }

  /** Select `ids` (the loaded rows). Returns how many fit under the cap. */
  selectAll(ids: string[]): number {
    this.active = true;
    return this.add(ids);
  }

  /**
   * A row was clicked in selection mode. With `shift` held, everything between the last toggled row
   * and this one (in `order`) is selected; otherwise just this one flips. Returns false when the cap
   * stopped the selection from growing as asked.
   */
  click(order: string[], id: string, shift = false): boolean {
    if (shift && this.anchor !== null && this.anchor !== id) {
      const a = order.indexOf(this.anchor);
      const b = order.indexOf(id);
      if (a >= 0 && b >= 0) {
        const range = order.slice(Math.min(a, b), Math.max(a, b) + 1);
        const wanted = range.filter((x) => !this.chosen.has(x)).length;
        const added = this.add(range);
        this.anchor = id;
        return added === wanted;
      }
    }
    return this.toggle(id);
  }

  /** The selected items in `items` order (display order, not click order). */
  pick<T>(items: readonly T[], key: (item: T) => string): T[] {
    return items.filter((x) => this.chosen.has(key(x)));
  }

  /** Drop ids that are no longer in the list (a reload removed them). */
  retain(ids: Iterable<string>): void {
    const live = new Set(ids);
    const next = new Set([...this.chosen].filter((x) => live.has(x)));
    if (next.size !== this.chosen.size) this.chosen = next;
  }

  private add(ids: string[]): number {
    const next = new Set(this.chosen);
    let added = 0;
    for (const id of ids) {
      if (next.has(id)) continue;
      if (next.size >= this.max) break;
      next.add(id);
      added += 1;
    }
    this.chosen = next;
    return added;
  }
}
