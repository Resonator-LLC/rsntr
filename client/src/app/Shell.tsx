// The shell of a signed-in session: the top bar, the place the route
// names (a projection, or the settings page) and, at phone width, the tab
// bar. The shell knows no projection by name: it draws what the registry
// holds.

import { useState } from "preact/hooks";

import { ProjectionSwitcher } from "./chrome/ProjectionSwitcher";
import { ShortcutsDialog } from "./chrome/ShortcutsDialog";
import { TopBar } from "./chrome/TopBar";
import type { AppServices } from "./services";
import { SettingsPlace } from "./settings/SettingsPlace";

export function Shell({ services }: { services: AppServices }) {
  const { shell } = services;
  const route = services.nav.route.value;
  const problem = shell.problem.value;
  const note = shell.note.value;
  // Where the projection puts its own controls in the top bar.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // The route's place is a registered projection, or it is settings.
  const projection = services.projections.of(route);
  const Place = projection?.component;
  return (
    <div class="app">
      {shell.shortcutsOpen.value ? <ShortcutsDialog onClose={() => (shell.shortcutsOpen.value = false)} /> : null}
      <TopBar services={services} slot={setSlot} />
      {problem !== null ? (
        <div class="app-problem notice notice-error" role="alert">
          <span>{problem}</span>
          <button class="btn btn-ghost" type="button" onClick={shell.dismissProblem}>
            Dismiss
          </button>
        </div>
      ) : null}
      {projection === undefined || Place === undefined ? (
        <SettingsPlace services={services} />
      ) : (
        <Place key={projection.id} services={services} route={route} topBarSlot={slot} />
      )}
      {note !== null ? (
        <div class="app-note-region" role="status">
          <div class="toast app-note">
            <span>{note.text}</span>
            {note.action !== undefined ? (
              <button
                type="button"
                class="btn btn-ghost toast-action"
                data-action="note-action"
                onClick={() => {
                  shell.say(null);
                  note.action?.run();
                }}
              >
                {note.action.label}
              </button>
            ) : null}
            <button type="button" class="btn btn-ghost toast-action" data-action="note-dismiss" onClick={() => shell.say(null)}>
              Dismiss
            </button>
          </div>
        </div>
      ) : null}
      <ProjectionSwitcher services={services} where="bottom" />
    </div>
  );
}
