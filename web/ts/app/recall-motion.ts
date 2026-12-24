const EASE = "cubic-bezier(.2,.8,.2,1)";
const OPEN_MS = 340;
const CLOSE_MS = 280;

export function prefersStillness(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Runs a change that follows a tap or a swipe, letting what stays on screen glide to its new place. */
export function glide(change: () => void): void {
  if (prefersStillness() || document.startViewTransition === undefined) change();
  else document.startViewTransition(change);
}

/** Grows a screen out of the scrap that was tapped. */
export function growFrom(screen: HTMLElement, origin: HTMLElement): Promise<void> {
  return morph(screen, origin, false);
}

/** Shrinks a screen back into the scrap it came from. The screen stays shrunk, so hide it next. */
export function shrinkInto(screen: HTMLElement, origin: HTMLElement): Promise<void> {
  return morph(screen, origin, true);
}

async function morph(screen: HTMLElement, origin: HTMLElement, closing: boolean): Promise<void> {
  if (prefersStillness()) return;
  const timing: KeyframeAnimationOptions = { duration: closing ? CLOSE_MS : OPEN_MS, easing: EASE, fill: closing ? "forwards" : "none" };
  const order = (frames: Keyframe[]) => closing ? frames.toReversed() : frames;
  const full = screen.getBoundingClientRect();
  const from = origin.isConnected ? origin.getBoundingClientRect() : null;
  if (from === null || from.bottom <= full.top || from.top >= full.bottom) {
    await finished(screen.animate(order([{ opacity: 0 }, { opacity: 1 }]), timing));
    return;
  }
  const insets = [from.top - full.top, full.right - from.right, full.bottom - from.bottom, from.left - full.left]
    .map((inset) => `${Math.max(0, inset)}px`).join(" ");
  const small = { clipPath: `inset(${insets} round ${getComputedStyle(origin).borderTopLeftRadius})` };
  const held = { clipPath: "inset(0px round 0px)", transform: screen.style.transform === "" ? "none" : screen.style.transform };
  screen.style.transform = "";
  const ghost = origin.cloneNode(true) as HTMLElement;
  ghost.classList.add("recall-ghost");
  ghost.inert = true;
  Object.assign(ghost.style, {
    left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`,
    transform: "", viewTransitionName: "none",
  });
  screen.after(ghost);
  ghost.animate(order([{ opacity: 1 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }]), { ...timing, fill: "both" });
  try {
    await finished(screen.animate(order([{ ...small, transform: "none" }, held]), timing));
  } finally {
    ghost.remove();
  }
}

async function finished(animation: Animation): Promise<void> {
  try {
    await animation.finished;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) throw error;
  }
}
