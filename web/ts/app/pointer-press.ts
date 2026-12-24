/** Browsers can lose the release, for example to a context menu, so a press never holds anything longer than this. */
const LONGEST_HOLD_MS = 1000;

/**
 * Tells when the pointer is up. A list that redraws between press and release replaces the
 * pressed row, and the browser then drops the click.
 */
export class PointerPress {
  private pressed: Promise<void> | null = null;

  listen(): () => void {
    window.addEventListener("pointerdown", this.onPress, true);
    return () => window.removeEventListener("pointerdown", this.onPress, true);
  }

  /** Resolves after the click that ends the current press, or at once without one. */
  async released(): Promise<void> {
    await this.pressed;
  }

  private readonly onPress = (): void => {
    const pressed = new Promise<void>((resolve) => {
      const onRelease = () => {
        window.removeEventListener("pointerup", onRelease, true);
        window.removeEventListener("pointercancel", onRelease, true);
        window.clearTimeout(timer);
        window.setTimeout(resolve, 0);
      };
      const timer = window.setTimeout(onRelease, LONGEST_HOLD_MS);
      window.addEventListener("pointerup", onRelease, true);
      window.addEventListener("pointercancel", onRelease, true);
    });
    this.pressed = pressed;
  };
}
