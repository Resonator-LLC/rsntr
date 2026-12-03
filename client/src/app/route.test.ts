import { describe, expect, test } from "vitest";

import {
  DEFAULT_PROJECTION,
  DEFAULT_ROUTE,
  type Route,
  SETTINGS_ROUTE,
  type WaveTarget,
  formatFragment,
  fragmentForWave,
  isProjectionId,
  parseFragment,
  projectionRoute,
  sameRoute,
  urlForRoute,
  waveRoute,
  withWave,
} from "./route";

/** A wave in the default projection. */
function inDefault(wave: WaveTarget): Route {
  return projectionRoute(DEFAULT_PROJECTION, [], wave);
}

const WAVE: WaveTarget = { waveId: "example.com/w+abc", waveletId: null, blipId: null };
const BLIP: WaveTarget = { waveId: "example.com/w+abc", waveletId: "example.com/conv+root", blipId: "b+xyz" };

describe("wave links, as before projections", () => {
  test("a wave fragment opens in the default projection", () => {
    expect(parseFragment("#example.com/w+abc")).toEqual({
      place: "conversations",
      path: [],
      wave: { waveId: "example.com/w+abc", waveletId: null, blipId: null },
    });
    expect(parseFragment("example.com/w+abc")).toEqual(waveRoute("example.com/w+abc"));
  });

  test("a deep link to a blip", () => {
    const route = parseFragment("#example.com/w+abc/~/conv+root/b+xyz");
    expect(route).toEqual(inDefault(BLIP));
    expect(formatFragment(route)).toBe("example.com/w+abc/~/conv+root/b+xyz");
  });

  test("a wavelet of another domain", () => {
    const route = parseFragment("#example.com/w+abc/other.org/conv+x");
    expect(route.wave).toEqual({ waveId: "example.com/w+abc", waveletId: "other.org/conv+x", blipId: null });
    expect(formatFragment(route)).toBe("example.com/w+abc/other.org/conv+x");
  });

  test("empty and invalid fragments are the default route", () => {
    for (const fragment of [
      "",
      "#",
      "#/",
      "#nonsense",
      "#example.com",
      "#example.com/",
      "#/w+abc",
      "#example.com/w+abc/~",
      "#example.com/w+abc/~/",
      "#exa mple.com/w+abc",
      "#example.com/w+a%ZZ",
      "#%",
      "#example.com/w+abc/~//b+1",
      "#a/b/c/d/e/f/g",
      "#access_token=abc&x=1",
    ]) {
      const route = parseFragment(fragment);
      // Whatever it is, it is a route that formats again.
      expect(() => formatFragment(route), fragment).not.toThrow();
      if (fragment !== "#a/b/c/d/e/f/g") {
        expect(route, fragment).toEqual(DEFAULT_ROUTE);
      }
    }
  });

  test("tolerates a leading slash or bang", () => {
    expect(parseFragment("#/example.com/w+abc").wave?.waveId).toBe("example.com/w+abc");
    expect(parseFragment("#!example.com/w+abc").wave?.waveId).toBe("example.com/w+abc");
  });

  test("the wave domain is lower-cased, as in the original", () => {
    expect(parseFragment("#Example.COM/w+abc").wave?.waveId).toBe("example.com/w+abc");
  });

  test("formatting", () => {
    expect(formatFragment(DEFAULT_ROUTE)).toBe("");
    expect(formatFragment(waveRoute("example.com/w+abc"))).toBe("example.com/w+abc");
    // A blip without a wavelet is in the root conversation.
    expect(formatFragment(inDefault({ waveId: "example.com/w+abc", waveletId: null, blipId: "b+1" }))).toBe(
      "example.com/w+abc/~/conv+root/b+1",
    );
    expect(fragmentForWave("example.com/w+abc")).toBe("example.com/w+abc");
    expect(fragmentForWave("not a wave id")).toBeNull();
  });

  test("what is formatted parses to the same route", () => {
    const routes = [
      waveRoute("example.com/w+abc"),
      inDefault({ waveId: "example.com/w+a_b-c", waveletId: "example.com/conv+root", blipId: null }),
      inDefault({ waveId: "example.com/w+abc", waveletId: "example.com/conv+root", blipId: "b+x1" }),
      inDefault({ waveId: "example.com/w+abc", waveletId: "other.org/conv+p", blipId: "b+x1" }),
    ];
    for (const route of routes) {
      expect(sameRoute(parseFragment(`#${formatFragment(route)}`), route)).toBe(true);
    }
  });

  test("urls", () => {
    expect(urlForRoute(waveRoute("example.com/w+abc"), "http://host:1/?x=1#old")).toBe(
      "http://host:1/?x=1#example.com/w+abc",
    );
    expect(urlForRoute(DEFAULT_ROUTE, "http://host:1/#old")).toBe("http://host:1/");
  });
});

describe("the settings page", () => {
  test("#settings, as before", () => {
    expect(parseFragment("#settings")).toEqual(SETTINGS_ROUTE);
    expect(formatFragment(SETTINGS_ROUTE)).toBe("settings");
    expect(parseFragment("#~settings")).toEqual(SETTINGS_ROUTE);
  });

  test("a path inside settings; never a wave", () => {
    const route = parseFragment("#~settings/notifications:example.com/w+abc");
    expect(route).toEqual({ place: "settings", path: ["notifications"], wave: null });
    expect(formatFragment(route)).toBe("~settings/notifications");
  });

  test("settings is not a projection id", () => {
    expect(isProjectionId("settings")).toBe(false);
  });
});

describe("projection routes", () => {
  test("the top of a projection", () => {
    expect(parseFragment("#~agenda")).toEqual({ place: "agenda", path: [], wave: null });
    expect(formatFragment(projectionRoute("agenda"))).toBe("~agenda");
  });

  test("a path of the projection's own", () => {
    const route = parseFragment("#~calendar/week/2026-12-03");
    expect(route).toEqual({ place: "calendar", path: ["week", "2026-12-03"], wave: null });
    expect(formatFragment(route)).toBe("~calendar/week/2026-12-03");
  });

  test("a wave or item in a projection", () => {
    expect(parseFragment("#~notes:example.com/w+abc")).toEqual({ place: "notes", path: [], wave: WAVE });
    expect(formatFragment(projectionRoute("notes", [], WAVE))).toBe("~notes:example.com/w+abc");
    const deep = parseFragment("#~calendar/week:example.com/w+abc/~/conv+root/b+xyz");
    expect(deep).toEqual({ place: "calendar", path: ["week"], wave: BLIP });
    expect(formatFragment(deep)).toBe("~calendar/week:example.com/w+abc/~/conv+root/b+xyz");
  });

  test("path segments carry any text", () => {
    const route = projectionRoute("notes", ["a/b", "10:30", "tag #1", "~x", "\u0540\u0561\u0575"], WAVE);
    const fragment = formatFragment(route);
    expect(fragment.startsWith("~notes/a%2Fb/10%3A30/")).toBe(true);
    expect(parseFragment(`#${fragment}`)).toEqual(route);
  });

  test("round trips", () => {
    const routes = [
      projectionRoute("agenda"),
      projectionRoute("calendar", ["month", "2026-12"]),
      projectionRoute("map", [], BLIP),
      projectionRoute("notes", ["x"], WAVE),
      // The default projection takes the long form once it has a path.
      projectionRoute(DEFAULT_PROJECTION, ["in:archive"]),
      projectionRoute(DEFAULT_PROJECTION, ["in:archive"], WAVE),
    ];
    for (const route of routes) {
      const fragment = formatFragment(route);
      expect(fragment.startsWith("~"), fragment).toBe(true);
      expect(parseFragment(`#${fragment}`), fragment).toEqual(route);
    }
  });

  test("the long form of the default projection is read too", () => {
    expect(parseFragment("#~conversations")).toEqual(DEFAULT_ROUTE);
    expect(parseFragment("#~conversations:example.com/w+abc")).toEqual(waveRoute("example.com/w+abc"));
  });

  test("a projection route is never read as a wave, nor a wave as a projection", () => {
    // A wave reference starts with a domain; `~` cannot start one.
    for (const fragment of ["#~agenda", "#~notes/example.com/w+abc", "#~example.com/w+abc", "#%7Eagenda/w+abc"]) {
      expect(parseFragment(fragment).wave, fragment).toBeNull();
    }
    // A domain named like a projection is still a wave's domain.
    expect(parseFragment("#agenda/w+abc")).toEqual(waveRoute("agenda/w+abc"));
    expect(parseFragment("#calendar/2026-12-03")).toEqual(waveRoute("calendar/2026-12-03"));
    // And no wave reference formats to something starting with `~`.
    expect(formatFragment(waveRoute("agenda/w+abc"))).toBe("agenda/w+abc");
  });

  test("a slash before the tilde is tolerated; trailing and doubled slashes too", () => {
    expect(parseFragment("#/~agenda")).toEqual(projectionRoute("agenda"));
    expect(parseFragment("#~calendar/week/")).toEqual(projectionRoute("calendar", ["week"]));
    expect(parseFragment("#~calendar//week")).toEqual(projectionRoute("calendar", ["week"]));
  });

  test("malformed projection fragments are the default route", () => {
    for (const fragment of ["#~", "#~/", "#~Agenda", "#~1day", "#~a_b", "#~agenda/%ZZ", "#~:example.com/w+abc"]) {
      expect(parseFragment(fragment), fragment).toEqual(DEFAULT_ROUTE);
    }
  });

  test("a wave reference that does not parse is dropped, the place stays", () => {
    expect(parseFragment("#~notes:nonsense")).toEqual(projectionRoute("notes"));
    expect(parseFragment("#~notes/x:")).toEqual(projectionRoute("notes", ["x"]));
  });

  test("what cannot be formatted throws", () => {
    expect(() => formatFragment(projectionRoute("Not An Id"))).toThrow();
    expect(() => formatFragment(projectionRoute("notes", [""]))).toThrow();
    expect(() => formatFragment(projectionRoute("notes", [], { ...WAVE, waveId: "nope" }))).toThrow();
  });

  test("withWave, sameRoute and urls", () => {
    const top = projectionRoute("notes", ["x"]);
    const open = withWave(top, WAVE);
    expect(open).toEqual({ place: "notes", path: ["x"], wave: WAVE });
    expect(withWave(open, null)).toEqual(top);
    expect(sameRoute(open, projectionRoute("notes", ["x"], { ...WAVE }))).toBe(true);
    expect(sameRoute(open, top)).toBe(false);
    expect(sameRoute(top, projectionRoute("notes", ["y"]))).toBe(false);
    expect(sameRoute(top, projectionRoute("agenda", ["x"]))).toBe(false);
    expect(urlForRoute(open, "https://host/?a=1#old")).toBe("https://host/?a=1#~notes/x:example.com/w+abc");
  });

  test("projection ids", () => {
    for (const id of ["agenda", "calendar", "notes", "map", "to-do", "a1"]) {
      expect(isProjectionId(id), id).toBe(true);
    }
    for (const id of ["", "Agenda", "1a", "a b", "a/b", "~a", "a.b", "settings"]) {
      expect(isProjectionId(id), id).toBe(false);
    }
  });
});
