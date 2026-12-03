// The calendar address and the inbox address in Settings: make one, see
// it once with Copy, "made on <date>", make a new one after a warning,
// drop it. What the page must offer is listed in docs/inbox-address.md.

import { useEffect, useRef, useState } from "preact/hooks";

import { copyText } from "../clipboard";
import type { AddressKind, AddressStore } from "./addressStore";

const TEXT: Record<AddressKind, { readonly name: string; readonly what: string; readonly who: string }> = {
  calendar: {
    name: "Calendar address",
    what: "A secret address that gives your dated items as a calendar file. Subscribe to it from Google Calendar, Apple Calendar and others.",
    who: "Whoever has the address can read your dated items.",
  },
  inbox: {
    name: "Inbox address",
    what: "A secret address. What is posted there becomes an item of yours: a text, a link, a picture or a file.",
    who: "Whoever has the address can add items to your account.",
  },
};

function madeOn(time: number | null): string {
  return time === null || time <= 0
    ? "You have one."
    : `Made on ${new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" })}`;
}

/** Reads the addresses when the page shows them, and forgets a shown address when it goes. */
export function useAddresses(stores: readonly AddressStore[]): void {
  useEffect(() => {
    for (const store of stores) {
      void store.load();
    }
    return () => {
      for (const store of stores) {
        store.dispose();
      }
    };
  }, [stores]);
}

/** Whether a store has anything to show: the server has its kind on. */
export function addressShown(store: AddressStore | undefined): store is AddressStore {
  return store !== undefined && store.state.value != null;
}

/** The address just made: whole, selectable, with Copy. It is not shown again. */
function FreshAddress({ store, address }: { readonly store: AddressStore; readonly address: string }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const copy = async (): Promise<void> => {
    setCopied((await copyText(address, textRef.current)) ? "yes" : "failed");
    setTimeout(() => setCopied(null), 1500);
  };
  return (
    <div class="settings-fresh-address" role="status" data-testid={`${store.kind}-address-fresh`}>
      <div class="settings-row settings-address-row">
        <div class="settings-row-main">
          <span>Your new address</span>
          <span ref={textRef} class="settings-row-sub settings-mono settings-address" data-testid={`${store.kind}-address-url`}>
            {address}
          </span>
        </div>
        <button type="button" class="btn settings-copy" data-action={`${store.kind}-address-copy`} onClick={() => void copy()}>
          {copied === "yes" ? "Copied" : copied === "failed" ? "Select and copy" : "Copy"}
        </button>
      </div>
      <p class="settings-help">
        Copy it now and keep it. It is not shown again: the server does not keep it. If you lose it, make a new one.
      </p>
      {store.kind === "inbox" ? <InboxRecipes address={address} /> : null}
      <div class="settings-row">
        <span class="settings-row-main" />
        <button type="button" class="btn" data-action={`${store.kind}-address-done`} onClick={store.forget}>
          I have copied it
        </button>
      </div>
    </div>
  );
}

/** What to do with an inbox address, in two lines. */
function InboxRecipes({ address }: { readonly address: string | null }) {
  return (
    <div class="settings-help" data-testid="inbox-recipes">
      <p>How to use it:</p>
      <ul>
        <li>
          From a script: <code class="settings-mono">curl -d 'buy milk' {address ?? "<address>"}</code>. The first line is
          the item's title.
        </li>
        <li>
          On an iPhone or iPad: a shortcut with "Get Contents of URL", the method POST and a form with the fields{" "}
          <code class="settings-mono">text</code> and <code class="settings-mono">file</code>, switched on for the Share Sheet.
        </li>
        <li>From anything else that can post to a web address: a text, a JSON object with title, text and url, or a file.</li>
      </ul>
    </div>
  );
}

export function AddressSettings({ store }: { readonly store: AddressStore }) {
  // What the person is about to confirm: a new address in place of the old, or none.
  const [asking, setAsking] = useState<"renew" | "drop" | null>(null);
  const state = store.state.value;
  if (state == null) {
    return null;
  }
  const { kind } = store;
  const text = TEXT[kind];
  const busy = store.busy.value;
  const fresh = store.fresh.value;
  const problem = store.problem.value;
  const confirm = (): void => {
    const what = asking;
    setAsking(null);
    void (what === "drop" ? store.drop() : store.make());
  };
  return (
    <div data-address={kind}>
      <div class="settings-row">
        <div class="settings-row-main">
          <span>{text.name}</span>
          <span class="settings-row-sub" data-testid={`${kind}-address-state`}>
            {state.exists ? madeOn(state.createdAt) : "None"}
          </span>
        </div>
        {asking !== null ? null : state.exists ? (
          <div class="settings-row-actions">
            <button type="button" class="btn" data-action={`${kind}-address-renew`} disabled={busy} onClick={() => setAsking("renew")}>
              Make a new one
            </button>
            <button type="button" class="btn btn-ghost" data-action={`${kind}-address-drop`} disabled={busy} onClick={() => setAsking("drop")}>
              Drop
            </button>
          </div>
        ) : (
          <button type="button" class="btn" data-action={`${kind}-address-make`} disabled={busy} onClick={() => void store.make()}>
            Make
          </button>
        )}
      </div>
      {asking !== null ? (
        <div class="settings-row" role="alert" data-testid={`${kind}-address-confirm`}>
          <span class="settings-row-main">
            {asking === "renew"
              ? "The old address stops working at once. Everything that uses it must get the new one."
              : "The address stops working at once."}
          </span>
          <div class="settings-row-actions">
            <button type="button" class="btn btn-primary" data-action={`${kind}-address-confirm`} onClick={confirm}>
              {asking === "renew" ? "Make a new one" : "Drop it"}
            </button>
            <button type="button" class="btn btn-ghost" data-action={`${kind}-address-cancel`} onClick={() => setAsking(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {problem !== null ? (
        <p class="settings-help" role="alert" data-testid={`${kind}-address-problem`}>
          {problem}
        </p>
      ) : null}
      {fresh !== null ? <FreshAddress store={store} address={fresh} /> : null}
      <p class="settings-help">
        {text.what} {text.who}
      </p>
      {kind === "inbox" && fresh === null && state.exists ? <InboxRecipes address={null} /> : null}
    </div>
  );
}
