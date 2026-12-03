// The settings page as a place of the shell (`#settings`): the page of
// `SettingsPage.tsx`, given what it needs from the services.

import { useMemo } from "preact/hooks";

import { inResonatorApp } from "../appShell";
import type { AppServices } from "../services";
import { NET_STATUS_TEXT, netStatus } from "../session";
import { SettingsPage } from "./SettingsPage";
import { LedgerApi, LedgerStore } from "./ledgerStore";

export function SettingsPlace({ services }: { services: AppServices }) {
  const { client, session, shell, nav } = services;
  const info = session.info.value;
  const net = netStatus(session.connection.value);
  const device = info?.device !== undefined;
  // The ledger is asked only where there can be one: the session says it
  // is on, or this is a device, whose owner has the switch. Made anew for
  // each showing of the page, so the balance is read on open.
  const ledgerOn = info?.ledger === true;
  const epoch = session.epoch.value;
  const ledger = useMemo(
    () =>
      ledgerOn || device
        ? new LedgerStore(new LedgerApi((path, options) => client.api.transport.request(path, options)), {
            enabled: ledgerOn,
            device,
          })
        : undefined,
    [client, ledgerOn, device, epoch],
  );
  return (
    <main class="app-body app-body-settings" id="main">
      <SettingsPage
        api={client.api.person}
        address={info?.address ?? ""}
        connection={{ status: net, text: NET_STATUS_TEXT[net], connectNow: session.reconnect }}
        device={device}
        app={inResonatorApp() ? { where: device ? "this device" : (info?.domain ?? "") } : undefined}
        prefs={services.prefs ?? undefined}
        notifications={services.notifications}
        push={services.push}
        native={services.native}
        ledger={ledger}
        onShortcuts={() => (shell.shortcutsOpen.value = true)}
        profile={client.api}
        onProfileChanged={(profile) =>
          services.profiles.put({ address: profile.address, name: profile.name, imageUrl: profile.imageUrl })
        }
        onClose={nav.goHome}
      />
    </main>
  );
}
