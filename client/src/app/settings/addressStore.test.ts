import { describe, expect, test } from "vitest";

import { ADDRESS_TEXT, AddressApi, type AddressKind, AddressStore } from "./addressStore";
import { TOKEN, addressServer } from "./addressTesting";

function make(kind: AddressKind, options: { on?: boolean } = {}) {
  const server = addressServer(kind, options);
  const store = new AddressStore(new AddressApi(server.request, kind), () => "https://example.com");
  return { ...server, store };
}

describe("AddressStore", () => {
  test("a server that has the kind off shows nothing and is asked once", async () => {
    const { store, state } = make("calendar", { on: false });
    expect(store.state.value).toBeUndefined();
    await store.load();
    expect(store.state.value).toBeNull();
    expect(store.problem.value).toBeNull();
    expect(state.calls).toEqual(["GET /calendar/address"]);
  });

  test("makes the address and holds the whole URL once", async () => {
    const { store, state } = make("calendar");
    await store.load();
    expect(store.state.value).toEqual({ exists: false, createdAt: null });
    expect(store.fresh.value).toBeNull();
    await store.make();
    expect(store.state.value).toEqual({ exists: true, createdAt: 1795773600001 });
    expect(store.fresh.value).toBe(`https://example.com/calendar/${TOKEN.slice(0, 42)}1.ics`);
    // Reading again gives the date, never the address.
    store.forget();
    expect(store.fresh.value).toBeNull();
    await store.load();
    expect(store.state.value).toEqual({ exists: true, createdAt: 1795773600001 });
    expect(store.fresh.value).toBeNull();
    expect(state.calls).toEqual(["GET /calendar/address", "POST /calendar/address", "GET /calendar/address"]);
  });

  test("a new one replaces the old, and dropping leaves none", async () => {
    const { store } = make("inbox");
    await store.load();
    await store.make();
    const first = store.fresh.value;
    await store.make();
    expect(store.fresh.value).toBe(`https://example.com/inbox/${TOKEN.slice(0, 42)}2`);
    expect(store.fresh.value).not.toBe(first);
    expect(store.state.value?.createdAt).toBe(1795773600002);
    await store.drop();
    expect(store.state.value).toEqual({ exists: false, createdAt: null });
    expect(store.fresh.value).toBeNull();
    // Dropping what is gone already is not a problem.
    await store.drop();
    expect(store.problem.value).toBeNull();
  });

  test("tells a failure in plain words and keeps what it knew", async () => {
    const { store, state } = make("inbox");
    await store.load();
    state.fail = 500;
    await store.make();
    expect(store.problem.value).toBe(ADDRESS_TEXT.makeFailed);
    expect(store.state.value).toEqual({ exists: false, createdAt: null });
    expect(store.fresh.value).toBeNull();
    expect(store.busy.value).toBe(false);
    state.fail = null;
    await store.make();
    expect(store.problem.value).toBeNull();
    state.fail = 500;
    await store.drop();
    expect(store.problem.value).toBe(ADDRESS_TEXT.dropFailed);
    expect(store.state.value?.exists).toBe(true);
  });

  test("shows nothing as an address that is not a path of its own kind", async () => {
    for (const path of ["https://evil.example/inbox/x", "//evil.example/inbox/x", "/calendar/x.ics", "/inbox\\x", ""]) {
      const { store, state } = make("inbox");
      state.path = path;
      await store.load();
      await store.make();
      expect(store.fresh.value, path).toBeNull();
      expect(store.problem.value, path).toBe(ADDRESS_TEXT.makeFailed);
    }
  });

  test("forgets the address when the page goes", async () => {
    const { store } = make("calendar");
    await store.load();
    await store.make();
    expect(store.fresh.value).not.toBeNull();
    store.dispose();
    expect(store.fresh.value).toBeNull();
  });
});
