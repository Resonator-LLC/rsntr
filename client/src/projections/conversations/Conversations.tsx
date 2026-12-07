// The Conversations projection: the search panel (left) and the wave
// panel (right) as in the Apache Wave web client (`WebClient.ui.xml`),
// with a divider to drag between them. At phone widths one panel shows at
// a time: the list while no wave is open, the wave otherwise.

import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import type { ProjectionProps } from "../../app/projection";
import { withWave } from "../../app/route";
import { ItemJump, ViewAsTool } from "../../planner/ui";
import { WavePanel } from "../../shared/wave/WavePanel";
import { ConversationsStore } from "./conversationsStore";
import { SearchPanel } from "./SearchPanel";
import { SearchSplitter } from "./SearchSplitter";
import { type SearchWidth, browserStorage, loadWidth, saveWidth } from "./splitter";

export function Conversations({ services, route, topBarSlot }: ProjectionProps) {
  const { client, profiles, nav } = services;
  const store = useMemo(() => new ConversationsStore(services), [services]);
  useEffect(() => () => store.dispose(), [store]);
  const wave = route.wave;
  const waveOpen = wave !== null;
  // The wave list's width, dragged on the divider (splitter.ts).
  const body = useRef<HTMLElement>(null);
  const [searchWidth, setSearchWidth] = useState<SearchWidth>(() => loadWidth(browserStorage()));
  const lastOpen = useRef<number | null>(loadWidth(browserStorage(), "open"));
  const changeWidth = (width: number, done: boolean): void => {
    if (width > 0) {
      lastOpen.current = width;
    }
    setSearchWidth(width);
    if (done) {
      saveWidth(browserStorage(), width);
    }
  };
  // A hidden list comes back as wide as it last was, else as the default.
  const restoreWidth = (): number =>
    lastOpen.current ?? parseFloat(getComputedStyle(document.documentElement).fontSize) * 24;
  return (
    // One main landmark around both panels: on phones only one shows.
    <main
      ref={body}
      class={`app-body ${waveOpen ? "app-body-wave" : "app-body-list"}${searchWidth === 0 ? " is-search-collapsed" : ""}`}
      style={searchWidth !== null && searchWidth > 0 ? { "--search-w": `${searchWidth}px` } : undefined}
      id="main"
    >
      <div class="app-search" id="app-search">
        <SearchPanel
          client={client}
          profiles={profiles}
          selectedWaveId={wave?.waveId ?? null}
          onSelect={nav.openWave}
          onNewWave={store.newWave}
          refreshToken={store.refreshToken.value}
          onChanges={services.changes.onChange}
          onWaveDeleted={(waveId) => {
            if (nav.route.peek().wave?.waveId === waveId) {
              nav.showWave(null);
            }
          }}
          headSlot={topBarSlot}
        />
      </div>
      <SearchSplitter body={body} width={searchWidth} restore={restoreWidth} onChange={changeWidth} />
      <div class="app-main">
        <WavePanel
          client={client}
          profiles={profiles}
          target={wave}
          startEditing={waveOpen && store.newWaveId.value === wave.waveId}
          onClose={() => nav.showWave(null)}
          onWaveChanged={store.waveChanged}
          onNavigate={nav.showWave}
          linkFor={(target) => nav.linkFor(withWave(route, target))}
          banner={<ItemJump services={services} waveId={wave?.waveId ?? null} />}
          tools={<ViewAsTool services={services} waveId={wave?.waveId ?? null} />}
        />
      </div>
    </main>
  );
}
