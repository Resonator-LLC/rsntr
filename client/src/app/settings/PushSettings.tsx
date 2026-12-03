// Web Push in Settings, Notifications: the switch for this browser, the
// kinds it gets, and the account's subscribed browsers. On an iPhone or
// iPad in a browser tab it says how to add Resonator to the Home Screen
// instead, since push works only from there.

import { useEffect, useState } from "preact/hooks";

import type { PushKind } from "../../platform/push/api";
import type { PushStore } from "../../platform/push/pushStore";

const KIND_TEXT: Record<PushKind, string> = {
  message: "New messages",
  added: "Being added to a wave",
  reminder: "Reminders",
};

const KINDS: readonly PushKind[] = ["message", "added", "reminder"];

function when(time: number): string {
  return time <= 0 ? "" : new Date(time).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/** Whether the push part has anything to show. */
export function pushShown(store: PushStore | null | undefined): store is PushStore {
  return store != null && store.available.value;
}

export function PushSettings({ store }: { readonly store: PushStore }) {
  useEffect(() => {
    void store.load();
  }, [store]);
  // What was just chosen, until it is done: the box does not jump back
  // while the browser asks for permission.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const choose = (wanted: boolean): void => {
    setChosen(wanted);
    void (wanted ? store.enable() : store.disable()).finally(() => setChosen(null));
  };

  if (!store.available.value) {
    return null;
  }
  if (store.support === "install") {
    return (
      <div class="settings-help" data-testid="push-install">
        <p>To get notifications on this iPhone or iPad while Resonator is closed, add it to the Home Screen first:</p>
        <ol>
          <li>Tap the Share button of the browser.</li>
          <li>Choose "Add to Home Screen".</li>
          <li>Open Resonator from the Home Screen and come back to Settings.</li>
        </ol>
        <p>This needs iOS 16.4 or later.</p>
      </div>
    );
  }
  const on = store.on.value;
  const busy = store.busy.value;
  const kinds = store.kinds.value;
  const problem = store.problem.value;
  const list = store.subscriptions.value ?? [];
  const own = store.ownEndpoint.value;
  return (
    <>
      <div class="settings-row">
        <label class="settings-check">
          <input
            type="checkbox"
            data-pref="push"
            checked={chosen ?? on}
            disabled={busy}
            onChange={(e) => choose(e.currentTarget.checked)}
          />
          <span>Also when Resonator is closed, in this browser</span>
        </label>
      </div>
      {problem !== null ? (
        <p class="settings-help" role="alert" data-testid="push-problem">
          {problem}
        </p>
      ) : null}
      {on
        ? KINDS.map((kind) => (
            <div class="settings-row" key={kind}>
              <label class="settings-check">
                <input
                  type="checkbox"
                  data-push-kind={kind}
                  checked={kinds.includes(kind)}
                  disabled={busy}
                  onChange={(e) => void store.setKind(kind, e.currentTarget.checked)}
                />
                <span>{KIND_TEXT[kind]}</span>
              </label>
            </div>
          ))
        : null}
      {list.length > 0 ? (
        <ul class="settings-list" data-testid="push-subscriptions" aria-label="Browsers that get notifications">
          {list.map((entry) => (
            <li class="settings-row" key={entry.id} data-subscription={entry.id}>
              <div class="settings-row-main">
                <span>
                  {entry.label !== "" ? entry.label : "A browser"}
                  {entry.endpoint === own ? " (this browser)" : ""}
                </span>
                <span class="settings-row-sub">
                  {entry.kinds.length === 0 ? "Nothing" : entry.kinds.map((kind) => KIND_TEXT[kind]).join(", ")}
                  {when(entry.createdAt) !== "" ? `, since ${when(entry.createdAt)}` : ""}
                </span>
              </div>
              <button
                type="button"
                class="btn btn-ghost"
                data-action="remove-subscription"
                aria-label={`Remove ${entry.label !== "" ? entry.label : "this browser"}`}
                disabled={busy}
                onClick={() => void store.remove(entry.id)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <p class="settings-help">
        Sent through the browser's push service, encrypted for this browser. Signing out switches it off here.
      </p>
    </>
  );
}
