import { describe, expect, test } from "vitest";

import { PROJECTIONS } from "../projections";
import { ProjectionRegistry } from "./registry";
import { DEFAULT_PROJECTION, SETTINGS_ROUTE, projectionRoute, waveRoute } from "./route";
import { testProjection } from "./testing";

describe("the projection registry", () => {
  test("keeps the order; the first is home", () => {
    const a = testProjection("agenda");
    const b = testProjection("notes");
    const registry = new ProjectionRegistry([a, b]);
    expect(registry.all).toEqual([a, b]);
    expect(registry.home).toBe(a);
    expect(registry.homeRoute).toEqual(projectionRoute("agenda"));
  });

  test("finds a projection by id and by route", () => {
    const a = testProjection("agenda");
    const b = testProjection("notes");
    const registry = new ProjectionRegistry([a, b]);
    expect(registry.get("notes")).toBe(b);
    expect(registry.has("agenda")).toBe(true);
    expect(registry.get("map")).toBeUndefined();
    expect(registry.has("map")).toBe(false);
    expect(registry.of(projectionRoute("notes", ["x"]))).toBe(b);
    expect(registry.of(projectionRoute("map"))).toBeUndefined();
    // Settings is the shell's page, not a projection.
    expect(registry.of(SETTINGS_ROUTE)).toBeUndefined();
  });

  test("a later change of the list given does not change the registry", () => {
    const list = [testProjection("agenda")];
    const registry = new ProjectionRegistry(list);
    list.push(testProjection("notes"));
    expect(registry.all.length).toBe(1);
  });

  test("refuses an empty list, bad ids, the reserved id and duplicates", () => {
    expect(() => new ProjectionRegistry([])).toThrow("no projections");
    for (const id of ["Agenda", "to do", "1st", "", "a/b", "~a"]) {
      expect(() => new ProjectionRegistry([testProjection(id)]), id).toThrow("not a projection id");
    }
    expect(() => new ProjectionRegistry([testProjection("settings")])).toThrow("not a projection id");
    expect(() => new ProjectionRegistry([testProjection("agenda"), testProjection("agenda")])).toThrow(
      "registered twice",
    );
  });
});

describe("the production registry", () => {
  const registry = new ProjectionRegistry(PROJECTIONS);

  test("is valid, and Conversations is home", () => {
    expect(registry.home.id).toBe(DEFAULT_PROJECTION);
    expect(registry.home.name).toBe("Conversations");
  });

  test("bare wave links belong to Conversations", () => {
    expect(registry.of(waveRoute("example.com/w+abc"))?.id).toBe("conversations");
  });

  test("holds no test projection", () => {
    for (const projection of registry.all) {
      expect(["conversations", "agenda", "calendar", "notes", "map", "files"]).toContain(projection.id);
    }
  });
});
