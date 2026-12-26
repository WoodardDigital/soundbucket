/** The member's Home layout on this device: loaded on demand, shared by Home, the editor and Pin to Home. */
import type { HomeLayout, Pin } from "@soundbucket/api";
import { api } from "$lib/api/client";
import { defaultHomeLayout } from "../api/shared";
import { isPinned, pinnedRows } from "./layout";

class HomeLayoutStore {
  layout = $state<HomeLayout>(defaultHomeLayout());
  isDefault = $state(true);
  loaded = $state(false);
  private inflight: Promise<void> | null = null;

  private apply(r: { layout: HomeLayout; isDefault: boolean }): void {
    this.layout = r.layout;
    this.isDefault = r.isDefault;
    this.loaded = true;
  }

  /** Loads once (`force`: again). A failed load leaves the default layout and `loaded` false. */
  load(force = false): Promise<void> {
    if (this.loaded && !force) return Promise.resolve();
    this.inflight ??= Promise.resolve()
      .then(() => api.homeLayout())
      .then((r) => this.apply(r))
      .catch(() => {
        // Offline or an older server: the default layout stands and Pin to Home reports the failure.
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  isPinned(pin: Pin): boolean {
    return isPinned(this.layout, pin);
  }
  get pinnedRows() {
    return pinnedRows(this.layout);
  }

  async pin(pin: Pin, rowId?: string): Promise<void> {
    this.apply(await api.pinToHome(pin, rowId));
  }
  async unpin(pin: Pin): Promise<void> {
    this.apply(await api.unpinFromHome(pin));
  }
  async save(layout: HomeLayout): Promise<void> {
    this.apply(await api.putHomeLayout(layout));
  }
  async reset(): Promise<void> {
    await api.resetHomeLayout();
    this.apply({ layout: defaultHomeLayout(), isDefault: true });
  }
}

export const homeLayout = new HomeLayoutStore();
