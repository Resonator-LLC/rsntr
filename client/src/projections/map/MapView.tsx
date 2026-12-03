// The items that have a place, on a map of OpenStreetMap tiles (or the
// tile server the server names). A pin opens its item; "Pin a note" and
// then a point of the map (or a right click, a long press) makes a new one
// there. Items whose place is only a name are listed under the map, to be
// looked up one at a time. "Where I am" asks the device only on a tap.
// Ported from planator's MapView. Loaded lazily, with Leaflet (index.tsx).
import "leaflet/dist/leaflet.css";
import "./map.css";

import * as L from "leaflet";
import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import type { ProjectionProps } from "../../app/projection";
import type { Item } from "../../planner";
import { findPlace } from "../../planner/model/place";
import { Icon, ItemRow, PlannerLayout, useClock } from "../../planner/ui";
import { SearchIcon } from "../../shared/icons";
import {
  ATTRIBUTION,
  KINDS,
  type Kind,
  type Pin,
  boundsOf,
  hiddenFold,
  namedOnly,
  pinAt,
  pinLabel,
  pinsOf,
  placeLine,
  tileUrl,
} from "./mapModel";
import { quietTileLayer } from "./quietTiles";

const WORLD: L.LatLngTuple = [20, 10];
const CLOSE = 14;
// px, as Leaflet takes it; the CSS of .map-pin matches
const PIN_BOX = 28;

/** Whether the map may move smoothly: not when the device asks for less motion. */
const moving = (): boolean => !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

export function MapView({ services, route, topBarSlot }: ProjectionProps) {
  const { planner, session, shell } = services;
  const { store, ui } = planner;
  const { today } = useClock();

  const items = store.items.value;
  const ready = store.ready.value;
  const words = ui.query.value;
  const folded = ui.folded.value;
  const info = session.info.value;
  const tiles = tileUrl(info?.imageHosts);
  const searchHost = info?.placeSearchHosts?.[0] ?? null;
  const chosen = route.wave?.waveId ?? null;

  const hidden = useMemo(
    () => new Set<Kind>(KINDS.filter(({ kind }) => folded.has(hiddenFold(kind))).map(({ kind }) => kind)),
    [folded],
  );
  const pins = useMemo(() => pinsOf(items, words, hidden, today), [items, words, hidden, today]);
  const named = useMemo(() => namedOnly(items, words), [items, words]);

  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markers = useRef(new Map<string, L.Marker>());
  const meMarker = useRef<L.Marker | null>(null);
  // the view was placed (kept, fitted, found): do not fit it again
  const placed = useRef(ui.mapPosition.peek() !== null);
  // a point to bring into view once the map has room
  const focus = useRef<L.LatLngTuple | null>(null);
  const pinsRef = useRef<readonly Pin[]>(pins);
  pinsRef.current = pins;
  const [mapReady, setMapReady] = useState(false);
  const [pinning, setPinning] = useState(false);
  const pinningRef = useRef(pinning);
  pinningRef.current = pinning;
  const [locating, setLocating] = useState(false);
  const [finding, setFinding] = useState<string | null>(null);

  const fit = (): void => {
    const map = mapRef.current;
    const bounds = boundsOf(pinsRef.current);
    if (map === null || bounds === null) return;
    placed.current = true;
    // room for the names, which stand to the right of the dots
    map.fitBounds(L.latLngBounds(bounds).pad(0.1), {
      maxZoom: 15,
      animate: moving(),
      paddingTopLeft: [32, 56],
      paddingBottomRight: [140, 32],
    });
  };

  // a new note at a point, under the "Map" note
  const pin = (at: L.LatLng): void => {
    setPinning(false);
    void planner.newItem(pinAt(at.lat, at.lng), "map");
  };

  // ---- the map itself ----

  useEffect(() => {
    if (tiles === null || host.current === null) return;
    const start = ui.mapPosition.peek();
    const motion = moving();
    const map = L.map(host.current, {
      zoomControl: true,
      attributionControl: true,
      fadeAnimation: motion,
      zoomAnimation: motion,
      markerZoomAnimation: motion,
      inertia: motion,
    });
    map.setView(start !== null ? [start.lat, start.lon] : WORLD, start !== null ? start.zoom : 2);
    quietTileLayer(tiles, {
      maxZoom: 19,
      attribution: ATTRIBUTION,
      // the tile server is told which site asks, as OpenStreetMap requires
      referrerPolicy: "strict-origin",
    }).addTo(map);
    map.on("moveend", () => {
      const centre = map.getCenter();
      ui.mapPosition.value = { lat: centre.lat, lon: centre.lng, zoom: map.getZoom() };
    });
    map.on("click", (event: L.LeafletMouseEvent) => {
      if (pinningRef.current) pin(event.latlng);
    });
    map.on("contextmenu", (event: L.LeafletMouseEvent) => pin(event.latlng));
    mapRef.current = map;
    setMapReady(true);
    const all = markers.current;
    return () => {
      map.remove();
      mapRef.current = null;
      all.clear();
      meMarker.current = null;
      setMapReady(false);
    };
    // pin and ui are stable for the life of the view
  }, [tiles]);

  // ---- the pins follow the items ----

  useEffect(() => {
    const map = mapRef.current;
    if (map === null) return;
    const seen = new Set<string>();
    for (const { item, lat, lon, label } of pins) {
      seen.add(item.id);
      const open = item.waveId === chosen;
      const icon = L.divIcon({
        className: "map-pin-wrap",
        html: `<span class="map-pin${open ? " is-open" : ""}"><span class="map-pin-dot"></span><span class="map-pin-name"></span></span>`,
        // the box a finger or a click hits, centred on the point
        iconSize: [PIN_BOX, PIN_BOX],
      });
      let marker = markers.current.get(item.id);
      if (marker === undefined) {
        marker = L.marker([lat, lon], { icon, keyboard: true, riseOnHover: true }).addTo(map);
        const id = item.id;
        marker.on("click", () => {
          const now = store.item(id);
          if (now !== undefined) planner.openItem(now);
        });
        markers.current.set(item.id, marker);
      } else {
        marker.setLatLng([lat, lon]);
        marker.setIcon(icon);
      }
      // the title as text, never as markup
      const element = marker.getElement();
      if (element !== undefined) {
        element.title = label;
        const name = element.querySelector(".map-pin-name");
        if (name !== null) name.textContent = label;
        element.setAttribute("data-item", item.id);
        if (open) element.setAttribute("aria-current", "true");
        else element.removeAttribute("aria-current");
      }
    }
    for (const [id, marker] of markers.current) {
      if (seen.has(id)) continue;
      marker.remove();
      markers.current.delete(id);
    }
    // once, when there is something to look at: all of it in view
    if (!placed.current && ready && pins.length > 0) fit();
    // fit reads pinsRef; planner and store are stable
  }, [pins, chosen, mapReady, ready]);

  // ---- the open item: in view, and room for it beside the map ----

  const chosenItem = chosen !== null ? store.itemOfWave(chosen) : undefined;
  const chosenLat = chosenItem?.location?.lat;
  const chosenLon = chosenItem?.location?.lon;
  useEffect(() => {
    if (chosenLat !== undefined && chosenLon !== undefined) focus.current = [chosenLat, chosenLon];
    const map = mapRef.current;
    if (map === null) return;
    const timer = setTimeout(() => {
      map.invalidateSize();
      const at = focus.current;
      // hidden (an item over it at phone width): later, when it shows
      if (at === null || map.getSize().x === 0) return;
      focus.current = null;
      placed.current = true;
      if (!map.getBounds().contains(at)) map.setView(at, Math.max(map.getZoom(), CLOSE), { animate: moving() });
    }, 50);
    return () => clearTimeout(timer);
  }, [chosen, chosenLat, chosenLon, mapReady]);

  // ---- where the device is, on a tap ----

  const locate = (): void => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      shell.say("This device does not give its position");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        const map = mapRef.current;
        if (map === null) return;
        const at: L.LatLngTuple = [position.coords.latitude, position.coords.longitude];
        placed.current = true;
        map.setView(at, Math.max(map.getZoom(), CLOSE), { animate: moving() });
        if (meMarker.current !== null) {
          meMarker.current.setLatLng(at);
        } else {
          const icon = L.divIcon({ className: "map-pin-wrap", html: '<span class="map-me"></span>', iconSize: [0, 0] });
          meMarker.current = L.marker(at, { icon, interactive: false, keyboard: false, zIndexOffset: -100 }).addTo(map);
        }
      },
      () => {
        setLocating(false);
        shell.say("Could not get the position. The browser or the app may not allow it.");
      },
      { timeout: 10000, maximumAge: 60000 },
    );
  };

  // ---- a place that is a name only: looked up on a tap ----

  const find = async (item: Item): Promise<void> => {
    const text = item.location?.text;
    if (!text || searchHost === null) return;
    setFinding(item.id);
    try {
      const found = await findPlace(text, fetch, searchHost);
      if (!found) {
        shell.say(`The map knows no place called "${text}"`);
        return;
      }
      void store.update(item.id, { location: { text, lat: found.lat, lon: found.lon } });
      placed.current = true;
      mapRef.current?.setView([found.lat, found.lon], 15, { animate: moving() });
    } catch {
      shell.say("The map search could not be reached");
    } finally {
      setFinding(null);
    }
  };

  const head = (
    <div class="search-head map-head">
      <form class="search-form" role="search" onSubmit={(event) => event.preventDefault()}>
        <label class="search-box">
          <SearchIcon />
          <span class="visually-hidden">Filter items</span>
          <input
            class="search-input"
            type="search"
            value={words}
            placeholder="Filter items"
            enterKeyHint="search"
            autoComplete="off"
            spellcheck={false}
            onInput={(event) => (ui.query.value = event.currentTarget.value)}
          />
        </label>
      </form>
    </div>
  );

  const anyHidden = hidden.size > 0;

  return (
    <PlannerLayout services={services} route={route} label="Map" shape="wide">
      {topBarSlot !== null ? createPortal(head, topBarSlot) : null}
      <div class="pl-view-inner map">
        {!ready ? (
          <p class="pl-hint" role="status">
            {store.status.value.error !== null ? "The items could not be read. Trying again..." : "Opening..."}
          </p>
        ) : null}

        {tiles !== null ? (
          <div class="map-frame">
            <div
              ref={host}
              class={`map-canvas${pinning ? " is-pinning" : ""}`}
              role="region"
              aria-label="Map of the items that have a place"
            />
            <div class="map-tools">
              <button
                type="button"
                class={`map-tool${pinning ? " is-on" : ""}`}
                aria-pressed={pinning}
                data-action="pin"
                onClick={() => setPinning(!pinning)}
              >
                <Icon name="pin" /> {pinning ? "Touch the map where the note goes" : "Pin a note"}
              </button>
              <button
                type="button"
                class="map-tool"
                data-action="locate"
                disabled={locating}
                title="Go to where this device is"
                onClick={locate}
              >
                <Icon name="target" /> {locating ? "Looking..." : "Where I am"}
              </button>
              {pins.length > 0 ? (
                <button type="button" class="map-tool" data-action="fit" onClick={fit}>
                  Show all
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <p class="pl-hint map-no-tiles" role="note">
            This server allows no map tiles, so the places are listed here.
          </p>
        )}

        <div class="map-kinds" role="group" aria-label="Show on the map">
          {KINDS.map(({ kind, label }) => (
            <label key={kind} class="map-kind">
              <input
                type="checkbox"
                checked={!hidden.has(kind)}
                onChange={(event) => ui.foldSection(hiddenFold(kind), !event.currentTarget.checked)}
              />
              {label}
            </label>
          ))}
        </div>

        {ready && pins.length === 0 && anyHidden ? (
          <p class="pl-hint">Nothing of what is ticked is on the map.</p>
        ) : ready && pins.length === 0 ? (
          <p class="pl-hint">
            Nothing is on the map yet.
            {tiles !== null ? ' "Pin a note" and touch the map, or right-click a point (long press on a phone).' : ""} An item
            also gets here by its place under Where in the item.
          </p>
        ) : null}

        {tiles === null && pins.length > 0 ? (
          <section class="map-section" aria-label="Items with a place">
            {pins.map(({ item, lat, lon }) => (
              <div key={item.id} class="map-listed" data-item={item.id}>
                <ItemRow item={item} day chosen={item.waveId === chosen} onOpen={planner.openItem} />
                <span class="pl-hint map-at">
                  At {lat}, {lon}
                </span>
              </div>
            ))}
          </section>
        ) : null}

        {named.length > 0 ? (
          <section class="map-section" aria-labelledby="map-named">
            <h2 class="map-section-head" id="map-named">
              A place, not on the map yet
            </h2>
            {named.map((item) => (
              <div key={item.id} class="map-named" data-item={item.id}>
                <button
                  type="button"
                  class={`map-named-open${item.waveId === chosen ? " is-chosen" : ""}`}
                  aria-current={item.waveId === chosen ? "true" : undefined}
                  onClick={() => planner.openItem(item)}
                >
                  <span class="map-named-title">{pinLabel(item)}</span>
                  <span class="pl-hint">{placeLine(item)}</span>
                </button>
                {searchHost !== null ? (
                  <button
                    type="button"
                    class="map-find"
                    disabled={finding === item.id}
                    aria-label={`Find ${item.location?.text ?? ""} on the map`}
                    onClick={() => void find(item)}
                  >
                    <Icon name="pin" /> {finding === item.id ? "Looking..." : "Find"}
                  </button>
                ) : null}
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </PlannerLayout>
  );
}
