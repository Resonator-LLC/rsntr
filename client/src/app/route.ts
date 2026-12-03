// The route of the application and its form in the URL fragment.
//
// A route names a place, a path inside that place, and optionally a wave.
// A place is the id of a projection, or `settings` (the shell's own page).
//
// Fragment forms:
//
//   (empty)                              the default projection, no wave
//   example.com/w+abc                    a wave, in the default projection
//   example.com/w+abc/~/conv+root/b+xyz  a blip of it
//   settings                             the settings page
//   ~agenda                              the projection `agenda`
//   ~calendar/week/2026-12-03            with a path of its own
//   ~notes:example.com/w+abc             showing a wave (or item)
//   ~calendar/week:example.com/w+abc/~/conv+root/b+xyz
//
// The bare wave reference is the form of the Apache Wave web client
// (`HistoryChangeListener`, `GwtWaverefEncoder`; Apache License 2.0), and
// the server's `/waveref/<ref>` redirects to `/#<ref>`. A wave reference
// starts with a domain, and a domain starts with a letter or a digit. So
// a fragment that starts with `~` is never a wave reference.
//
// Pure functions: `navigation.ts` binds them to `location` and `history`.

import { ModernIdSerialiser, WaveId, WaveRef, WaveletId } from "../model/id";
import { type WaveTarget, sameTarget, waveTarget } from "../shared/wave/target";

export type { WaveTarget } from "../shared/wave/target";

/** Wavelet ids in routes are in the modern form, `example.com/conv+root`. */
const serialiser = ModernIdSerialiser.INSTANCE;

/** Bare wave links open in this projection. */
export const DEFAULT_PROJECTION = "conversations";

/** The place of the settings page. Not a projection: the shell shows it. */
export const SETTINGS_PLACE = "settings";

/** The form of a place. */
const PLACE = /^[a-z][a-z0-9-]*$/;

export interface Route {
  /** A projection id, or `SETTINGS_PLACE`. */
  readonly place: string;
  /**
   * The place's own sub-route: text segments, decoded. Empty at its top.
   * Only the place gives them a meaning (a date, a view, a note).
   */
  readonly path: readonly string[];
  /** The wave (or planner item, which is a wave) shown, or null. */
  readonly wave: WaveTarget | null;
}

/** Whether `id` can be the id of a projection. */
export function isProjectionId(id: string): boolean {
  return PLACE.test(id) && id !== SETTINGS_PLACE;
}

/** The route to a projection: its top, or a path and a wave in it. */
export function projectionRoute(
  projection: string,
  path: readonly string[] = [],
  wave: WaveTarget | null = null,
): Route {
  return { place: projection, path, wave };
}

/** The default projection with no wave open. */
export const DEFAULT_ROUTE: Route = projectionRoute(DEFAULT_PROJECTION);

/** The route to a wave in the default projection. */
export function waveRoute(waveId: string): Route {
  return projectionRoute(DEFAULT_PROJECTION, [], waveTarget(waveId));
}

/** The route to the settings page. */
export const SETTINGS_ROUTE: Route = { place: SETTINGS_PLACE, path: [], wave: null };

/** The same route with another wave, or with none. */
export function withWave(route: Route, wave: WaveTarget | null): Route {
  return { place: route.place, path: route.path, wave };
}

function parseWaveRef(path: string): WaveTarget | null {
  try {
    const ref = WaveRef.decodeFromPath(path);
    return {
      waveId: ref.waveId.serialise(),
      waveletId: ref.waveletId === null ? null : serialiser.serialiseWaveletId(ref.waveletId),
      blipId: ref.waveletId === null || ref.documentId === null || ref.documentId === "" ? null : ref.documentId,
    };
  } catch {
    // `InvalidWaveRefError`, or an id the model refuses: whatever a
    // fragment says, it must not break the application.
    return null;
  }
}

/** Throws if the ids are not valid. */
function formatWaveRef(wave: WaveTarget): string {
  const waveId = WaveId.deserialise(wave.waveId);
  if (wave.blipId !== null) {
    // A blip is named within a wavelet; the default is the root conversation.
    const waveletId =
      wave.waveletId !== null
        ? serialiser.deserialiseWaveletId(wave.waveletId)
        : WaveletId.of(waveId.domain, "conv+root");
    return WaveRef.ofDocument(waveId, waveletId, wave.blipId).encodeToUriPathSegment();
  }
  if (wave.waveletId !== null) {
    return WaveRef.ofWavelet(waveId, serialiser.deserialiseWaveletId(wave.waveletId)).encodeToUriPathSegment();
  }
  return WaveRef.of(waveId).encodeToUriPathSegment();
}

/** `place[/segment...][:waveref]` (what follows the `~`); null if malformed. */
function parsePlaced(text: string): Route | null {
  const colon = text.indexOf(":");
  const head = colon < 0 ? text : text.slice(0, colon);
  const [place, ...rest] = head.split("/");
  if (place === undefined || !PLACE.test(place)) {
    return null;
  }
  const path: string[] = [];
  for (const segment of rest) {
    if (segment === "") {
      // A trailing or doubled slash.
      continue;
    }
    try {
      path.push(decodeURIComponent(segment));
    } catch {
      return null;
    }
  }
  if (place === SETTINGS_PLACE) {
    return { place, path, wave: null };
  }
  // A wave reference that does not parse is dropped; the place stays.
  return { place, path, wave: colon < 0 ? null : parseWaveRef(text.slice(colon + 1)) };
}

/**
 * The route a fragment names (with or without the leading `#`). An empty or
 * invalid fragment is the default route.
 */
export function parseFragment(fragment: string): Route {
  let text = fragment.startsWith("#") ? fragment.slice(1) : fragment;
  // Tolerate `#/example.com/w+abc` and `#!example.com/w+abc`.
  text = text.replace(/^[!/]+/, "");
  if (text === "") {
    return DEFAULT_ROUTE;
  }
  if (text === SETTINGS_PLACE) {
    return SETTINGS_ROUTE;
  }
  if (text.startsWith("~")) {
    return parsePlaced(text.slice(1)) ?? DEFAULT_ROUTE;
  }
  const wave = parseWaveRef(text);
  return wave === null ? DEFAULT_ROUTE : projectionRoute(DEFAULT_PROJECTION, [], wave);
}

/**
 * The fragment of a route, without the leading `#`; empty for the default
 * route. Throws if the place or the wave's ids are not valid.
 */
export function formatFragment(route: Route): string {
  if (!PLACE.test(route.place)) {
    throw new Error(`not a place: ${route.place}`);
  }
  const wave = route.wave === null || route.place === SETTINGS_PLACE ? "" : formatWaveRef(route.wave);
  if (route.path.length === 0) {
    // The forms older than projections stay as they were.
    if (route.place === DEFAULT_PROJECTION) {
      return wave;
    }
    if (route.place === SETTINGS_PLACE) {
      return SETTINGS_PLACE;
    }
  }
  let text = `~${route.place}`;
  for (const segment of route.path) {
    if (segment === "") {
      throw new Error("an empty path segment");
    }
    text += `/${encodeURIComponent(segment)}`;
  }
  return wave === "" ? text : `${text}:${wave}`;
}

/** The fragment of a wave in the default projection; null if the id is not valid. */
export function fragmentForWave(waveId: string): string | null {
  try {
    return formatFragment(waveRoute(waveId));
  } catch {
    return null;
  }
}

export function sameRoute(a: Route, b: Route): boolean {
  return (
    a.place === b.place &&
    a.path.length === b.path.length &&
    a.path.every((segment, i) => segment === b.path[i]) &&
    sameTarget(a.wave, b.wave)
  );
}

/**
 * The absolute URL of a route, given the URL of the page (whose fragment is
 * replaced).
 */
export function urlForRoute(route: Route, pageUrl: string): string {
  const hash = pageUrl.indexOf("#");
  const base = hash < 0 ? pageUrl : pageUrl.slice(0, hash);
  const fragment = formatFragment(route);
  return fragment === "" ? base : `${base}#${fragment}`;
}
