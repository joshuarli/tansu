const LEVEL = "tansuBackLevel";

function levelOf(state: unknown): number {
  return typeof state === "object" && state !== null && LEVEL in state ? Number(state[LEVEL]) : 0;
}

/** Screens that the browser's back button and back gesture close one at a time. */
export class BackLevels {
  /** Rises. A reload keeps the browser's entries but no screens, so the lowest can be above 1. */
  private readonly open: number[] = [];

  constructor(private readonly onBack: () => void) {}

  listen(): () => void {
    window.addEventListener("popstate", this.onPopState);
    return () => window.removeEventListener("popstate", this.onPopState);
  }

  push(): void {
    const level = Math.max(levelOf(window.history.state), this.open.at(-1) ?? 0) + 1;
    this.open.push(level);
    window.history.pushState({ [LEVEL]: level }, "");
  }

  /** Closes the nearest level as the back button does, or runs onBack when none is open. */
  back(): void {
    if (this.open.length > 0) this.forget(1);
    this.onBack();
  }

  /** Drops levels that were left some other way. */
  forget(levels = this.open.length): void {
    if (levels === 0) return;
    this.open.splice(-levels);
    window.history.go(-levels);
  }

  private readonly onPopState = (event: PopStateEvent): void => {
    const level = levelOf(event.state);
    while ((this.open.at(-1) ?? 0) > level) {
      this.open.pop();
      this.onBack();
    }
  };
}
