import { describe, expect, it } from "vitest";

import { newItem, tree, type Item } from "../../planner";
import { dropMove, foundNotes, noteRows, stepMove, topMove, zoneAt, type Move } from "./notesModel";

function note(title: string, at: number, over: Partial<Item> = {}): Item {
  return Object.assign(newItem({ title }, at), over);
}

// applies a move as the store does, so the result can be read as a tree
function apply(items: Item[], id: string, move: Move | null): Item[] {
  expect(move).not.toBeNull();
  const { parent, index } = move!;
  const others = tree.siblings(items, parent).filter((i) => i.id !== id);
  const before = others[index - 1];
  const after = others[index];
  const order = tree.placeBetween(before && tree.place(before), after && tree.place(after));
  return items.map((i) => (i.id === id ? { ...i, parent, order } : i));
}

const shape = (items: Item[], closed: ReadonlySet<string> = new Set()): string[] =>
  noteRows(items, closed).map((r) => `${"  ".repeat(r.depth)}${r.item.title}`);

// Home, with Work (with Plan, with Step) and Ideas under it; Shop at the top.
function sample() {
  const home = note("Home", 1000, { order: 0 });
  const work = note("Work", 2000, { parent: home.id, order: 0 });
  const plan = note("Plan", 3000, { parent: work.id, order: 0 });
  const step = note("Step", 4000, { parent: plan.id, order: 0 });
  const ideas = note("Ideas", 5000, { parent: home.id, order: 10 });
  const shop = note("Shop", 6000, { order: 10 });
  return { home, work, plan, step, ideas, shop, all: [home, work, plan, step, ideas, shop] };
}

describe("the rows of the notes tree", () => {
  it("lists the tree in order with depth, lines, place and kids", () => {
    const { all, home, work } = sample();
    expect(shape(all)).toEqual(["Home", "  Work", "    Plan", "      Step", "  Ideas", "Shop"]);
    const rows = noteRows(all, new Set());
    const by = (t: string) => rows.find((r) => r.item.title === t)!;
    expect(by("Home")).toMatchObject({ depth: 0, kids: 2, parent: undefined, pos: 1, size: 2, last: false });
    expect(by("Work")).toMatchObject({ depth: 1, parent: home.id, pos: 1, size: 2, last: false, lines: [] });
    expect(by("Plan")).toMatchObject({ depth: 2, parent: work.id, last: true, lines: [true] });
    // Step: Work's branch goes on (Ideas is below), Plan's does not.
    expect(by("Step").lines).toEqual([true, false]);
    expect(by("Ideas")).toMatchObject({ last: true, pos: 2, size: 2 });
    expect(by("Shop")).toMatchObject({ last: true, kids: 0 });
  });

  it("leaves out what sits under a folded note, and keeps its count", () => {
    const { all, work } = sample();
    expect(shape(all, new Set([work.id]))).toEqual(["Home", "  Work", "  Ideas", "Shop"]);
    expect(noteRows(all, new Set([work.id]))[1]!.kids).toBe(1);
  });

  it("puts dated items with no parent under Scheduled", () => {
    const scheduled = note("Scheduled", 1000, { role: "scheduled" });
    const dentist = note("Dentist", 2000, { start: "2026-12-04" });
    const rows = noteRows([scheduled, dentist], new Set());
    expect(rows.map((r) => r.item.title)).toEqual(["Scheduled", "Dentist"]);
    expect(rows[1]!.parent).toBe(scheduled.id);
  });

  it("finds by words, flat, last changed first", () => {
    const { all } = sample();
    expect(foundNotes(all, "p").map((i) => i.title)).toEqual(["Shop", "Step", "Plan"]);
    expect(foundNotes(all, "nothing like it")).toEqual([]);
  });
});

describe("moving a note", () => {
  it("reads the zone of a row", () => {
    expect(zoneAt(0.1)).toBe("before");
    expect(zoneAt(0.5)).toBe("inside");
    expect(zoneAt(0.9)).toBe("after");
  });

  it("drops before, into and after another", () => {
    const { all, shop, ideas, work, step, home } = sample();
    expect(shape(apply(all, shop.id, dropMove(all, shop.id, ideas.id, "before")))).toEqual([
      "Home",
      "  Work",
      "    Plan",
      "      Step",
      "  Shop",
      "  Ideas",
    ]);
    expect(shape(apply(all, shop.id, dropMove(all, shop.id, work.id, "inside")))).toEqual([
      "Home",
      "  Work",
      "    Shop",
      "    Plan",
      "      Step",
      "  Ideas",
    ]);
    expect(shape(apply(all, step.id, dropMove(all, step.id, home.id, "after")))).toEqual([
      "Home",
      "  Work",
      "    Plan",
      "  Ideas",
      "Step",
      "Shop",
    ]);
  });

  it("does not drop a note on itself or into what sits under it", () => {
    const { all, work, step } = sample();
    expect(dropMove(all, work.id, work.id, "inside")).toBeNull();
    expect(dropMove(all, work.id, step.id, "inside")).toBeNull();
    expect(dropMove(all, work.id, step.id, "after")).toBeNull();
  });

  it("drops at the top", () => {
    const { all, step } = sample();
    expect(shape(apply(all, step.id, topMove(all, step.id)))[0]).toBe("Step");
  });

  it("moves up, down, in and out by steps", () => {
    const { all, ideas, work, shop, home, plan } = sample();
    expect(shape(apply(all, ideas.id, stepMove(all, ideas.id, "up")))).toEqual([
      "Home",
      "  Ideas",
      "  Work",
      "    Plan",
      "      Step",
      "Shop",
    ]);
    expect(shape(apply(all, home.id, stepMove(all, home.id, "down")))[0]).toBe("Shop");
    expect(stepMove(all, work.id, "up")).toBeNull();
    expect(stepMove(all, ideas.id, "down")).toBeNull();
    // In: under the one above, last there.
    expect(shape(apply(all, ideas.id, stepMove(all, ideas.id, "in")))).toEqual([
      "Home",
      "  Work",
      "    Plan",
      "      Step",
      "    Ideas",
      "Shop",
    ]);
    expect(stepMove(all, home.id, "in")).toBeNull();
    // Out: right after its parent.
    expect(shape(apply(all, plan.id, stepMove(all, plan.id, "out")))).toEqual([
      "Home",
      "  Work",
      "  Plan",
      "    Step",
      "  Ideas",
      "Shop",
    ]);
    expect(stepMove(all, shop.id, "out")).toBeNull();
  });

  it("does not put a dated item at the top, where it would fall back under Scheduled", () => {
    const scheduled = note("Scheduled", 1000, { role: "scheduled" });
    const idea = note("Idea", 1500);
    const dentist = note("Dentist", 2000, { start: "2026-12-04" });
    const all = [scheduled, idea, dentist];
    expect(stepMove(all, dentist.id, "out")).toBeNull();
    expect(topMove(all, dentist.id)).toBeNull();
    expect(dropMove(all, dentist.id, idea.id, "after")).toBeNull();
    expect(dropMove(all, dentist.id, idea.id, "inside")).toEqual({ parent: idea.id, index: 0 });
  });
});
