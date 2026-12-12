// The bar at the top: product, the projection switcher (wide screens),
// the projection's own controls, saved state, and one button, a gear, that
// shows the connection and opens Settings (where the address and Sign out
// are) (`TopBar.gxp`, `SavedStateIndicator` and the network status of
// `WebClient` in Apache Wave; Apache License 2.0).

import { SettingsIcon, WaveMark } from "../../shared/icons";
import type { AppServices } from "../services";
import { NET_STATUS_TEXT, SAVED_TEXT, UNSAVED_TEXT, netStatus } from "../session";
import { HostPendingIndicator } from "./HostPendingIndicator";
import { ProjectionSwitcher } from "./ProjectionSwitcher";

export function TopBar({
  services,
  slot,
}: {
  services: AppServices;
  /** Receives the element a projection puts its controls into. */
  slot?: (element: HTMLElement | null) => void;
}) {
  const { session, nav, update } = services;
  const unsaved = session.unsavedShown.value;
  const net = netStatus(session.connection.value);
  const inSettings = nav.inSettings;

  return (
    <header class="topbar">
      <a class="topbar-brand" href="#" onClick={(event) => {
        event.preventDefault();
        nav.goHome();
      }}>
        <WaveMark />
        <h1 class="topbar-product">Resonator</h1>
      </a>
      <ProjectionSwitcher services={services} where="top" />
      {slot !== undefined ? <div class="topbar-search" ref={slot} /> : null}
      <div class="topbar-status">
        <span class={`topbar-saved ${unsaved ? "is-unsaved" : "is-saved"}`} title="Whether your changes have reached the server">
          {unsaved ? UNSAVED_TEXT : SAVED_TEXT}
        </span>
        <HostPendingIndicator count={session.awaitingHost} />
        {update?.available.value === true ? (
          <button
            class="topbar-update"
            type="button"
            title="A newer version of Resonator is on the server"
            onClick={() => update.reloadNow()}
          >
            New version · Reload
          </button>
        ) : null}
        <button
          class={`topbar-net topbar-settings is-${net}`}
          type="button"
          aria-label={`${NET_STATUS_TEXT[net]}, settings`}
          title={`Settings (${NET_STATUS_TEXT[net]})`}
          aria-pressed={inSettings}
          onClick={() => (inSettings ? nav.goHome() : nav.openSettings())}
        >
          <SettingsIcon />
          <span class="topbar-net-dot" aria-hidden="true" />
          {/* Shown only while the server is not reached (shell.css). */}
          <span class="topbar-net-text">{NET_STATUS_TEXT[net]}</span>
        </button>
      </div>
    </header>
  );
}
