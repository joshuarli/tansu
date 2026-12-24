import { afterEach, describe, expect, it, vi } from "vitest";

import { BackLevels } from "./back-levels.ts";

function fakeHistory(state: unknown) {
  const entries = [state];
  vi.stubGlobal("history", {
    get state() {
      return entries.at(-1);
    },
    pushState: (next: unknown) => entries.push(next),
  });
  return {
    pressBack: () => {
      entries.pop();
      window.dispatchEvent(new PopStateEvent("popstate", { state: entries.at(-1) }));
    },
  };
}

describe("screens the back button closes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("closes one screen for each press of the back button", () => {
    const { pressBack } = fakeHistory(null);
    const onBack = vi.fn();
    const levels = new BackLevels(onBack);
    const stop = levels.listen();
    levels.push();
    levels.push();
    pressBack();
    expect(onBack).toHaveBeenCalledTimes(1);
    pressBack();
    expect(onBack).toHaveBeenCalledTimes(2);
    stop();
  });

  it("closes a screen opened after a reload on an entry that an earlier screen left", () => {
    fakeHistory(null);
    new BackLevels(vi.fn()).push();
    const { pressBack } = fakeHistory(window.history.state);
    const onBack = vi.fn();
    const levels = new BackLevels(onBack);
    const stop = levels.listen();
    levels.push();
    pressBack();
    expect(onBack).toHaveBeenCalledTimes(1);
    stop();
  });
});
