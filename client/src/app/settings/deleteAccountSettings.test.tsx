// @vitest-environment happy-dom
// Deleting the account in Settings, rendered.

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import { AuthError } from "../../net/errors";
import { type DeleteAccountApi, DeleteAccountSettings } from "./DeleteAccountSettings";

let root: HTMLElement | null = null;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

async function show(api: DeleteAccountApi, onDeleted: () => void): Promise<HTMLElement> {
  root = document.createElement("div");
  document.body.append(root);
  await act(async () => {
    render(<DeleteAccountSettings api={api} address="alice@example.com" onDeleted={onDeleted} />, root!);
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

async function type(el: HTMLElement, value: string): Promise<void> {
  const input = el.querySelector<HTMLInputElement>("input[name=delete-password]");
  if (input === null) throw new Error("no password field");
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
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

describe("DeleteAccountSettings", () => {
  it("asks for the password before anything is deleted, and can be cancelled", async () => {
    const calls: string[] = [];
    const el = await show({ deleteAccount: async (password) => void calls.push(password) }, () => calls.push("gone"));
    expect(el.querySelector("form")).toBeNull();
    await press(el, "delete-account");
    expect(el.textContent).toContain("cannot be undone");
    const confirm = el.querySelector<HTMLButtonElement>("[data-action=confirm-delete-account]")!;
    expect(confirm.disabled).toBe(true);
    await press(el, "cancel-delete-account");
    expect(el.querySelector("form")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("says the server's words for a wrong password and keeps the form", async () => {
    let gone = false;
    const api: DeleteAccountApi = {
      deleteAccount: async () => {
        throw new AuthError({ kind: "invalidCredentials", message: "The current password is not correct" });
      },
    };
    const el = await show(api, () => {
      gone = true;
    });
    await press(el, "delete-account");
    await type(el, "nope");
    await press(el, "confirm-delete-account");
    expect(el.querySelector("[data-testid=delete-account-problem]")?.textContent).toBe(
      "The current password is not correct",
    );
    expect(gone).toBe(false);
  });

  it("deletes with the password and then tells the page", async () => {
    const calls: string[] = [];
    const el = await show({ deleteAccount: async (password) => void calls.push(password) }, () => calls.push("gone"));
    await press(el, "delete-account");
    await type(el, "my password");
    await press(el, "confirm-delete-account");
    expect(calls).toEqual(["my password", "gone"]);
  });
});
