/** Service-worker update detection: a waiting worker means a new version is ready. */
class SwUpdate {
  waiting = $state<ServiceWorker | null>(null);
  private applying = false;
  private dev: Promise<boolean> | null = null;

  /** Server's SB_DEV_NO_CACHE: apply updates silently. Asked once; a failure means false. */
  private devNoCache(): Promise<boolean> {
    this.dev ??= fetch("/api/web-config", { cache: "no-store" })
      .then(async (r) => (r.ok ? ((await r.json()) as { devNoCache?: unknown }).devNoCache : false))
      .then((v) => v === true)
      .catch(() => false);
    return this.dev;
  }

  private setWaiting(w: ServiceWorker): void {
    void this.devNoCache().then((dev) => {
      if (dev) {
        // Dev zero-cache mode: no prompt, take the new worker straight away.
        this.applying = true;
        w.postMessage({ type: "SKIP_WAITING" });
      } else this.waiting = w;
    });
  }

  watch(): void {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const hadController = !!navigator.serviceWorker.controller;
    void navigator.serviceWorker.getRegistration().then((reg) => {
      if (!reg) return;
      if (reg.waiting && navigator.serviceWorker.controller) this.setWaiting(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => {
          if (w.state === "installed" && navigator.serviceWorker.controller) this.setWaiting(w);
        });
      });
    });
    // Reload only after the user asked for an update. The very first install also fires
    // `controllerchange` (clients.claim) and must not reload the page mid-flow. In dev mode the
    // worker skips waiting on its own, so any takeover of an already-controlled page reloads.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      void this.devNoCache().then((dev) => {
        if (!this.applying && !(dev && hadController)) return;
        this.applying = false;
        location.reload();
      });
    });
  }

  /** Tell the waiting worker to take over; the page reloads on controllerchange. */
  apply(): void {
    this.applying = true;
    this.waiting?.postMessage({ type: "SKIP_WAITING" });
  }
}

export const swUpdate = new SwUpdate();
