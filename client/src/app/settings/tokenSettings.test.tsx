// @vitest-environment happy-dom
// The access tokens in Settings, rendered.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import type { AccessToken, TokensService } from "../../net/http";
import { TokenSettings, scopesText, timesText } from "./TokenSettings";

let root: HTMLElement | null = null;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

async function show(api: TokensService): Promise<HTMLElement> {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => {
    render(<TokenSettings api={api} />, root!);
    await flush();
  });
  return root;
}

async function press(el: HTMLElement, label: string): Promise<void> {
  const button = [...el.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label,
  );
  if (button === undefined) throw new Error(`no button ${label}`);
  await act(async () => {
    button.click();
    await flush();
  });
}

const rows = (el: HTMLElement): number => el.querySelectorAll("[role=listitem]").length;
const said = (el: HTMLElement): string => el.querySelector("[data-testid=tokens-said]")?.textContent ?? "";

afterEach(() => {
  if (root !== null) {
    render(null, root);
    root.remove();
    root = null;
  }
});

const DAY = 24 * 60 * 60 * 1000;
const token = (id: number, name: string, more: Partial<AccessToken> = {}): AccessToken => ({
  id,
  name,
  scopes: ["read"],
  createdAt: 10 * DAY,
  expiresAt: null,
  lastUsedAt: null,
  ...more,
});

class FakeTokens implements TokensService {
  revoked: number[] = [];
  failing = false;
  constructor(public tokens: AccessToken[]) {}
  list(): Promise<readonly AccessToken[]> {
    return Promise.resolve([...this.tokens]);
  }
  revoke(id: number): Promise<void> {
    if (this.failing) return Promise.reject(new Error("no"));
    this.revoked.push(id);
    this.tokens = this.tokens.filter((t) => t.id !== id);
    return Promise.resolve();
  }
}

describe("the words of a token", () => {
  it("says what it may do", () => {
    expect(scopesText(["read"])).toBe("May read");
    expect(scopesText(["read", "write", "sql"])).toBe("May read, change, run queries");
    expect(scopesText([])).toBe("May do nothing");
  });

  it("says when it was made, used and ends", () => {
    const day = (ms: number): string => new Date(ms).toLocaleDateString();
    expect(timesText(token(1, "a"), 20 * DAY)).toBe(`Made ${day(10 * DAY)}, never used`);
    expect(timesText(token(1, "a", { lastUsedAt: 12 * DAY, expiresAt: 30 * DAY }), 20 * DAY)).toBe(
      `Made ${day(10 * DAY)}, last used ${day(12 * DAY)}, ends ${day(30 * DAY)}`,
    );
    expect(timesText(token(1, "a", { expiresAt: 15 * DAY }), 20 * DAY)).toContain("expired");
  });
});

describe("TokenSettings", () => {
  it("lists the tokens and revokes one after asking", async () => {
    const api = new FakeTokens([token(1, "Files mount"), token(2, "Script", { scopes: ["read", "write"] })]);
    const el = await show(api);
    expect(rows(el)).toBe(2);
    expect(el.textContent).toContain("May read, change.");

    await press(el, "Revoke Files mount");
    expect(api.revoked).toEqual([]);
    await press(el, "Keep");
    await press(el, "Revoke Files mount");
    await press(el, "Revoke");
    expect(api.revoked).toEqual([1]);
    expect(rows(el)).toBe(1);
    expect(said(el)).toBe("Files mount was revoked.");
  });

  it("says so when there are none, and when one cannot be revoked", async () => {
    const none = await show(new FakeTokens([]));
    expect(none.querySelector("[data-testid=tokens-none]")).not.toBeNull();
    render(null, none);
    none.remove();

    const api = new FakeTokens([token(3, "Old")]);
    api.failing = true;
    const el = await show(api);
    await press(el, "Revoke Old");
    await press(el, "Revoke");
    expect(said(el)).toBe("Old could not be revoked.");
    expect(rows(el)).toBe(1);
  });
});
