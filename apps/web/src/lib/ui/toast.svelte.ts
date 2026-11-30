export interface ToastAction {
  label: string;
  run: () => void;
}
export interface ToastItem {
  id: number;
  text: string;
  action?: ToastAction;
}

class ToastStore {
  items = $state<ToastItem[]>([]);
  private next = 1;

  /** Show a toast. Default 4 s; pass 0 to keep it until dismissed. */
  show(text: string, opts: { action?: ToastAction; ms?: number } = {}): number {
    const id = this.next++;
    this.items = [...this.items.slice(-2), { id, text, action: opts.action }];
    const ms = opts.ms ?? (opts.action ? 6000 : 3500);
    if (ms > 0) setTimeout(() => this.dismiss(id), ms);
    return id;
  }
  dismiss(id: number): void {
    this.items = this.items.filter((t) => t.id !== id);
  }
}

export const toast = new ToastStore();
