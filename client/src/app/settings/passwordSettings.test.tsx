// @vitest-environment happy-dom
// Changing the password in Settings, rendered.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import { AuthError } from "../../net/errors";
import { type PasswordApi, PasswordSettings, passwordProblem } from "./PasswordSettings";

let root: HTMLElement | null = null;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

async function show(api: PasswordApi): Promise<HTMLElement> {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => {
    render(<PasswordSettings api={api} address="alice@example.com" />, root!);
    await flush();
  });
  return root;
}

async function press(el: HTMLElement, action: string): Promise<void> {
  const button = el.querySelector<HTMLButtonElement>(`[data-action=${action}]`);
  if (button === null) throw new Error(`no button ${action}`);
  await act(async () => {
    button.click();
    await flush();
  });
}

async function type(el: HTMLElement, name: string, value: string): Promise<void> {
  const input = el.querySelector<HTMLInputElement>(`input[name=${name}]`);
  if (input === null) throw new Error(`no field ${name}`);
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
}

async function fill(el: HTMLElement, current: string, next: string, again: string): Promise<void> {
  await type(el, "current-password", current);
  await type(el, "new-password", next);
  await type(el, "new-password-again", again);
}

const problem = (el: HTMLElement): string => el.querySelector("[data-testid=password-problem]")?.textContent ?? "";
const said = (el: HTMLElement): string => el.querySelector("[data-testid=password-said]")?.textContent ?? "";
const save = (el: HTMLElement): HTMLButtonElement => el.querySelector<HTMLButtonElement>("[data-action=save-password]")!;

afterEach(() => {
  if (root !== null) {
    render(null, root);
    root.remove();
    root = null;
  }
});

/** An API that records what it was asked and answers as told. */
function api(answer: () => Promise<number>): PasswordApi & { readonly calls: [string, string][] } {
  const calls: [string, string][] = [];
  return {
    calls,
    changePassword: (current, next) => {
      calls.push([current, next]);
      return answer();
    },
  };
}

describe("the password in Settings", () => {
  it("is a row with a button until it is opened; the form names the account for password managers", async () => {
    const el = await show(api(() => Promise.resolve(0)));
    expect(el.querySelector("form")).toBe(null);
    await press(el, "change-password");
    expect(el.querySelector("form")).not.toBe(null);
    expect(el.querySelector<HTMLInputElement>("input[autocomplete=username]")?.value).toBe("alice@example.com");
    expect(el.querySelector("input[name=current-password]")?.getAttribute("autocomplete")).toBe("current-password");
    expect(el.querySelector("input[name=new-password]")?.getAttribute("autocomplete")).toBe("new-password");
    // Nothing to send yet.
    expect(save(el).disabled).toBe(true);
  });

  it("changes the password and says where else the account was signed out", async () => {
    const server = api(() => Promise.resolve(2));
    const el = await show(server);
    await press(el, "change-password");
    await fill(el, "old one", "new one", "new one");
    expect(save(el).disabled).toBe(false);
    await press(el, "save-password");
    expect(server.calls).toEqual([["old one", "new one"]]);
    // Back to the row, with what happened; the passwords are gone.
    expect(el.querySelector("form")).toBe(null);
    expect(said(el)).toBe("Your password is changed. You were signed out in 2 other places.");
    await press(el, "change-password");
    expect(el.querySelector<HTMLInputElement>("input[name=current-password]")?.value).toBe("");
    expect(said(el)).toBe("");
  });

  it("says one other place, or none", async () => {
    let count = 1;
    const el = await show(api(() => Promise.resolve(count)));
    await press(el, "change-password");
    await fill(el, "a", "b", "b");
    await press(el, "save-password");
    expect(said(el)).toBe("Your password is changed. You were signed out in one other place.");
    count = 0;
    await press(el, "change-password");
    await fill(el, "b", "c", "c");
    await press(el, "save-password");
    expect(said(el)).toBe("Your password is changed.");
  });

  it("does not ask the server when the new passwords differ or nothing changes", async () => {
    const server = api(() => Promise.resolve(0));
    const el = await show(server);
    await press(el, "change-password");
    await fill(el, "old one", "new one", "new two");
    await press(el, "save-password");
    expect(problem(el)).toBe("The two new passwords are not the same.");
    await fill(el, "same", "same", "same");
    await press(el, "save-password");
    expect(problem(el)).toBe("The new password is the same as the current one.");
    expect(server.calls).toEqual([]);
  });

  it("shows the server's refusal and keeps the form", async () => {
    const el = await show(
      api(() =>
        Promise.reject(new AuthError({ kind: "invalidCredentials", message: "The current password is not correct" })),
      ),
    );
    await press(el, "change-password");
    await fill(el, "wrong", "new one", "new one");
    await press(el, "save-password");
    expect(problem(el)).toBe("The current password is not correct");
    expect(el.querySelector<HTMLInputElement>("input[name=new-password]")?.value).toBe("new one");
    // Cancel forgets what was typed.
    await press(el, "cancel-password");
    expect(el.querySelector("form")).toBe(null);
    await press(el, "change-password");
    expect(el.querySelector<HTMLInputElement>("input[name=new-password]")?.value).toBe("");
    expect(problem(el)).toBe("");
  });

  it("puts refusals into words", () => {
    expect(passwordProblem(new AuthError({ kind: "rateLimited", retryAfterSecs: 8, message: "" }))).toBe(
      "Too many attempts. Try again in 8 seconds.",
    );
    expect(passwordProblem(new AuthError({ kind: "rateLimited", retryAfterSecs: null, message: "" }))).toBe(
      "Too many attempts. Try again later.",
    );
    expect(passwordProblem(new AuthError({ kind: "badRequest", message: "Password is too long" }))).toBe(
      "Password is too long",
    );
    expect(passwordProblem(new AuthError({ kind: "unauthorized", message: "Not logged in" }))).toBe(
      "You are signed out. Sign in and try again.",
    );
    expect(passwordProblem(new Error("network"))).toBe("The password could not be changed. Please try again.");
  });
});
