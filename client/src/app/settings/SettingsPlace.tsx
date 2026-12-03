// The settings page as a place of the shell (`#settings`): the page of
// `SettingsPage.tsx`, given what it needs from the services.

import { inResonatorApp } from "../appShell";
import type { AppServices } from "../services";
import { NET_STATUS_TEXT, netStatus } from "../session";
import { SettingsPage } from "./SettingsPage";

export function SettingsPlace({ services }: { services: AppServices }) {
  const { client, session, shell, nav } = services;
  const info = session.info.value;
  const net = netStatus(session.connection.value);
  const device = info?.device !== undefined;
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
