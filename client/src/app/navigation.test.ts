import { effect } from "@preact/signals";
import { describe, expect, test } from "vitest";

import { Navigation } from "./navigation";
import { ProjectionRegistry } from "./registry";
import { SETTINGS_ROUTE, projectionRoute, waveRoute } from "./route";
import { fakeLocation, testProjection } from "./testing";

const WAVE = { waveId: "example.com/w+abc", waveletId: null, blipId: null };
const BLIP = { waveId: "example.com/w+abc", waveletId: "example.com/conv+root", blipId: "b+1" };

function make(fragment = "", ids = ["conversations", "agenda"]) {
  const location = fakeLocation(fragment);
  const registry = new ProjectionRegistry(ids.map((id) => testProjection(id)));
  return { location, nav: new Navigation(location, registry) };
}

describe("navigation", () => {
  test("starts at the route of the fragment", () => {
    expect(make("").nav.route.value).toEqual(projectionRoute("conversations"));
    expect(make("#example.com/w+abc").nav.route.value).toEqual(waveRoute("example.com/w+abc"));
    expect(make("#~agenda/today").nav.route.value).toEqual(projectionRoute("agenda", ["today"]));
    expect(make("#settings").nav.route.value).toEqual(SETTINGS_ROUTE);
  });

  test("a place this build does not have leads home", () => {
    expect(make("#~map").nav.route.value).toEqual(projectionRoute("conversations"));
    // Without Conversations, a bare wave link leads home too.
    const { nav } = make("#example.com/w+abc", ["agenda", "notes"]);
    expect(nav.route.value).toEqual(projectionRoute("agenda"));
    nav.go(projectionRoute("map"));
    expect(nav.route.value).toEqual(projectionRoute("agenda"));
  });

  test("go makes a history entry and sets the route", () => {
    const { nav, location } = make();
    nav.go(projectionRoute("agenda", ["week"], WAVE));
    expect(location.entries).toEqual(["", "~agenda/week:example.com/w+abc"]);
    expect(nav.route.value).toEqual(projectionRoute("agenda", ["week"], WAVE));
  });

  test("going where one is makes no entry", () => {
    const { nav, location } = make("#example.com/w+abc");
    nav.go(waveRoute("example.com/w+abc"));
    nav.openWave("example.com/w+abc");
    expect(location.entries.length).toBe(1);
  });

  test("a route that cannot be formatted is not gone to", () => {
    const { nav, location } = make();
    nav.go(waveRoute("not a wave id"));
    expect(location.entries.length).toBe(1);
    expect(nav.route.value).toEqual(projectionRoute("conversations"));
  });

  test("openWave opens in Conversations, from anywhere", () => {
    const { nav, location } = make("#~agenda");
    nav.openWave("example.com/w+abc");
    expect(location.fragment()).toBe("#example.com/w+abc");
    nav.goToProjection("agenda");
    nav.openWave(BLIP);
    expect(location.fragment()).toBe("#example.com/w+abc/~/conv+root/b+1");
    expect(nav.route.value.place).toBe("conversations");
  });

  test("showWave stays in the place and keeps its path", () => {
    const { nav, location } = make("#~agenda/week");
    nav.showWave(WAVE);
    expect(nav.route.value).toEqual(projectionRoute("agenda", ["week"], WAVE));
    expect(location.fragment()).toBe("#~agenda/week:example.com/w+abc");
    nav.showWave(null);
    expect(nav.route.value).toEqual(projectionRoute("agenda", ["week"]));
  });

  test("settings: open, and home closes it", () => {
    const { nav, location } = make("#example.com/w+abc");
    expect(nav.inSettings).toBe(false);
    nav.openSettings();
    expect(nav.inSettings).toBe(true);
    expect(location.fragment()).toBe("#settings");
    nav.goHome();
    expect(nav.inSettings).toBe(false);
    expect(location.fragment()).toBe("");
    expect(nav.route.value).toEqual(projectionRoute("conversations"));
  });

  test("Back and edits of the fragment are followed", () => {
    const { nav, location } = make();
    nav.openWave("example.com/w+abc");
    nav.openSettings();
    location.back();
    expect(nav.route.value).toEqual(waveRoute("example.com/w+abc"));
    location.back();
    expect(nav.route.value).toEqual(projectionRoute("conversations"));
    location.visit("#~agenda");
    expect(nav.route.value).toEqual(projectionRoute("agenda"));
  });

  test("the route signal does not fire for the same route", () => {
    const { nav, location } = make("#~agenda");
    let runs = 0;
    const stop = effect(() => {
      nav.route.value;
      runs++;
    });
    location.visit("#~agenda/");
    nav.sync();
    expect(runs).toBe(1);
    stop();
  });

  test("links", () => {
    const { nav } = make("#~agenda");
    expect(nav.linkFor(waveRoute("example.com/w+abc"))).toBe("https://example.com/#example.com/w+abc");
    expect(nav.linkFor(projectionRoute("agenda", [], WAVE))).toBe("https://example.com/#~agenda:example.com/w+abc");
    expect(nav.hrefFor(projectionRoute("agenda"))).toBe("#~agenda");
    expect(nav.hrefFor(projectionRoute("conversations"))).toBe("#");
    // What cannot be formatted links to the page as it is.
    expect(nav.linkFor(waveRoute("nope"))).toBe("https://example.com/#~agenda");
    expect(nav.hrefFor(waveRoute("nope"))).toBe("#");
  });

  test("dispose stops following the location", () => {
    const { nav, location } = make();
    nav.dispose();
    location.visit("#~agenda");
    expect(nav.route.value).toEqual(projectionRoute("conversations"));
  });
});
