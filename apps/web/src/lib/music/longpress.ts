/**
 * Svelte action: a touch or pen press held for `ms` without moving calls `fn`, and the click that
 * follows the release is swallowed so the row does not also play or open. Mouse users get the
 * visible Select button and shift/space instead.
 */
export function longpress(node: HTMLElement, fn: () => void, ms = 500) {
  let run = fn;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fired = false;
  let x = 0;
  let y = 0;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const down = (e: PointerEvent) => {
    if (e.pointerType === "mouse") return;
    fired = false;
    x = e.clientX;
    y = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      fired = true;
      run();
    }, ms);
  };
  const move = (e: PointerEvent) => {
    if (timer && Math.hypot(e.clientX - x, e.clientY - y) > 10) cancel();
  };
  const click = (e: MouseEvent) => {
    if (!fired) return;
    fired = false;
    e.preventDefault();
    e.stopPropagation();
  };
  // Stop the browser's own long-press menu on a row we just turned into a selection.
  const menu = (e: Event) => {
    if (timer || fired) e.preventDefault();
  };

  node.addEventListener("pointerdown", down);
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerup", cancel);
  node.addEventListener("pointercancel", cancel);
  node.addEventListener("pointerleave", cancel);
  node.addEventListener("click", click, true);
  node.addEventListener("contextmenu", menu);
  return {
    update(next: () => void) {
      run = next;
    },
    destroy() {
      cancel();
      node.removeEventListener("pointerdown", down);
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", cancel);
      node.removeEventListener("pointercancel", cancel);
      node.removeEventListener("pointerleave", cancel);
      node.removeEventListener("click", click, true);
      node.removeEventListener("contextmenu", menu);
    },
  };
}
