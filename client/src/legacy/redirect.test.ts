import { describe, expect, test } from "vitest";

import { parseFragment } from "../app/route";
import { ITEM_PLACE } from "../planner/stores/services";
import { legacyLink } from "../planner/sync/card";
import { ITEM_PROJECTION as PUSH_PROJECTION } from "../platform/sw/logic";
import { ITEM_PROJECTION, LEGACY_PATH, legacyTarget } from "./redirect";

describe("the old planner address", () => {
  test("a link of an old info line leads to the item in the Agenda", () => {
    const link = legacyLink("example.com/w+abc");
    expect(link).toBe("/planator/#wave=example.com%2Fw%2Babc");
    const target = legacyTarget(link.slice(link.indexOf("#")));
    expect(target).toBe("/#~agenda:example.com/w+abc");
    expect(parseFragment(target.slice(1))).toEqual({
      place: "agenda",
      path: [],
      wave: { waveId: "example.com/w+abc", waveletId: null, blipId: null },
    });
    // typed by hand, without the escapes or the `#`
    expect(legacyTarget("#wave=example.com/w+abc")).toBe("/#~agenda:example.com/w+abc");
    expect(legacyTarget("wave=example.com/w+abc")).toBe("/#~agenda:example.com/w+abc");
  });

  test("the bare address, and anything that names no wave, leads to the Agenda", () => {
    for (const fragment of ["", "#", "#wave=", "#wave=nonsense", "#wave=%E0%A4%A", "#other=1", "#wave=a/b/c/d"]) {
      expect(legacyTarget(fragment), fragment).toBe("/#~agenda");
    }
  });

  test("never leads off this server", () => {
    for (const fragment of ["#wave=//evil.example/w+x", "#wave=https://evil.example/w+x", "#//evil.example", "#wave=evil.example/w+x#/x"]) {
      const target = legacyTarget(fragment);
      expect(target.startsWith("/#"), `${fragment} -> ${target}`).toBe(true);
      expect(new URL(target, "https://example.com").origin).toBe("https://example.com");
    }
  });

  test("an item opens in the same projection wherever the link came from", () => {
    expect(ITEM_PROJECTION).toBe(ITEM_PLACE);
    expect(PUSH_PROJECTION).toBe(ITEM_PLACE);
    expect(LEGACY_PATH).toBe("/planator/");
  });
});
