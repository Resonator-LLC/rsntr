// What a planner projection shows for `route.wave`: the item editor when
// the wave is an item, the wave panel for any other wave. Each offers a
// jump to the other view: the editor has "Open as conversation", and
// `ItemJump` is the line the wave panel gets in Conversations.
import { useEffect, useState } from "preact/hooks";

import type { AppServices } from "../../app/services";
import type { Route } from "../../app/route";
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
 * The line over a wave that is an item, for the wave panel's `banner`:
 * "This wave is a planner item. Open as item". Null for any other wave.
 */
export function ItemJump({ services, waveId }: { services: AppServices; waveId: string | null }) {
  const { store } = services.planner;
  void store.items.value;
  const item = waveId === null ? undefined : store.itemOfWave(waveId);
  if (item === undefined || waveId === null) {
    return null;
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
