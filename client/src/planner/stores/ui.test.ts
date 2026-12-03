import { describe, expect, test } from "vitest";

import { PlannerUi } from "./ui";

function storage(initial: Record<string, string> = {}) {
  const kept = new Map(Object.entries(initial));
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}

describe("the planner's UI state", () => {
  test("folds are kept and read back", () => {
    const store = storage();
    const ui = new PlannerUi(store);
    ui.fold("note1", true);
    ui.foldSection("agenda.todos", true);
    expect(ui.closed.value.has("note1")).toBe(true);
    const again = new PlannerUi(store);
    expect([...again.closed.value]).toEqual(["note1"]);
    expect([...again.folded.value]).toEqual(["agenda.todos"]);
    again.fold("note1", false);
    expect(new PlannerUi(store).closed.value.size).toBe(0);
  });

  test("works with no storage and with garbage in it", () => {
    const ui = new PlannerUi(null);
    ui.fold("a", true);
    expect(ui.closed.value.has("a")).toBe(true);
    const odd = new PlannerUi(storage({ "resonator.planner.closed": "{not json", "resonator.planner.folded": "[1,\"x\"]" }));
    expect(odd.closed.value.size).toBe(0);
    expect([...odd.folded.value]).toEqual(["x"]);
  });

  test("a fold that changes nothing keeps the same set", () => {
    const ui = new PlannerUi(null);
    const before = ui.closed.value;
    ui.fold("a", false);
    expect(ui.closed.value).toBe(before);
  });
});
