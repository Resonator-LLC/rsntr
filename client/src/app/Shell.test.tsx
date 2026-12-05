// @vitest-environment happy-dom
// The shell draws the place the route names, and the projection switcher
// when there is more than one projection.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test } from "vitest";

import { App } from "./App";
import { projectionRoute } from "./route";
import { type TestServices, testProjection, testServices } from "./testing";

let root: HTMLElement | null = null;
let made: TestServices | null = null;

async function start(ids: readonly string[], fragment = ""): Promise<TestServices> {
  made = testServices(
    ids.map((id) => testProjection(id, id.charAt(0).toUpperCase() + id.slice(1))),
    { fragment },
  );
  root = document.createElement("div");
  document.body.append(root);
  const { services } = made;
  await act(async () => {
    render(<App services={services} />, root as HTMLElement);
    await services.session.start();
  });
  return made;
}

afterEach(() => {
  if (root !== null) {
    render(null, root);
    root.remove();
    root = null;
  }
  made?.services.dispose();
  made = null;
});

const place = (): string | null =>
  document.querySelector("main")?.getAttribute("data-projection") ??
  (document.querySelector(".app-body-settings") !== null ? "settings" : null);
const items = (where: "top" | "bottom"): HTMLAnchorElement[] => [
  ...document.querySelectorAll<HTMLAnchorElement>(`.switcher-${where} .switcher-item`),
];
const current = (where: "top" | "bottom"): string[] =>
  items(where)
    .filter((item) => item.getAttribute("aria-current") === "page")
    .map((item) => item.dataset.projection ?? "");

async function click(element: Element | null | undefined, init: MouseEventInit = {}): Promise<boolean> {
  expect(element).toBeTruthy();
  let unprevented = true;
  await act(async () => {
    unprevented = (element as Element).dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }),
    );
  });
  return unprevented;
}

describe("the shell with one projection", () => {
  test("shows it, and no switcher at all", async () => {
    await start(["conversations"]);
    expect(place()).toBe("conversations");
    expect(document.querySelector(".switcher")).toBeNull();
    expect(document.querySelector("nav")).toBeNull();
    // The top bar is as it was before projections: brand, slot, status.
    expect([...(document.querySelector(".topbar")?.children ?? [])].map((child) => child.className.split(" ")[0])).toEqual([
      "topbar-brand",
      "topbar-search",
      "topbar-status",
      "topbar-signout",
    ]);
  });
});

describe("the shell with several projections", () => {
  const IDS = ["conversations", "agenda", "notes"];

  test("lists them twice: in order in the top bar, turned round as the tab bar", async () => {
    await start(IDS);
    for (const where of ["top", "bottom"] as const) {
      // At the bottom the first one is last: at the right, under the thumb.
      const turn = <T,>(list: T[]): T[] => (where === "bottom" ? [...list].reverse() : list);
      expect(items(where).map((item) => item.dataset.projection)).toEqual(turn(IDS));
      expect(items(where).map((item) => item.textContent)).toEqual(turn(["Conversations", "Agenda", "Notes"]));
      expect(items(where).map((item) => item.getAttribute("href"))).toEqual(turn(["#", "#~agenda", "#~notes"]));
      expect(current(where)).toEqual(["conversations"]);
    }
    expect(document.querySelectorAll("nav[aria-label=Views]").length).toBe(2);
    // The tab bar is the last thing in the app; the other is in the top bar.
    expect(document.querySelector(".app")?.lastElementChild?.classList.contains("switcher-bottom")).toBe(true);
    expect(document.querySelector(".topbar .switcher-top")).not.toBeNull();
  });

  test("a click switches the projection, the route and the mark", async () => {
    const { services, location } = await start(IDS);
    await click(items("bottom")[1]);
    expect(place()).toBe("agenda");
    expect(location.fragment()).toBe("#~agenda");
    expect(current("top")).toEqual(["agenda"]);
    expect(current("bottom")).toEqual(["agenda"]);
    await click(items("top")[2]);
    expect(place()).toBe("notes");
    expect(services.nav.route.value).toEqual(projectionRoute("notes"));
    await click(items("top")[0]);
    expect(place()).toBe("conversations");
    expect(location.fragment()).toBe("");
  });

  test("a click on the current one goes to its top", async () => {
    const { services } = await start(IDS, "#~agenda/week:example.com/w+abc");
    expect(document.querySelector("main")?.textContent).toBe("week");
    await click(items("top")[1]);
    expect(services.nav.route.value).toEqual(projectionRoute("agenda"));
  });

  test("a modified click is left to the browser", async () => {
    const { services } = await start(IDS);
    expect(await click(items("top")[1], { ctrlKey: true })).toBe(true);
    expect(await click(items("top")[1], { metaKey: true })).toBe(true);
    expect(services.nav.route.value.place).toBe("conversations");
    expect(await click(items("top")[1])).toBe(false);
    expect(services.nav.route.value.place).toBe("agenda");
  });

  test("the route's projection is shown from the start, and after Back", async () => {
    const { location } = await start(IDS, "#~notes/a/b");
    expect(place()).toBe("notes");
    expect(document.querySelector("main")?.textContent).toBe("a/b");
    await act(() => location.visit("#~agenda"));
    expect(place()).toBe("agenda");
    await act(() => location.back());
    expect(place()).toBe("notes");
  });

  test("with a wave open the tab bar is marked as hidden on phones", async () => {
    const { services } = await start(IDS, "#~agenda");
    const bar = (): Element | null => document.querySelector(".switcher-bottom");
    expect(bar()?.classList.contains("is-detail")).toBe(false);
    await act(() => services.nav.showWave({ waveId: "example.com/w+abc", waveletId: null, blipId: null }));
    expect(bar()?.classList.contains("is-detail")).toBe(true);
    // The one in the top bar stays as it is.
    expect(document.querySelector(".switcher-top")?.classList.contains("is-detail")).toBe(false);
    await act(() => services.nav.showWave(null));
    expect(bar()?.classList.contains("is-detail")).toBe(false);
  });

  test("on the settings page no projection is current", async () => {
    const { services } = await start(IDS, "#~agenda");
    await click(document.querySelector(".topbar-settings"));
    expect(services.nav.inSettings).toBe(true);
    expect(place()).toBe("settings");
    expect(current("top")).toEqual([]);
    expect(current("bottom")).toEqual([]);
    expect(document.querySelector(".topbar-settings")?.getAttribute("aria-pressed")).toBe("true");
    // The same button closes it: home.
    await click(document.querySelector(".topbar-settings"));
    expect(place()).toBe("conversations");
  });

  test("the brand leads home", async () => {
    const { location } = await start(IDS, "#~notes/x");
    await click(document.querySelector(".topbar-brand"));
    expect(place()).toBe("conversations");
    expect(location.fragment()).toBe("");
  });

  test("signing out shows the sign-in screen; the next session reads the route again", async () => {
    const { services, location } = await start(IDS, "#~agenda");
    await act(() => services.session.signOut());
    expect(document.querySelector(".app")).toBeNull();
    expect(document.querySelector(".auth")).not.toBeNull();
    location.push("~notes");
    await act(async () => {
      await services.session.signIn("me", "password");
    });
    expect(place()).toBe("notes");
  });
});
