// The divider between the wave list and the wave: dragged, or moved with
// the keys of a window splitter (WAI-ARIA APG), to any width up to a share
// of the window, or all the way left, where the list goes and the wave
// takes the whole width. The width is this device's, kept in localStorage;
// none kept means the stylesheet's (`--search-w`).

/** The list's width in px: 0 is hidden, `null` the stylesheet's. */
export type SearchWidth = number | null;

const KEY = "resonator.searchWidth";
/** The last open width, which a hidden list comes back to. */
const OPEN_KEY = "resonator.searchWidthOpen";

/** Narrowest open list, in rem; a drag below half of it hides the list. */
export const MIN_OPEN_REM = 12;
/** Widest list: this share of the room for both panels. */
export const MAX_SHARE = 0.6;
/** Arrow key steps, in px (Shift: the large one). */
export const STEP = 16;
export const LARGE_STEP = 64;

/** A wanted width made a possible one: hidden, or between the bounds. */
export function clampWidth(px: number, room: number, rem: number): number {
  const min = MIN_OPEN_REM * rem;
  const max = Math.max(min, Math.floor(room * MAX_SHARE));
  if (!Number.isFinite(px) || px < min / 2) {
    return 0;
  }
  return Math.round(Math.min(max, Math.max(min, px)));
}

/** A stored width, or `null` for anything that is not one. */
export function parseWidth(text: string | null): SearchWidth {
  if (text === null || text.trim() === "") {
    return null;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 && n < 100_000 ? Math.round(n) : null;
}

export function loadWidth(storage: Pick<Storage, "getItem"> | null, key: "width" | "open" = "width"): SearchWidth {
  try {
    return parseWidth(storage?.getItem(key === "width" ? KEY : OPEN_KEY) ?? null);
  } catch {
    return null;
  }
}

/** Keeps the width, and an open one as the width to come back to. */
export function saveWidth(storage: Pick<Storage, "setItem"> | null, width: SearchWidth): void {
  try {
    storage?.setItem(KEY, width === null ? "" : String(width));
    if (width !== null && width > 0) {
      storage?.setItem(OPEN_KEY, String(width));
    }
  } catch {
    // Private mode or blocked storage: the width holds for this visit.
  }
}

/**
 * The width after a key on the splitter, or `undefined` for keys it does
 * not take. `current` is the list's width now, `restore` the width Enter
 * brings back a hidden list to.
 */
export function widthForKey(
  key: string,
  shift: boolean,
  current: number,
  restore: number,
  room: number,
  rem: number,
): number | undefined {
  const step = shift ? LARGE_STEP : STEP;
  switch (key) {
    case "ArrowLeft":
      // From the narrowest open width the next step left hides the list.
      return current <= MIN_OPEN_REM * rem ? 0 : clampWidth(Math.max(current - step, MIN_OPEN_REM * rem), room, rem);
    case "ArrowRight":
      return clampWidth(current === 0 ? MIN_OPEN_REM * rem : current + step, room, rem);
    case "Home":
      return 0;
    case "End":
      return clampWidth(Number.MAX_SAFE_INTEGER, room, rem);
    case "Enter":
      return current === 0 ? clampWidth(restore, room, rem) : 0;
    default:
      return undefined;
  }
}

/** This page's localStorage, if it may be used. */
export function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
