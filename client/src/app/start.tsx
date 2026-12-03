// Starts the application in a browser window with a given list of
// projections. `main.tsx` calls it with the production list; a test page
// may call it with another.

import "./styles";

import { render } from "preact";

import { WaveClient } from "../client";
import { nativeBridge } from "../platform/native";
import { ProfileStore } from "../shared/profiles/profileStore";
import { App } from "./App";
import { browserChangesRequest } from "./changesFeed";
import { windowLocation } from "./navigation";
import { browserNotifications } from "./notifier";
import { browserPrefs } from "./prefs";
import type { Projection } from "./projection";
import { parseFragment } from "./route";
import { type AppServices, createServices } from "./services";
import { browserUpdateCheck } from "./updateCheck";
import { followVisualViewport } from "./viewport";

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function startApp(root: HTMLElement, projections: readonly Projection[]): AppServices {
  followVisualViewport(window);
  // Before the first render: the theme and text size are right at once.
  const prefs = browserPrefs();
  prefs.apply(document.documentElement);
  // Same origin: the page is served by the wave server (or, in development,
  // by a dev server that proxies to it).
  const client = new WaveClient({ baseUrl: "" });
  const profiles = new ProfileStore(client, (path) => client.api.resolve(path));
  // The check asks the session, which is made after it.
  let unsaved = (): boolean => false;
  const update = browserUpdateCheck(() => unsaved());
  const services = createServices({
    client,
    profiles,
    projections,
    location: windowLocation(),
    update,
    prefs,
    notifications: browserNotifications(),
    attended: () => document.visibilityState === "visible" && document.hasFocus(),
    changesRequest: browserChangesRequest(),
    storage: browserStorage(),
  });
  unsaved = () => services.session.hasUnsavedWork();
  // In the apps: a tapped notification opens its item (docs/native-bridge.md).
  nativeBridge(window).onOpened((fragment) => services.nav.go(parseFragment(fragment)));
  render(<App services={services} />, root);
  void services.session.start();
  return services;
}
