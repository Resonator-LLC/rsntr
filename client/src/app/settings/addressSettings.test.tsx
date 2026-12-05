// @vitest-environment happy-dom
// The calendar and inbox addresses of the settings page, rendered.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test } from "vitest";

import { AddressApi, type AddressKind, AddressStore } from "./addressStore";
import { addressServer } from "./addressTesting";
import type { SettingsApi } from "./settingsStore";
import { SettingsPage } from "./SettingsPage";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const NO_NODE = {} as SettingsApi;

function storeOf(kind: AddressKind, on = true) {
  const server = addressServer(kind, { on });
  return { ...server, store: new AddressStore(new AddressApi(server.request, kind), () => "https://example.com") };
}

let root: HTMLElement | null = null;

async function show(stores: { calendar?: AddressStore; inbox?: AddressStore }): Promise<HTMLElement> {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => {
    render(
      <SettingsPage api={NO_NODE} device={false} onClose={() => {}} calendarAddress={stores.calendar} inboxAddress={stores.inbox} />,
      root!,
    );
    await flush();
  });
  return root;
}

async function click(el: HTMLElement, action: string): Promise<void> {
  await act(async () => {
    el.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click();
    await flush();
  });
}

afterEach(() => {
  if (root !== null) {
    render(null, root);
    root.remove();
    root = null;
  }
});

const text = (el: HTMLElement, testId: string): string | null =>
  el.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null;

describe("the addresses in Settings", () => {
  test("nothing shows where the server has neither", async () => {
    const el = await show({});
    expect(el.querySelector('[data-section="integrations"]')).toBeNull();
    const off = storeOf("calendar", false);
    const again = await show({ calendar: off.store });
    expect(again.querySelector('[data-section="integrations"]')).toBeNull();
  });

  test("only the kind the server has on shows", async () => {
    const calendar = storeOf("calendar");
    const inbox = storeOf("inbox", false);
    const el = await show({ calendar: calendar.store, inbox: inbox.store });
    expect(el.querySelector('[data-address="calendar"]')).not.toBeNull();
    expect(el.querySelector('[data-address="inbox"]')).toBeNull();
  });

  test("make shows the whole address once, with the words that it is not shown again", async () => {
    const { store } = storeOf("calendar");
    const el = await show({ calendar: store });
    expect(text(el, "calendar-address-state")).toBe("None");
    expect(el.querySelector('[data-action="calendar-address-renew"]')).toBeNull();
    await click(el, "calendar-address-make");
    const url = text(el, "calendar-address-url")!;
    expect(url).toMatch(/^https:\/\/example\.com\/calendar\/[A-Za-z0-9_-]{43}\.ics$/);
    expect(text(el, "calendar-address-fresh")).toContain("It is not shown again");
    expect(el.querySelector('[data-action="calendar-address-copy"]')).not.toBeNull();
    expect(text(el, "calendar-address-state")).toMatch(/^Made on /);
    await click(el, "calendar-address-done");
    expect(el.querySelector('[data-testid="calendar-address-url"]')).toBeNull();
    // Nothing of the address is left in the page.
    expect(el.innerHTML).not.toContain(url.slice(url.lastIndexOf("/") + 1, -4));
  });

  test("a new one needs a yes after the warning, and can be called off", async () => {
    const { store, state } = storeOf("inbox");
    await store.make();
    store.forget();
    const el = await show({ inbox: store });
    expect(text(el, "inbox-address-state")).toMatch(/^Made on /);
    await click(el, "inbox-address-renew");
    expect(text(el, "inbox-address-confirm")).toContain("The old address stops working at once");
    expect(state.made).toBe(1);
    await click(el, "inbox-address-cancel");
    expect(state.made).toBe(1);
    expect(el.querySelector('[data-testid="inbox-address-confirm"]')).toBeNull();
    await click(el, "inbox-address-renew");
    await click(el, "inbox-address-confirm");
    expect(state.made).toBe(2);
    expect(text(el, "inbox-address-url")).toMatch(/^https:\/\/example\.com\/inbox\/[A-Za-z0-9_-]{43}$/);
  });

  test("drop needs a yes and leaves none", async () => {
    const { store, state } = storeOf("calendar");
    await store.make();
    const el = await show({ calendar: store });
    await click(el, "calendar-address-drop");
    expect(state.createdAt).not.toBeNull();
    await click(el, "calendar-address-confirm");
    expect(state.createdAt).toBeNull();
    expect(text(el, "calendar-address-state")).toBe("None");
    expect(el.querySelector('[data-testid="calendar-address-url"]')).toBeNull();
    expect(el.querySelector('[data-action="calendar-address-make"]')).not.toBeNull();
  });

  test("the inbox address comes with what to do with it", async () => {
    const { store } = storeOf("inbox");
    const el = await show({ inbox: store });
    // Not before there is an address.
    expect(el.querySelector('[data-testid="inbox-recipes"]')).toBeNull();
    await click(el, "inbox-address-make");
    const recipes = text(el, "inbox-recipes")!;
    expect(recipes).toContain("curl -d 'buy milk' https://example.com/inbox/");
    expect(recipes).toContain("Get Contents of URL");
    await click(el, "inbox-address-done");
    // Later the recipes stay, without the address.
    expect(text(el, "inbox-recipes")).toContain("curl -d 'buy milk' <address>");
  });

  test("a failure is told", async () => {
    const { store, state } = storeOf("calendar");
    const el = await show({ calendar: store });
    state.fail = 500;
    await click(el, "calendar-address-make");
    expect(text(el, "calendar-address-problem")).toBe("Could not make the address. Try again.");
    expect(el.querySelector('[data-testid="calendar-address-url"]')).toBeNull();
  });
});
