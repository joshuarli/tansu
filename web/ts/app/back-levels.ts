const LEVEL = "tansuBackLevel";

/** Screens that the browser's back button and back gesture close one at a time. */
export class BackLevels {
  private open = 0;

  constructor(private readonly onBack: () => void) {}

  listen(): () => void {
    window.addEventListener("popstate", this.onPopState);
    return () => window.removeEventListener("popstate", this.onPopState);
  }

  push(): void {
    this.open += 1;
    window.history.pushState({ [LEVEL]: this.open }, "");
  }

  /** Closes the nearest level as the back button does, or runs onBack when none is open. */
  back(): void {
    if (this.open > 0) this.forget(1);
    this.onBack();
  }

  /** Drops levels that were left some other way. */
  forget(levels = this.open): void {
    if (levels === 0) return;
    this.open -= levels;
    window.history.go(-levels);
  }

  private readonly onPopState = (event: PopStateEvent): void => {
    const state: unknown = event.state;
    const level = typeof state === "object" && state !== null && LEVEL in state ? Number(state[LEVEL]) : 0;
    while (this.open > level) {
      this.open -= 1;
      this.onBack();
    }
  };
}
