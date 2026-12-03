import { describe, expect, test } from "vitest";

import { newItem, type Item } from "../../planner";
import { boundsOf, hiddenFold, kindOf, namedOnly, pinAt, pinLabel, pinsOf, placeLine, tileUrl } from "./mapModel";

const ZONE = "Asia/Yerevan";
const TODAY = "2026-12-04";
let n = 0;
const item = (title: string, fields: Partial<Item> = {}): Item => newItem({ title, tz: ZONE, ...fields }, 1_000 + n++);

describe("what the Map shows", () => {
  const cafe = item("Cafe", { location: { text: "Cafe X", lat: 40.18, lon: 44.51 }, start: "2026-12-05T10:00" });
  const trip = item("Trip", { location: { text: "Gyumri", lat: 40.79, lon: 43.85 }, start: "2026-11-01" });
  const spot = item("", { location: { text: "A spot", lat: 39.8, lon: 45.1 } });
  const named = item("Dentist", { location: { text: "Main street 1" } });
  const plain = item("Plain note");

  test("tiles come from the first plain image host, in the OpenStreetMap form", () => {
    expect(tileUrl(["https://tile.openstreetmap.org"])).toBe("https://tile.openstreetmap.org/{z}/{x}/{y}.png");
    expect(tileUrl(["https://*.example.org", "https://tiles.example.com:8443"])).toBe(
      "https://tiles.example.com:8443/{z}/{x}/{y}.png",
    );
    expect(tileUrl([])).toBeNull();
    expect(tileUrl(undefined)).toBeNull();
    expect(tileUrl(["https://*.example.org"])).toBeNull();
  });

  test("a kind: past, future (today too), or a note with no day", () => {
    expect(kindOf(trip, TODAY, ZONE)).toBe("past");
    expect(kindOf(cafe, TODAY, ZONE)).toBe("future");
    expect(kindOf(item("Now", { start: `${TODAY}T08:00` }), TODAY, ZONE)).toBe("future");
    expect(kindOf(spot, TODAY, ZONE)).toBe("notes");
    expect(hiddenFold("past")).toBe("map.hide.past");
  });

  test("pins: items with a point, filtered by words and kind", () => {
    const all = [cafe, trip, spot, named, plain];
    expect(pinsOf(all, "", new Set(), TODAY, ZONE).map((p) => p.label)).toEqual(["Cafe", "Trip", "A spot"]);
    expect(pinsOf(all, "gyumri", new Set(), TODAY, ZONE).map((p) => p.label)).toEqual(["Trip"]);
    expect(pinsOf(all, "", new Set(["past", "notes"] as const), TODAY, ZONE).map((p) => p.label)).toEqual(["Cafe"]);
    const [pin] = pinsOf([cafe], "", new Set(), TODAY, ZONE);
    expect(pin).toMatchObject({ lat: 40.18, lon: 44.51, item: cafe });
  });

  test("a place that is a name only is listed apart", () => {
    expect(namedOnly([cafe, named, plain], "")).toEqual([named]);
    expect(namedOnly([named], "nothing like it")).toEqual([]);
  });

  test("the words of a pin and the line under it", () => {
    expect(pinLabel(cafe)).toBe("Cafe");
    expect(pinLabel(spot)).toBe("A spot");
    expect(pinLabel(item(""))).toBe("Untitled");
    expect(placeLine(named, ZONE)).toBe("Main street 1");
    expect(placeLine(cafe, ZONE)).toMatch(/, Cafe X$/);
  });

  test("bounds around the pins", () => {
    expect(boundsOf([])).toBeNull();
    expect(boundsOf(pinsOf([cafe, trip, spot], "", new Set(), TODAY, ZONE))).toEqual([
      [39.8, 43.85],
      [40.79, 45.1],
    ]);
  });

  test("a pin at a point rounds to five decimals and names the point", () => {
    expect(pinAt(40.1776121, 44.5125849)).toEqual({
      location: { text: "40.17761, 44.51258", lat: 40.17761, lon: 44.51258 },
    });
  });
});
