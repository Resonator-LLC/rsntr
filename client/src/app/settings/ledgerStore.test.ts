import { describe, expect, it } from "vitest";

import type { Answer } from "../../platform/request";
import {
  ENTRIES_PAGE,
  LEDGER_TEXT,
  LedgerApi,
  type LedgerEntry,
  LedgerStore,
  amountDigits,
  amountText,
  balanceText,
  entryAmountText,
  entryText,
} from "./ledgerStore";

const UNIT = { name: "Credits", decimals: 2 };

function entryJson(id: number, amount: number, balanceAfter: number, note = "") {
  return {
    id,
    account: "alice@example.com",
    amount,
    balance_after: balanceAfter,
    kind: amount < 0 ? "debit" : "credit",
    counterparty: { account: amount < 0 ? "assistant@example.com" : "operator", server: "example.com" },
    caller: amount < 0 ? "node" : "operator",
    reference: `ref-${id}`,
    note,
    time: 1764760000000 + id,
  };
}

/** The ledger routes in memory. */
class FakeLedger {
  /** null: the ledger is off (404). */
  balance: number | null = 1250;
  entries = [entryJson(3, -5, 1250, "Answer of assistant@example.com"), entryJson(2, 255, 1255), entryJson(1, 1000, 1000, "launch grant")];
  /** null: a server, no switch (404). */
  enabled: boolean | null = null;
  pageSize = 2;
  down = false;
  readonly calls: string[] = [];

  request = async (path: string, options: { method?: string; json?: unknown } = {}): Promise<Answer> => {
    const method = options.method ?? "GET";
    this.calls.push(`${method} ${path}`);
    if (this.down) {
      throw new Error("network");
    }
    const url = new URL(path, "https://example.com");
    if (url.pathname === "/ledger/settings") {
      if (this.enabled === null) {
        return { status: 404, text: "" };
      }
      if (method === "PUT") {
        this.enabled = (options.json as { enabled: boolean }).enabled;
      }
      return { status: 200, text: JSON.stringify({ enabled: this.enabled, unit: UNIT }) };
    }
    if (this.balance === null || this.enabled === false) {
      return { status: 404, text: "" };
    }
    if (url.pathname === "/ledger/balance") {
      return {
        status: 200,
        text: JSON.stringify({ account: "alice@example.com", server: "example.com", balance: this.balance, unit: UNIT, display: "12.50 Credits" }),
      };
    }
    if (url.pathname === "/ledger/entries") {
      const before = url.searchParams.get("before");
      const older = this.entries.filter((e) => before === null || e.id < Number(before));
      const page = older.slice(0, this.pageSize);
      const last = page[page.length - 1];
      return {
        status: 200,
        text: JSON.stringify({
          account: "alice@example.com",
          entries: page,
          next_before: older.length > page.length && last !== undefined ? last.id : null,
          unit: UNIT,
        }),
      };
    }
    return { status: 500, text: "" };
  };
}

function setup(options: { enabled?: boolean; device?: boolean } = {}) {
  const server = new FakeLedger();
  const store = new LedgerStore(new LedgerApi(server.request), { enabled: options.enabled ?? true, device: options.device ?? false });
  return { server, store };
}

describe("ledger text", () => {
  it("writes amounts in the unit's decimals, as the server does", () => {
    expect(amountDigits(1250, 2)).toBe("12.50");
    expect(amountDigits(5, 2)).toBe("0.05");
    expect(amountDigits(-5, 2)).toBe("-0.05");
    expect(amountDigits(0, 2)).toBe("0.00");
    expect(amountDigits(1250, 0)).toBe("1250");
    expect(amountDigits(-1234567, 3)).toBe("-1234.567");
    expect(amountText(1250, UNIT)).toBe("12.50 Credits");
    expect(amountText(1250, { name: "", decimals: 0 })).toBe("1250");
  });

  it("shows the server's own text for a balance when there is one", () => {
    expect(balanceText({ balance: 1250, unit: UNIT, display: "12.50 Credits" })).toBe("12.50 Credits");
    expect(balanceText({ balance: 1250, unit: UNIT, display: "" })).toBe("12.50 Credits");
    expect(balanceText({ balance: 7, unit: { name: "", decimals: 0 }, display: "" })).toBe("7");
  });

  it("gives a credit its plus sign", () => {
    expect(entryAmountText({ amount: 500 }, UNIT)).toBe("+5.00 Credits");
    expect(entryAmountText({ amount: -5 }, UNIT)).toBe("-0.05 Credits");
  });

  it("names an entry by its note, else by its kind and the other side", () => {
    const entry: LedgerEntry = { id: 1, amount: -5, balanceAfter: 0, kind: "debit", counterparty: "assistant@example.com", note: "", time: 0 };
    expect(entryText({ ...entry, note: " Answer of assistant@example.com " })).toBe("Answer of assistant@example.com");
    expect(entryText(entry)).toBe("Debit, assistant@example.com");
    expect(entryText({ ...entry, kind: "", counterparty: "" })).toBe("Entry");
  });

  it("never names the unit itself", async () => {
    // The unit's name comes from the server only.
    const { store, server } = setup();
    server.balance = 3;
    await store.load();
    expect(store.unit).toEqual(UNIT);
  });
});

describe("LedgerStore", () => {
  it("reads the balance when shown", async () => {
    const { store, server } = setup();
    await store.load();
    expect(store.balance.value).toEqual({ balance: 1250, unit: UNIT, display: "12.50 Credits" });
    expect(store.entries.value).toBeNull();
    // A server has no switch, and is not asked for one.
    expect(server.calls).toEqual(["GET /ledger/balance"]);
    expect(store.settings.value).toBeNull();
  });

  it("asks nothing when the session says the ledger is off", async () => {
    const { store, server } = setup({ enabled: false });
    await store.load();
    expect(server.calls).toEqual([]);
    expect(store.balance.value).toBeNull();
  });

  it("shows nothing when the ledger went off meanwhile", async () => {
    const { store, server } = setup();
    server.balance = null;
    await store.load();
    expect(store.balance.value).toBeNull();
    expect(store.problem.value).toBeNull();
  });

  it("pages through the entries with next_before", async () => {
    const { store, server } = setup();
    await store.load();
    await store.showEntries();
    expect(store.entries.value?.map((e) => e.id)).toEqual([3, 2]);
    expect(store.more.value).toBe(true);
    await store.loadMore();
    expect(store.entries.value?.map((e) => e.id)).toEqual([3, 2, 1]);
    expect(store.more.value).toBe(false);
    expect(server.calls.slice(1)).toEqual([
      `GET /ledger/entries?limit=${ENTRIES_PAGE}`,
      `GET /ledger/entries?limit=${ENTRIES_PAGE}&before=2`,
    ]);
    expect(store.entries.value?.[0]).toMatchObject({ amount: -5, balanceAfter: 1250, counterparty: "assistant@example.com" });
    // Nothing more to read: no request.
    await store.loadMore();
    expect(server.calls).toHaveLength(3);
    store.hideEntries();
    expect(store.entries.value).toBeNull();
  });

  it("refreshes the balance, and the entries while they are shown", async () => {
    const { store, server } = setup();
    await store.load();
    server.balance = 1245;
    server.entries.unshift(entryJson(4, -5, 1245));
    await store.refresh();
    expect(store.balance.value?.balance).toBe(1245);
    expect(store.entries.value).toBeNull();
    await store.showEntries();
    server.entries.unshift(entryJson(5, -5, 1240));
    await store.refresh();
    expect(store.entries.value?.map((e) => e.id)).toEqual([5, 4]);
  });

  it("keeps what it shows when a refresh fails, and says so when the first read fails", async () => {
    const { store, server } = setup();
    await store.load();
    server.down = true;
    await store.refresh();
    expect(store.balance.value?.balance).toBe(1250);
    expect(store.problem.value).toBeNull();
    await store.showEntries();
    expect(store.problem.value).toBe(LEDGER_TEXT.failed);
    expect(store.busy.value).toBe(false);

    const failing = setup();
    failing.server.down = true;
    await failing.store.load();
    expect(failing.store.problem.value).toBe(LEDGER_TEXT.failed);
  });

  it("on a device reads the switch, and the balance only while it is on", async () => {
    const { store, server } = setup({ enabled: false, device: true });
    server.enabled = false;
    await store.load();
    expect(store.settings.value).toEqual({ enabled: false, unit: UNIT });
    expect(store.balance.value).toBeNull();
    expect(server.calls).toEqual(["GET /ledger/settings"]);
    await store.setEnabled(true);
    expect(server.calls.slice(1)).toEqual(["PUT /ledger/settings", "GET /ledger/balance"]);
    expect(store.settings.value?.enabled).toBe(true);
    expect(store.balance.value?.balance).toBe(1250);
    await store.setEnabled(false);
    expect(store.settings.value?.enabled).toBe(false);
    expect(store.balance.value).toBeNull();
  });

  it("on a device the switch wins over what the session said", async () => {
    const { store, server } = setup({ enabled: true, device: true });
    server.enabled = false;
    await store.load();
    expect(store.balance.value).toBeNull();
    expect(server.calls).toEqual(["GET /ledger/settings"]);
  });

  it("says so when the switch cannot be changed", async () => {
    const { store, server } = setup({ enabled: false, device: true });
    server.enabled = false;
    await store.load();
    server.down = true;
    await store.setEnabled(true);
    expect(store.problem.value).toBe(LEDGER_TEXT.switchFailed);
    expect(store.settings.value?.enabled).toBe(false);
  });

  it("writes nothing after it was disposed", async () => {
    const { store } = setup();
    store.dispose();
    await store.load();
    expect(store.balance.value).toBeNull();
  });
});
