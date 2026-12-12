// The settings page as a place of the shell (`#settings`): the page of
// `SettingsPage.tsx`, given what it needs from the services.

import { useMemo } from "preact/hooks";

import { inResonatorApp } from "../appShell";
import type { AppServices } from "../services";
import { NET_STATUS_TEXT, netStatus } from "../session";
import { SettingsPage } from "./SettingsPage";
import { AddressApi, AddressStore } from "./addressStore";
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
  // The secret addresses, where `/session` says the server has them. Made
  // anew for each showing of the page: an address shown once is gone
  // when the page is left.
  const calendarOn = info?.calendar === true;
  const inboxOn = info?.inbox === true;
  const addresses = useMemo(() => {
    const request = (path: string, options?: Parameters<typeof client.api.transport.request>[1]) =>
      client.api.transport.request(path, options);
    const origin = (): string => new URL(nav.linkFor(nav.route.peek())).origin;
    return {
      calendar: calendarOn ? new AddressStore(new AddressApi(request, "calendar"), origin) : undefined,
      inbox: inboxOn ? new AddressStore(new AddressApi(request, "inbox"), origin) : undefined,
    };
  }, [client, nav, calendarOn, inboxOn, epoch]);
  return (
    <main class="app-body app-body-settings" id="main">
      <SettingsPage
        api={client.api.person}
        tokens={client.api.tokens}
        password={device ? undefined : client.api}
        mount={
          info?.webdav === true
            ? {
                url: `${client.api.baseUrl || window.location.origin}/dav/`,
                user: info.address ?? "",
                makePassword: () => client.api.files.mountToken(),
              }
            : undefined
        }
        address={info?.address ?? ""}
        connection={{ status: net, text: NET_STATUS_TEXT[net], connectNow: session.reconnect }}
        device={device}
        app={inResonatorApp() ? { where: device ? "this device" : (info?.domain ?? "") } : undefined}
        prefs={services.prefs ?? undefined}
        notifications={services.notifications}
        push={services.push}
        native={services.native}
        ledger={ledger}
        calendarAddress={addresses.calendar}
        inboxAddress={addresses.inbox}
        onShortcuts={() => (shell.shortcutsOpen.value = true)}
        profile={client.api}
        onProfileChanged={(profile) =>
          services.profiles.put({ address: profile.address, name: profile.name, imageUrl: profile.imageUrl })
        }
        onClose={nav.goHome}
        // Device mode: the app around the node signs in; nothing to sign out of.
        onSignOut={
          session.onDevice
            ? undefined
            : () => {
                if (
                  session.hasUnsavedWork() &&
                  !window.confirm("Some changes have not been saved yet. Sign out anyway?")
                ) {
                  return;
                }
                // Whoever signs in next starts at the waves, not here. After
                // the session ended, so the list is not asked for in between.
                void session.signOut().finally(() => nav.goHome());
              }
        }
      />
    </main>
  );
}
