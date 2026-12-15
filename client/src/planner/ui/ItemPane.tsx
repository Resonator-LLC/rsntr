// What a planner projection shows for `route.wave`: the item editor when
// the wave is an item, the wave panel for any other wave. Each offers a
// jump to the other view via "Open as conversation" and "View as".
import { useEffect, useState } from "preact/hooks";

import type { AppServices } from "../../app/services";
import { type Route, projectionRoute } from "../../app/route";
import { WavePanel } from "../../shared/wave/WavePanel";
import { BUILTINS, ensembleQuery, inboxQuery } from "../../shared/search/ensembles";
import { Popup } from "../../shared/wave/Popup";
import { dayOf } from "../model/dates";
import { Icon } from "./icons";
import { ItemEditor } from "./ItemEditor";

export interface ItemPaneProps {
  readonly services: AppServices;
  /** The route of the projection; `route.wave` is what is shown. */
  readonly route: Route;
  /** Shown while no wave or item is open (wide layout). */
  readonly empty?: string;
  /**
   * Something a list of waves shows may have changed in the wave shown
   * (read state, title): a view that lists waves searches again.
   */
  readonly onWaveChanged?: () => void;
}

/** Whether a wave is an item is not known until the list is whole, or the wave was read. */
function useItemOfWave(services: AppServices, waveId: string | null) {
  const { store } = services.planner;
  // subscribes: the list, and its first round
  void store.items.value;
  const ready = store.ready.value;
  const item = waveId === null ? undefined : store.itemOfWave(waveId);
  // a wave not in the list may be an item made a moment ago elsewhere: read it
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => {
    if (waveId === null || !ready || item !== undefined || asked === waveId) {
      return;
    }
    let gone = false;
    const done = (): void => {
      if (!gone) setAsked(waveId);
    };
    store.adopt(waveId).then(done, done);
    return () => {
      gone = true;
    };
  }, [store, waveId, ready, item, asked]);
  const known = item !== undefined || (ready && asked === waveId) || store.status.value.phase === "stopped";
  return { item, known };
}

export function ItemPane({ services, route, empty, onWaveChanged }: ItemPaneProps) {
  const { nav, planner } = services;
  const wave = route.wave;
  const { item, known } = useItemOfWave(services, wave?.waveId ?? null);
  // Once shown as an item it stays one while it is open: removing it closes it.
  const [wasItem, setWasItem] = useState<string | null>(null);
  useEffect(() => {
    if (wave === null) {
      setWasItem(null);
    } else if (item !== undefined) {
      setWasItem(wave.waveId);
    } else if (wasItem === wave.waveId) {
      // the item went (removed here or elsewhere): back to the list
      setWasItem(null);
      planner.closeItem();
    }
  }, [wave, item, wasItem, planner]);

  if (wave === null) {
    return (
      <div class="pl pl-pane">
        <p class="pl-pick">{empty ?? "Pick something on the left, or make a new item."}</p>
      </div>
    );
  }
  if (item !== undefined) {
    return (
      <div class="pl pl-pane">
        <ItemEditor key={item.id} services={services} item={item} onClose={planner.closeItem} />
      </div>
    );
  }
  if (!known || wasItem === wave.waveId) {
    return (
      <div class="pl pl-pane">
        <p class="pl-pick" role="status">
          Opening...
        </p>
      </div>
    );
  }
  return (
    <WavePanel
      client={services.client}
      profiles={services.profiles}
      target={wave}
      startEditing={false}
      onClose={() => nav.showWave(null)}
      onWaveChanged={() => {
        void planner.store.refresh();
        onWaveChanged?.();
      }}
      onNavigate={nav.showWave}
      linkFor={(target) => nav.linkFor({ ...route, wave: target })}
      tools={<ViewAsTool services={services} waveId={wave.waveId} />}
    />
  );
}

/** What a wave can be viewed as, and the projection that shows it so. */
const VIEWS = [
  { as: "note", label: "Note", icon: "tree", place: "notes" },
  { as: "event", label: "Event", icon: "calendar", place: "calendar" },
  { as: "map", label: "Map point", icon: "pin", place: "map" },
] as const;

/** `query` with each of its groups narrowed to one wave. */
const onlyWave = (query: string, waveId: string): string =>
  query
    .split(" OR ")
    .map((group) => `${group} id:${waveId}`)
    .join(" OR ");

/**
 * Where Files shows the files of a wave: under the inbox, or under Notes,
 * Events or Todos for an item the inbox leaves out. Null: the wave has no
 * files, or Files shows it nowhere (a wave not in the inbox).
 */
export async function filesPathOfWave(
  list: (query: string) => Promise<boolean>,
  waveId: string,
): Promise<readonly string[] | null> {
  if (await list(onlyWave(inboxQuery([]), waveId))) {
    return ["inbox", waveId];
  }
  for (const builtin of BUILTINS) {
    if (builtin.kind !== "folder" && (await list(onlyWave(ensembleQuery(builtin, "inbox"), waveId)))) {
      return ["e", String(builtin.id), waveId];
    }
  }
  return null;
}

/**
 * "View as" in the toolbar of a wave, beside Link: opens the wave as a
 * note (Notes), an event (Calendar), a point on the map (Map) or, when it
 * has files, as a folder (Files). A wave that is no item yet is made one
 * for the first three; it stays the conversation it is, and stays listed.
 */
export function ViewAsTool({ services, waveId }: { services: AppServices; waveId: string | null }) {
  const { store } = services.planner;
  void store.items.value;
  void store.folders.value;
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  /** Where Files has the wave's files; null: nowhere, or not asked yet. */
  const [files, setFiles] = useState<{ readonly waveId: string; readonly path: readonly string[] } | null>(null);
  const hasFiles = services.session.info.value?.files === true;
  const item = waveId === null ? undefined : store.itemOfWave(waveId);
  const folderId = item?.folder === true ? item.id : null;
  const inPlanner = item !== undefined && folderId === null;
  const open = anchor !== null;
  useEffect(() => {
    if (!open || waveId === null || !hasFiles || folderId !== null) {
      return;
    }
    let current = true;
    const api = services.client.api.files;
    filesPathOfWave(async (query) => (await api.list(query, 0, 1)).waves.some((w) => w.files.length > 0), waveId).then(
      (path) => {
        if (current) setFiles(path === null ? null : { waveId, path });
      },
      () => {
        if (current) setFiles(null);
      },
    );
    return () => {
      current = false;
    };
  }, [open, waveId, hasFiles, folderId, services]);
  if (waveId === null || !store.ready.value) {
    return null;
  }
  const close = (): void => setAnchor(null);
  const view = (place: string): void => {
    close();
    setBusy(true);
    store
      .convert(waveId)
      .then(
        (made) => {
          // The calendar opens on the day of an event.
          const path =
            place === "calendar" && made.start !== undefined
              ? [services.planner.ui.calendarSpan.peek() ?? "month", dayOf(made.start)]
              : [];
          services.nav.go(projectionRoute(place, path, { waveId, waveletId: null, blipId: null }));
        },
        () => services.shell.report("The wave could not be opened so."),
      )
      .finally(() => setBusy(false));
  };
  const filesPath = folderId !== null ? ["f", folderId] : files !== null && files.waveId === waveId ? files.path : null;
  return (
    <>
      <button
        type="button"
        class="btn btn-ghost wave-tool"
        data-action="view-as"
        title={inPlanner ? "Already in your planner" : "View this wave as a note, an event, a point on the map or its files"}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={(event) => setAnchor(open ? null : (event.currentTarget as HTMLElement))}
      >
        <span class="pl-view-as-icon" aria-hidden="true">
          <Icon name="agenda" />
          {inPlanner && <span class="pl-view-as-check"><Icon name="check" /></span>}
        </span>
        <span class="wave-tool-label wave-tool-label-wide">View as</span>
      </button>
      {anchor !== null ? (
        <Popup anchor={anchor} onClose={close} role="menu" label="View as">
          {inPlanner && (
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              data-action="open-as-item"
              onClick={() => {
                close();
                services.planner.openAsItem(waveId);
              }}
            >
              <Icon name="agenda" /> Open as item
            </button>
          )}
          {/* A folder of Files is nothing else. */}
          {folderId === null
            ? VIEWS.map((choice) => (
                <button
                  key={choice.as}
                  type="button"
                  class="menu-item"
                  role="menuitem"
                  data-action={`view-as-${choice.as}`}
                  onClick={() => view(choice.place)}
                >
                  <Icon name={choice.icon} />
                  {choice.label}
                </button>
              ))
            : null}
          {hasFiles && filesPath !== null ? (
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              data-action="view-as-file"
              onClick={() => {
                close();
                services.nav.go(projectionRoute("files", filesPath));
              }}
            >
              <Icon name="clip" />
              File
            </button>
          ) : null}
        </Popup>
      ) : null}
    </>
  );
}

/** A folder can also be opened directly in Files. */
export function ItemJump({ services, waveId }: { services: AppServices; waveId: string | null }) {
  const { store } = services.planner;
  void store.items.value;
  void store.folders.value;
  const item = waveId === null ? undefined : store.itemOfWave(waveId);
  if (!store.ready.value || !item?.folder) {
    return null;
  }
  return (
    <div class="pl-jump">
      <span>This wave is a folder of your files.</span>
      <button
        type="button"
        class="btn"
        data-action="open-in-files"
        onClick={() => services.nav.go(projectionRoute("files", ["f", item.id]))}
      >
        Open in Files
      </button>
    </div>
  );
}
