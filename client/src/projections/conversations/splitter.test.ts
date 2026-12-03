import { describe, expect, it } from "vitest";

import { LARGE_STEP, STEP, clampWidth, loadWidth, parseWidth, saveWidth, widthForKey } from "./splitter";

const REM = 16;
const ROOM = 1000; // max 600, min open 192

describe("splitter", () => {
  it("hides the list below half the narrowest width, and keeps widths in bounds", () => {
    expect(clampWidth(0, ROOM, REM)).toBe(0);
    expect(clampWidth(95, ROOM, REM)).toBe(0);
    expect(clampWidth(96, ROOM, REM)).toBe(192);
    expect(clampWidth(300.4, ROOM, REM)).toBe(300);
    expect(clampWidth(5000, ROOM, REM)).toBe(600);
    expect(clampWidth(Number.NaN, ROOM, REM)).toBe(0);
    // A small window still allows the narrowest open list.
    expect(clampWidth(5000, 200, REM)).toBe(192);
  });

  it("reads only real widths back", () => {
    expect(parseWidth(null)).toBeNull();
    expect(parseWidth("")).toBeNull();
    expect(parseWidth("wide")).toBeNull();
    expect(parseWidth("-5")).toBeNull();
    expect(parseWidth("0")).toBe(0);
    expect(parseWidth("320.6")).toBe(321);
    const kept = new Map<string, string>();
    const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v) };
    expect(loadWidth(storage)).toBeNull();
    saveWidth(storage, 410);
    saveWidth(storage, 0);
    expect(loadWidth(storage)).toBe(0);
    // The open width stays, to come back to.
    expect(loadWidth(storage, "open")).toBe(410);
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(loadWidth(broken)).toBeNull();
    expect(() => saveWidth(broken, 300)).not.toThrow();
  });

  it("moves with the keys of a window splitter", () => {
    const key = (k: string, current: number, shift = false) => widthForKey(k, shift, current, 384, ROOM, REM);
    expect(key("ArrowRight", 300)).toBe(300 + STEP);
    expect(key("ArrowRight", 300, true)).toBe(300 + LARGE_STEP);
    expect(key("ArrowLeft", 300)).toBe(300 - STEP);
    expect(key("ArrowLeft", 200)).toBe(192);
    expect(key("ArrowLeft", 192)).toBe(0);
    expect(key("ArrowRight", 0)).toBe(192);
    expect(key("ArrowRight", 600)).toBe(600);
    expect(key("Home", 300)).toBe(0);
    expect(key("End", 300)).toBe(600);
    // Enter hides the list, and brings it back as wide as before.
    expect(key("Enter", 300)).toBe(0);
    expect(key("Enter", 0)).toBe(384);
    expect(key("a", 300)).toBeUndefined();
  });
});
