// Notifications of the Resonator apps in Settings, Notifications: whether
// the phone allows them, and the button that asks. The app's reminder
// scheduler never asks by itself; the system's question is shown only
// from this button, under a line that says what the notifications are for.

import { useEffect, useState } from "preact/hooks";

import type { NativePermission } from "../../platform/native";
import type { NativeLink } from "../nativeLink";

const PERMISSION_TEXT: Record<NativePermission, string> = {
  granted: "Allowed",
  denied: "Not allowed",
  default: "Not asked yet",
  unavailable: "Not available",
};

/** Whether the app's part has anything to show: only inside an app with the bridge. */
export function nativeShown(link: NativeLink | null | undefined): link is NativeLink {
  return link != null && link.available.value;
}

export function NativeSettings({ link }: { readonly link: NativeLink }) {
  useEffect(() => {
    void link.refresh();
  }, [link]);
  const [asking, setAsking] = useState(false);
  if (!link.available.value) {
    return null;
  }
  const permission = link.permission.value;
  const ask = (): void => {
    setAsking(true);
    void link.ask().finally(() => setAsking(false));
  };
  return (
    <>
      <div class="settings-row" data-testid="native-notifications">
        <div class="settings-row-main">
          <span>Notifications on this phone</span>
          <span class="settings-row-sub" data-testid="native-permission">
            {PERMISSION_TEXT[permission]}
          </span>
        </div>
        {permission === "default" ? (
          <button type="button" class="btn" data-action="native-allow" disabled={asking} onClick={ask}>
            Allow
          </button>
        ) : null}
      </div>
      <p class="settings-help">
        Resonator can remind you of your items with a notification on this phone, also while it is closed. Nothing is
        sent to a server for this.
      </p>
      {permission === "denied" ? (
        <p class="settings-help" role="status" data-testid="native-denied">
          Notifications are turned off for Resonator. To get them, open the settings of this phone, go to Notifications
          and allow them for Resonator.
        </p>
      ) : null}
    </>
  );
}
