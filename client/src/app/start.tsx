// Starts the application in a browser window with a given list of
// projections. `main.tsx` calls it with the production list; a test page
// may call it with another.

import "./styles";

import { effect } from "@preact/signals";
import { render } from "preact";

import { WaveClient } from "../client";
import { nativeBridge } from "../platform/native";
import { PushApi } from "../platform/push/api";
import { PushStore, browserPushEnv } from "../platform/push/pushStore";
import { browserFacts, pushSupport } from "../platform/push/support";
import { applyRegistration, browserWorkers, listenToWorker } from "../platform/sw/page";
import { ProfileStore } from "../shared/profiles/profileStore";
import { App } from "./App";
import { inResonatorApp } from "./appShell";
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
  const attended = (): boolean => document.visibilityState === "visible" && document.hasFocus();
  const inApp = inResonatorApp();
  const push = new PushStore(
    new PushApi((path, options) => client.api.transport.request(path, options)),
    browserPushEnv(pushSupport(browserFacts(inApp))),
  );
  const bridge = nativeBridge(window);
  const services = createServices({
    client,
    profiles,
    projections,
    location: windowLocation(),
    update,
    prefs,
    notifications: browserNotifications(),
    attended,
    changesRequest: browserChangesRequest(),
    storage: browserStorage(),
    push,
    native: bridge,
    leave: (path) => {
      // A path of this server only: `//host` would lead elsewhere.
      if (path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")) {
        window.location.assign(path);
      }
    },
  });
  unsaved = () => services.session.hasUnsavedWork();
  // In the apps: a tapped notification opens its item (docs/native-bridge.md).
  bridge.onOpened((fragment) => services.nav.go(parseFragment(fragment)));
  // The service worker (`platform/sw`): registered once the session says
  // what kind of server this is, and listened to for taps on notifications.
  const workers = browserWorkers();
  listenToWorker(workers, {
    origin: window.location.origin,
    openFragment: (fragment) => services.nav.go(parseFragment(fragment)),
    openPath: (url) => window.location.assign(url),
    watching: (waveId) => attended() && services.nav.route.value.wave?.waveId === waveId,
  });
  let registered = false;
  effect(() => {
    const info = services.session.info.value;
    if (info === null || registered) {
      return;
    }
    registered = true;
    void applyRegistration(workers, { built: import.meta.env.PROD, inApp, device: info.device !== undefined });
  });
  render(<App services={services} />, root);
  void services.session.start();
  return services;
}
