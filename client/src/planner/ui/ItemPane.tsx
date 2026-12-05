// What a planner projection shows for `route.wave`: the item editor when
// the wave is an item, the wave panel for any other wave. Each offers a
// jump to the other view: the editor has "Open as conversation", and
// `ItemJump` is the line the wave panel gets in Conversations.
import { useEffect, useState } from "preact/hooks";

import type { AppServices } from "../../app/services";
import { type Route, projectionRoute } from "../../app/route";
import { WavePanel } from "../../shared/wave/WavePanel";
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
    />
  );
}

/**
 * The line over a wave, for the wave panel's `banner`. Over a wave that is
 * an item: "Open as item" (a folder: "Open in Files"). Over any other
 * wave: "Make it an item", which makes a note of it; with a date it is an
 * event.
 */
export function ItemJump({ services, waveId }: { services: AppServices; waveId: string | null }) {
  const { store } = services.planner;
  void store.items.value;
  void store.folders.value;
  const item = waveId === null ? undefined : store.itemOfWave(waveId);
  const [making, setMaking] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  if (waveId === null || !store.ready.value) {
    return null;
  }
  if (item === undefined) {
    const make = (): void => {
      setMaking(waveId);
      setFailed(null);
      store
        .convert(waveId)
        .then(
          () => services.planner.openAsItem(waveId),
          () => setFailed(waveId),
        )
        .finally(() => setMaking(null));
    };
    return (
      <div class="pl-jump">
        <button
          type="button"
          class="btn"
          data-action="make-item"
          title="It then shows in Notes; with a date, in the Calendar and the Agenda"
          disabled={making === waveId}
          onClick={make}
        >
          <Icon name="agenda" /> Make it an item
        </button>
        {failed === waveId ? <span role="alert">It could not be made an item.</span> : null}
      </div>
    );
  }
  if (item.folder === true) {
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
  return (
    <div class="pl-jump">
      <span>This wave is an item of your planner.</span>
      <button
        type="button"
        class="btn"
        data-action="open-as-item"
        onClick={() => services.planner.openAsItem(waveId)}
      >
        <Icon name="agenda" /> Open as item
      </button>
    </div>
  );
}
