import { describe, expect, it } from "vitest";
import { newItem, type Item } from "./item";
import { buildTree, canMove, flatten, homeOf, place, placeBetween } from "./tree";

function note(title: string, at: number, over: Partial<Item> = {}): Item {
  return Object.assign(newItem({ title }, at), over);
}

const titles = (nodes: ReturnType<typeof buildTree>): unknown[] =>
  nodes.map((n) => (n.children.length ? [n.item.title, titles(n.children)] : n.item.title));

describe("the notes tree", () => {
  it("puts notes with no parent at the top, newest first", () => {
    const items = [note("old", 1000), note("new", 3000), note("mid", 2000)];
    expect(titles(buildTree(items))).toEqual(["new", "mid", "old"]);
  });

  it("nests, also dated items under a note, and leaves dated items with no parent out", () => {
    const project = note("Project", 1000);
    const idea = note("Idea", 2000, { parent: project.id });
    const meeting = note("Meeting", 3000, { parent: project.id, start: "2026-12-01" });
    const sub = note("Detail", 4000, { parent: idea.id });
    const lone = note("Dentist", 5000, { start: "2026-12-02" });
    expect(titles(buildTree([project, idea, meeting, sub, lone]))).toEqual([
      ["Project", ["Meeting", ["Idea", ["Detail"]]]],
    ]);
  });

  it("puts dated items with no parent under the Scheduled note", () => {
    const scheduled = note("Scheduled", 1000, { role: "scheduled" });
    const map = note("Map", 1500, { role: "map" });
    const dentist = note("Dentist", 2000, { start: "2026-12-02" });
    const cafe = note("Cafe", 3000, { start: "2026-12-03", parent: map.id });
    const thought = note("Thought", 4000);
    expect(titles(buildTree([scheduled, map, dentist, cafe, thought]))).toEqual([
      "Thought",
      ["Map", ["Cafe"]],
      ["Scheduled", ["Dentist"]],
    ]);
    // with no such note, they are in no tree
    expect(titles(buildTree([map, dentist, cafe, thought]))).toEqual([
      "Thought",
      ["Map", ["Cafe"]],
    ]);
    expect(
      homeOf([scheduled, note("Scheduled", 500, { role: "scheduled" })], "scheduled")?.id,
    ).not.toBe(scheduled.id);
  });

  it("keeps the order given by hand", () => {
    const a = note("a", 1000);
    const b = note("b", 2000);
    const c = note("c", 3000);
    // c, b, a by age; a is dragged between c and b
    a.order = placeBetween(place(c), place(b));
    expect(titles(buildTree([a, b, c]))).toEqual(["c", "a", "b"]);
    b.order = placeBetween(undefined, place(c));
    expect(titles(buildTree([a, b, c]))).toEqual(["b", "c", "a"]);
    expect(placeBetween(undefined, undefined)).toBe(0);
    expect(placeBetween(5, undefined)).toBeGreaterThan(5);
  });

  it("treats a parent that is gone or a loop as none", () => {
    const a = note("a", 1000, { parent: "nowhere" });
    const b = note("b", 2000);
    const c = note("c", 3000, { parent: b.id });
    expect(titles(buildTree([a, c]))).toEqual(["c", "a"]);
    const x = note("x", 4000);
    const y = note("y", 5000, { parent: x.id });
    x.parent = y.id;
    expect(titles(buildTree([x, y])).sort()).toEqual(["x", "y"]);
  });

  it("does not let an item go under itself or its own children", () => {
    const a = note("a", 1000);
    const b = note("b", 2000, { parent: a.id });
    const c = note("c", 3000, { parent: b.id });
    const items = [a, b, c];
    expect(canMove(items, a.id, c.id)).toBe(false);
    expect(canMove(items, a.id, a.id)).toBe(false);
    expect(canMove(items, c.id, a.id)).toBe(true);
    expect(canMove(items, b.id, undefined)).toBe(true);
  });

  it("lists what is shown, closed branches left out", () => {
    const a = note("a", 1000);
    const b = note("b", 2000, { parent: a.id });
    const c = note("c", 3000, { parent: b.id });
    const tree = buildTree([a, b, c]);
    expect(flatten(tree, () => true).map((r) => [r.node.item.title, r.depth])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);
    expect(flatten(tree, (id) => id !== b.id).map((r) => r.node.item.title)).toEqual(["a", "b"]);
  });

  it("knows where the lines of the tree run", () => {
    // a: (b: (d), c: (e)), f
    const a = note("a", 9000);
    const f = note("f", 1000);
    const b = note("b", 8000, { parent: a.id });
    const c = note("c", 7000, { parent: a.id });
    const d = note("d", 6000, { parent: b.id });
    const e = note("e", 5000, { parent: c.id });
    const rows = flatten(buildTree([a, b, c, d, e, f]), () => true).map((r) => [
      r.node.item.title,
      r.depth,
      r.last,
      r.lines,
    ]);
    expect(rows).toEqual([
      ["a", 0, false, []],
      ["b", 1, false, []],
      // under b, which has c after it: b's branch runs on beside d
      ["d", 2, true, [true]],
      ["c", 1, true, []],
      // under c, the last: nothing runs on beside e
      ["e", 2, true, [false]],
      ["f", 0, true, []],
    ]);
  });
});
