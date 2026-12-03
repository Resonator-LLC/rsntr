// The ledger in Settings: the balance and its entries under "You", and
// on a device the switch that turns the ledger on and off.

import { useEffect, useState } from "preact/hooks";

import { type LedgerStore, balanceText, entryAmountText, entryText } from "./ledgerStore";

/** Reads the ledger when shown, and again when the page gets the focus back. */
export function useLedger(store: LedgerStore | undefined): void {
  useEffect(() => {
    if (store === undefined) {
      return;
    }
    void store.load();
    const refresh = (): void => {
      if (document.visibilityState === "visible") {
        void store.refresh();
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      store.dispose();
    };
  }, [store]);
}

function entryDate(time: number): string {
  if (time <= 0) {
    return "";
  }
  return new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The balance row and the list of entries. Nothing while the ledger is off. */
export function LedgerBalance({ store }: { readonly store: LedgerStore }) {
  const balance = store.balance.value;
  if (balance === null) {
    return null;
  }
  const entries = store.entries.value;
  const busy = store.busy.value;
  const problem = store.problem.value;
  return (
    <>
      <div class="settings-row" data-testid="ledger-balance-row">
        <div class="settings-row-main">
          <span>Balance</span>
          <span class="settings-row-sub" data-testid="ledger-balance">
            {balanceText(balance)}
          </span>
        </div>
        <button
          type="button"
          class="btn"
          data-action="ledger-entries"
          aria-expanded={entries !== null}
          disabled={busy}
          onClick={() => (entries === null ? void store.showEntries() : store.hideEntries())}
        >
          {entries === null ? "Entries" : "Hide entries"}
        </button>
      </div>
      {problem !== null ? (
        <p class="settings-help" role="alert" data-testid="ledger-problem">
          {problem}
        </p>
      ) : null}
      {entries === null ? null : entries.length === 0 ? (
        <p class="settings-help" data-testid="ledger-no-entries">
          No entries yet.
        </p>
      ) : (
        <>
          <ul class="settings-list" data-testid="ledger-entries" aria-label="Ledger entries">
            {entries.map((entry) => (
              <li class="settings-row" key={entry.id} data-entry={entry.id}>
                <div class="settings-row-main">
                  <span>{entryText(entry)}</span>
                  <span class="settings-row-sub">{entryDate(entry.time)}</span>
                </div>
                <span class="settings-mono" data-testid="ledger-entry-amount">
                  {entryAmountText(entry, balance.unit)}
                </span>
              </li>
            ))}
          </ul>
          {store.more.value ? (
            <div class="settings-row">
              <button type="button" class="btn" data-action="ledger-more" disabled={busy} onClick={() => void store.loadMore()}>
                Older entries
              </button>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}

/** The device's switch. Nothing on a server. */
export function LedgerSwitch({ store }: { readonly store: LedgerStore }) {
  const settings = store.settings.value;
  // What was just chosen, until the node has answered: the box does not
  // jump back meanwhile.
  const [chosen, setChosen] = useState<boolean | null>(null);
  if (settings === null) {
    return null;
  }
  const choose = (enabled: boolean): void => {
    setChosen(enabled);
    void store.setEnabled(enabled).finally(() => setChosen(null));
  };
  return (
    <>
      <div class="settings-row">
        <label class="settings-check">
          <input
            type="checkbox"
            data-pref="ledger"
            checked={chosen ?? settings.enabled}
            disabled={store.busy.value}
            onChange={(e) => choose(e.currentTarget.checked)}
          />
          <span>Keep a ledger on this device</span>
        </label>
      </div>
      <p class="settings-help">
        A balance for this device's account, and an entry for every change of it. While it is off, the balance and
        entries stay as they are.
      </p>
      {store.problem.value !== null && store.balance.value === null ? (
        <p class="settings-help" role="alert">
          {store.problem.value}
        </p>
      ) : null}
    </>
  );
}
