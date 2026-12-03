import { describe, expect, it } from "vitest";
import { lanes } from "./lanes";

const at = (id: string, from: number, to: number) => ({ id, from, to });
const of = (blocks: ReturnType<typeof at>[]) =>
  Object.fromEntries(lanes(blocks).map((p) => [p.id, `${p.lane}/${p.lanes}`]));

describe("things on the hours of a day", () => {
  it("gives each the whole width when nothing overlaps", () => {
    expect(of([at("a", 60, 120), at("b", 120, 180)])).toEqual({ a: "0/1", b: "0/1" });
  });
  it("puts what overlaps side by side", () => {
    expect(of([at("a", 60, 180), at("b", 90, 120), at("c", 100, 200)])).toEqual({
      a: "0/3",
      b: "1/3",
      c: "2/3",
    });
  });
  it("uses a freed lane again, and counts lanes per group", () => {
    expect(of([at("a", 0, 100), at("b", 10, 40), at("c", 50, 90), at("d", 300, 330)])).toEqual({
      a: "0/2",
      b: "1/2",
      c: "1/2",
      d: "0/1",
    });
  });
});
