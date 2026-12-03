// What the Map shows, computed from the items and the session. Pure.
import { dates, matches, type Item, type NewItem } from "../../planner";

/** What kind of item a pin is: over, to come (today too), or with no day. */
export type Kind = "past" | "future" | "notes";

export const KINDS: readonly { readonly kind: Kind; readonly label: string }[] = [
  { kind: "past", label: "Past" },
  { kind: "future", label: "Future" },
  { kind: "notes", label: "Notes" },
];

/** The name of the fold that hides a kind (`PlannerUi.folded`). */
export const hiddenFold = (kind: Kind): string => `map.hide.${kind}`;

/** An item that has a point on the map. */
export interface Pin {
  readonly item: Item;
  readonly lat: number;
  readonly lon: number;
  readonly label: string;
}

/** What OpenStreetMap asks to be shown under its tiles. */
export const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

/**
 * The URL pattern of the map tiles: the first image host the server
 * allows that names one host (not `*.`), in OpenStreetMap's form. Null when
 * there is none: then there is no map.
 */
export function tileUrl(imageHosts: readonly string[] | undefined): string | null {
  const host = imageHosts?.find((h) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(h));
  return host === undefined ? null : `${host}/{z}/{x}/{y}.png`;
}

export function kindOf(item: Item, today: string, zone = dates.deviceZone()): Kind {
  if (!item.start) return "notes";
  return dates.dayOf(dates.shownStart(item.start, item.tz, zone)) < today ? "past" : "future";
}

/** The words of a pin: the title, else the place, else "Untitled". */
export const pinLabel = (item: Item): string => item.title || item.location?.text || "Untitled";

/** The items with a point that match the words and whose kind is shown. */
export function pinsOf(
  items: readonly Item[],
  words: string,
  hidden: ReadonlySet<Kind>,
  today: string,
  zone = dates.deviceZone(),
): Pin[] {
  const pins: Pin[] = [];
  for (const item of items) {
    const lat = item.location?.lat;
    const lon = item.location?.lon;
    if (lat === undefined || lon === undefined || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (hidden.has(kindOf(item, today, zone)) || !matches(item, words)) continue;
    pins.push({ item, lat, lon, label: pinLabel(item) });
  }
  return pins;
}

/** Items whose place is a name only, not found on the map yet. */
export function namedOnly(items: readonly Item[], words: string): Item[] {
  return items.filter((item) => item.location?.text && item.location.lat === undefined && matches(item, words));
}

/** South-west and north-east corners around the pins; null for none. */
export function boundsOf(pins: readonly Pin[]): [[number, number], [number, number]] | null {
  if (pins.length === 0) return null;
  let south = 90;
  let west = 180;
  let north = -90;
  let east = -180;
  for (const pin of pins) {
    south = Math.min(south, pin.lat);
    north = Math.max(north, pin.lat);
    west = Math.min(west, pin.lon);
    east = Math.max(east, pin.lon);
  }
  return [
    [south, west],
    [north, east],
  ];
}

/** A new note at a point of the map, five decimals (about a metre). */
export function pinAt(lat: number, lon: number): NewItem {
  const at = { lat: Number(lat.toFixed(5)), lon: Number(lon.toFixed(5)) };
  return { location: { text: `${at.lat}, ${at.lon}`, ...at } };
}

/** The day of an item and its place, for a line under its title. */
export function placeLine(item: Item, zone = dates.deviceZone()): string {
  const day = item.start ? dates.formatDay(dates.dayOf(dates.shownStart(item.start, item.tz, zone))) : "";
  return [day, item.location?.text].filter(Boolean).join(", ");
}
