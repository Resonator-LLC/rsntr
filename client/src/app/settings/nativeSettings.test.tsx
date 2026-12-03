// @vitest-environment happy-dom
// The app's part of Settings, Notifications, rendered.

import { signal } from "@preact/signals";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test } from "vitest";

import { FakeApp } from "../../platform/fakeApp";
import { NativeBridge } from "../../platform/native";
import { NativeLink } from "../nativeLink";
import type { SettingsApi } from "./settingsStore";
import { SettingsPage } from "./SettingsPage";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

const NO_NODE = {} as SettingsApi;

function linkTo(app: FakeApp | null): NativeLink {
  return new NativeLink({
    bridge: new NativeBridge(app, { timeoutMs: 50 }),
    session: { phase: signal("signedIn"), epoch: signal(0) },
    planner: {
      store: { ready: signal(false), items: signal([]) },
      reminders: { nextReminders: () => [] },
      routeOf: () => null,
    },
    page: null,
  });
}

let root: HTMLElement | null = null;

async function show(link: NativeLink): Promise<HTMLElement> {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => {
    render(<SettingsPage api={NO_NODE} device={false} onClose={() => {}} native={link} />, root!);
    await flush();
  });
  return root;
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

describe("notifications of the app in Settings", () => {
  test("in a browser there is no such row", async () => {
    const el = await show(linkTo(null));
    expect(el.querySelector('[data-testid="native-notifications"]')).toBeNull();
    expect(el.querySelector('[data-section="notifications"]')).toBeNull();
  });

  test("shows the state and asks only when the button is tapped", async () => {
    const app = new FakeApp();
    const el = await show(linkTo(app));
    expect(el.querySelector('[data-testid="native-notifications"]')?.textContent).toContain("Notifications on this phone");
    expect(text(el, "native-permission")).toBe("Not asked yet");
    expect(app.asked).toBe(0);
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-action="native-allow"]')!.click();
      await flush();
    });
    expect(app.asked).toBe(1);
    expect(text(el, "native-permission")).toBe("Allowed");
    expect(el.querySelector('[data-action="native-allow"]')).toBeNull();
  });

  test("points to the system settings when the phone refuses", async () => {
    const app = new FakeApp();
    app.permission = "denied";
    const el = await show(linkTo(app));
    expect(text(el, "native-permission")).toBe("Not allowed");
    expect(el.querySelector('[data-action="native-allow"]')).toBeNull();
    expect(text(el, "native-denied")).toContain("settings of this phone");
  });
});
