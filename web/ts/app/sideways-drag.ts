const SLOP_PX = 8;

type SidewaysDrag = {
  /** How far a drag must go to count when it ends. */
  enough: number;
  accepts: (event: PointerEvent) => boolean;
  move: (by: number) => void;
  done: (direction: -1 | 1) => void;
};

/**
 * Follows sideways drags on an element whose `touch-action` leaves them to the page.
 * The click that ends a drag is dropped, so a drag never also counts as a tap.
 */
export function followSidewaysDrags(element: HTMLElement, { enough, accepts, move, done }: SidewaysDrag): void {
  let start: { x: number; pointerId: number } | null = null;
  let moved = 0;
  element.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || !accepts(event)) return;
    start = { x: event.clientX, pointerId: event.pointerId };
    moved = 0;
  });
  element.addEventListener("pointermove", (event) => {
    if (start === null || event.pointerId !== start.pointerId) return;
    moved = event.clientX - start.x;
    if (Math.abs(moved) <= SLOP_PX) return;
    if (!element.hasPointerCapture(event.pointerId)) element.setPointerCapture(event.pointerId);
    move(moved);
  });
  element.addEventListener("pointerup", (event) => {
    if (event.pointerId !== start?.pointerId) return;
    start = null;
    if (Math.abs(moved) >= enough) done(moved > 0 ? 1 : -1);
    else if (moved !== 0) move(0);
    window.setTimeout(() => {
      moved = 0;
    }, 0);
  });
  element.addEventListener("pointercancel", (event) => {
    if (event.pointerId !== start?.pointerId) return;
    start = null;
    moved = 0;
    move(0);
  });
  element.addEventListener("click", (event) => {
    if (Math.abs(moved) <= SLOP_PX) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
