// @vitest-environment happy-dom
// The ledger and the Web Push parts of the settings page, rendered.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test } from "vitest";

import { PushApi } from "../../platform/push/api";
import { type PushEnv, PushStore } from "../../platform/push/pushStore";
import type { PushSupport } from "../../platform/push/support";
import type { Answer } from "../../platform/request";
import type { SettingsApi } from "./settingsStore";
import { SettingsPage } from "./SettingsPage";
import { LedgerApi, LedgerStore } from "./ledgerStore";

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/** A server account: the page loads nothing of person mode. */
const NO_NODE = {} as SettingsApi;

const UNIT = { name: "Credits", decimals: 2 };

function ledgerServer(options: { balance?: number | null; device?: boolean | null } = {}) {
  const state = { balance: options.balance === undefined ? 1250 : options.balance, enabled: options.device ?? null, calls: [] as string[] };
  const entries = [
    { id: 2, amount: -5, balance_after: 1250, kind: "debit", counterparty: { account: "assistant@example.com", server: "example.com" }, note: "Answer of assistant@example.com", time: 1764760000000 },
    { id: 1, amount: 1255, balance_after: 1255, kind: "credit", counterparty: { account: "operator", server: "example.com" }, note: "", time: 1764750000000 },
  ];
  const request = async (path: string, init: { method?: string; json?: unknown } = {}): Promise<Answer> => {
    state.calls.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/ledger/settings") {
      if (state.enabled === null) {
        return { status: 404, text: "" };
      }
      if (init.method === "PUT") {
        state.enabled = (init.json as { enabled: boolean }).enabled;
      }
      return { status: 200, text: JSON.stringify({ enabled: state.enabled, unit: UNIT }) };
    }
    if (state.balance === null || state.enabled === false) {
      return { status: 404, text: "" };
    }
    if (path === "/ledger/balance") {
      return { status: 200, text: JSON.stringify({ balance: state.balance, unit: UNIT, display: "12.50 Credits" }) };
    }
    const before = new URL(path, "https://example.com").searchParams.get("before");
    const page = entries.filter((e) => before === null || e.id < Number(before)).slice(0, 1);
    return { status: 200, text: JSON.stringify({ entries: page, next_before: page[0]?.id === 2 ? 2 : null, unit: UNIT }) };
  };
  return { state, request };
}

function pushParts(support: PushSupport = "ok") {
  const rows: { id: number; endpoint: string; label: string; kinds: string[]; created_at: number }[] = [];
  let subscribed: { endpoint: string; ended: boolean } | null = null;
  let memory: string | null = null;
  const request = async (path: string, init: { method?: string; json?: unknown } = {}): Promise<Answer> => {
    const method = init.method ?? "GET";
    if (path === "/push/web/key") {
      return { status: 200, text: '{"public_key":"AQID"}' };
    }
    if (method === "POST") {
      const body = init.json as { endpoint: string; kinds: string[] };
      const row = rows.find((r) => r.endpoint === body.endpoint);
      if (row !== undefined) {
        row.kinds = body.kinds;
      } else {
        rows.push({ id: rows.length + 1, endpoint: body.endpoint, label: "Chrome on Linux", kinds: body.kinds, created_at: 1764750000000 });
      }
      return { status: 201, text: "{}" };
    }
    if (method === "DELETE") {
      const id = Number(path.split("/").pop());
      rows.splice(rows.findIndex((r) => r.id === id), 1);
      return { status: 204, text: "" };
    }
    return { status: 200, text: JSON.stringify({ subscriptions: rows }) };
  };
  const live = () =>
    subscribed === null || subscribed.ended
      ? null
      : {
          endpoint: subscribed.endpoint,
          toJSON: () => ({ endpoint: subscribed?.endpoint, keys: { p256dh: "p", auth: "a" } }),
          unsubscribe: async () => {
            if (subscribed !== null) {
              subscribed.ended = true;
            }
            return true;
          },
        };
  const env: PushEnv = {
    support,
    manager: async () => ({
      getSubscription: async () => live(),
      subscribe: async () => {
        subscribed = { endpoint: "https://push.example/1", ended: false };
        return live()!;
      },
    }),
    permission: () => "granted",
    requestPermission: async () => "granted",
    memory: { get: () => memory, set: (value) => void (memory = value) },
    setTimeout: () => null,
    clearTimeout: () => {},
  };
  return { store: new PushStore(new PushApi(request), env), rows };
}

describe("the ledger and Web Push in Settings", () => {
  let root: HTMLElement | null = null;
  afterEach(() => {
    if (root !== null) {
      render(null, root);
      root.remove();
      root = null;
    }
  });

  async function mount(props: { ledger?: LedgerStore; push?: PushStore | null; device?: boolean }) {
    root = document.createElement("div");
    document.body.append(root);
    await act(async () => {
      render(
        <SettingsPage api={NO_NODE} onClose={() => {}} device={false} address="alice@example.com" ledger={props.ledger} push={props.push} />,
        root!,
      );
    });
    await act(flush);
    return root;
  }

  const click = async (el: Element | null | undefined) => {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await act(flush);
  };

  test("with neither, the page is as before", async () => {
    const el = await mount({});
    expect(el.querySelector("[data-testid=ledger-balance]")).toBeNull();
    expect(el.querySelector("[data-section=ledger]")).toBeNull();
    expect(el.querySelector("[data-section=notifications]")).toBeNull();
    expect(el.querySelector("[data-pref=push]")).toBeNull();
    expect(el.textContent).not.toMatch(/ledger|balance/i);
  });

  test("the balance under the address, and the entries page by page", async () => {
    const { state, request } = ledgerServer();
    const el = await mount({ ledger: new LedgerStore(new LedgerApi(request), { enabled: true, device: false }) });
    const you = el.querySelector("[data-section=you]");
    expect(you?.querySelector("[data-testid=ledger-balance]")?.textContent).toBe("12.50 Credits");
    // A server: no switch.
    expect(el.querySelector("[data-section=ledger]")).toBeNull();
    expect(state.calls).toEqual(["GET /ledger/balance"]);
    await click(el.querySelector("[data-action=ledger-entries]"));
    let amounts = [...el.querySelectorAll("[data-testid=ledger-entry-amount]")].map((e) => e.textContent);
    expect(amounts).toEqual(["-0.05 Credits"]);
    expect(el.querySelector("[data-entry='2']")?.textContent).toContain("Answer of assistant@example.com");
    await click(el.querySelector("[data-action=ledger-more]"));
    amounts = [...el.querySelectorAll("[data-testid=ledger-entry-amount]")].map((e) => e.textContent);
    expect(amounts).toEqual(["-0.05 Credits", "+12.55 Credits"]);
    expect(el.querySelector("[data-entry='1']")?.textContent).toContain("Credit, operator");
    expect(el.querySelector("[data-action=ledger-more]")).toBeNull();
    await click(el.querySelector("[data-action=ledger-entries]"));
    expect(el.querySelector("[data-testid=ledger-entries]")).toBeNull();
    // The words: never the old names.
    expect(el.textContent).not.toMatch(/wallet|turns?\b/i);
  });

  test("the balance is read again when the page gets the focus back", async () => {
    const { state, request } = ledgerServer();
    const el = await mount({ ledger: new LedgerStore(new LedgerApi(request), { enabled: true, device: false }) });
    state.calls.length = 0;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(flush);
    expect(state.calls).toEqual(["GET /ledger/balance"]);
    expect(el.querySelector("[data-testid=ledger-balance]")).not.toBeNull();
  });

  test("nothing shows while the ledger is off", async () => {
    const { request } = ledgerServer({ balance: null });
    const el = await mount({ ledger: new LedgerStore(new LedgerApi(request), { enabled: true, device: false }) });
    expect(el.querySelector("[data-testid=ledger-balance]")).toBeNull();
    expect(el.querySelector("[data-section=ledger]")).toBeNull();
  });

  test("on a device: the switch turns the ledger on, and the balance appears", async () => {
    const { state, request } = ledgerServer({ device: false });
    const el = await mount({ ledger: new LedgerStore(new LedgerApi(request), { enabled: false, device: true }) });
    const box = el.querySelector<HTMLInputElement>("[data-section=ledger] [data-pref=ledger]");
    expect(box?.checked).toBe(false);
    expect(el.querySelector("[data-testid=ledger-balance]")).toBeNull();
    await click(box);
    expect(state.enabled).toBe(true);
    expect(el.querySelector<HTMLInputElement>("[data-pref=ledger]")?.checked).toBe(true);
    expect(el.querySelector("[data-testid=ledger-balance]")?.textContent).toBe("12.50 Credits");
  });

  test("the push switch, its kinds and the list of browsers", async () => {
    const { store, rows } = pushParts();
    await store.sessionStarted({ address: "alice@example.com", webPush: true, device: false });
    const el = await mount({ push: store });
    const box = () => el.querySelector<HTMLInputElement>("[data-section=notifications] [data-pref=push]");
    expect(box()?.checked).toBe(false);
    expect(el.querySelector("[data-push-kind]")).toBeNull();
    await click(box());
    expect(box()?.checked).toBe(true);
    expect(rows).toHaveLength(1);
    expect(el.querySelector("[data-testid=push-subscriptions]")?.textContent).toContain("Chrome on Linux (this browser)");
    await click(el.querySelector("[data-push-kind=reminder]"));
    expect(rows[0]?.kinds).toEqual(["message", "added"]);
    await click(el.querySelector("[data-action=remove-subscription]"));
    expect(rows).toEqual([]);
    expect(box()?.checked).toBe(false);
  });

  test("no push part when the server has no Web Push", async () => {
    const { store } = pushParts();
    await store.sessionStarted({ address: "alice@example.com", webPush: false, device: false });
    const el = await mount({ push: store });
    expect(el.querySelector("[data-section=notifications]")).toBeNull();
  });

  test("an iPhone in a browser tab is told to add the app to the Home Screen", async () => {
    const { store } = pushParts("install");
    await store.sessionStarted({ address: "alice@example.com", webPush: true, device: false });
    const el = await mount({ push: store });
    expect(el.querySelector("[data-testid=push-install]")?.textContent).toContain("Add to Home Screen");
    expect(el.querySelector("[data-pref=push]")).toBeNull();
  });
});
