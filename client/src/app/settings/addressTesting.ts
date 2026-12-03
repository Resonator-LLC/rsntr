// A stand-in for the server's routes of a secret address, for unit tests.
// Not used by the application.

import type { Answer, RequestInitLike } from "../../platform/request";
import type { AddressKind } from "./addressStore";

export const TOKEN = "A".repeat(43);

/** A server with one address of a kind, as docs/inbox-address.md describes the routes. */
export function addressServer(kind: AddressKind, options: { on?: boolean } = {}) {
  const state = {
    on: options.on ?? true,
    createdAt: null as number | null,
    made: 0,
    calls: [] as string[],
    fail: null as number | null,
    path: null as string | null,
  };
  const suffix = kind === "calendar" ? ".ics" : "";
  const request = async (path: string, init: RequestInitLike = {}): Promise<Answer> => {
    const method = init.method ?? "GET";
    state.calls.push(`${method} ${path}`);
    if (!state.on || path !== `/${kind}/address`) {
      return { status: 404, text: "" };
    }
    if (state.fail !== null) {
      return { status: state.fail, text: '{"status":"FAILED","message":"No"}' };
    }
    if (method === "GET") {
      return { status: 200, text: JSON.stringify({ exists: state.createdAt !== null, created_at: state.createdAt }) };
    }
    if (method === "POST") {
      state.made++;
      state.createdAt = 1795773600000 + state.made;
      const made = state.path ?? `/${kind}/${TOKEN.slice(0, 42)}${state.made}${suffix}`;
      return { status: 200, text: JSON.stringify({ path: made, created_at: state.createdAt }) };
    }
    if (state.createdAt === null) {
      return { status: 404, text: `{"status":"FAILED","message":"No ${kind} address"}` };
    }
    state.createdAt = null;
    return { status: 204, text: "" };
  };
  return { state, request };
}
