// The divider between the wave list and the wave panel (splitter.ts has
// the rules): drag it, double-click it, or focus it and use the arrows,
// Home, End and Enter. Hidden on phones, where one panel shows at a time.

import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";

import { type SearchWidth, clampWidth, widthForKey } from "./splitter";

interface Measure {
  /** The list's width now (0 when hidden). */
  readonly current: number;
  /** The room for the list and the wave together. */
  readonly room: number;
  readonly rem: number;
  /** Where the list starts, in client x. */
  readonly left: number;
  readonly half: number;
}

function measure(body: HTMLElement, splitter: HTMLElement): Measure {
  const style = getComputedStyle(body);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const search = body.querySelector<HTMLElement>(".app-search");
  const rect = body.getBoundingClientRect();
  return {
    current: search?.offsetWidth ?? 0,
    room: body.clientWidth - padLeft - padRight - splitter.offsetWidth,
    rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16,
    left: rect.left + padLeft,
    half: splitter.offsetWidth / 2,
  };
}

export function SearchSplitter({
  body,
  width,
  restore,
  onChange,
}: {
  body: RefObject<HTMLElement | null>;
  width: SearchWidth;
  /** The width Enter or a double-click gives a hidden list. */
  restore: () => number;
  /** A new width; `done` when the change is finished and may be kept. */
  onChange: (width: number, done: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; moved: boolean } | null>(null);

  // The splitter's value for assistive technology, from the real layout.
  const describe = (): void => {
    const el = ref.current;
    const b = body.current;
    if (el === null || b === null) {
      return;
    }
    const m = measure(b, el);
    const max = clampWidth(Number.MAX_SAFE_INTEGER, m.room, m.rem);
    el.setAttribute("aria-valuemin", "0");
    el.setAttribute("aria-valuemax", String(max));
    el.setAttribute("aria-valuenow", String(Math.min(m.current, max)));
    el.setAttribute("aria-valuetext", m.current === 0 ? "Wave list hidden" : `Wave list ${m.current} pixels wide`);
  };
  useLayoutEffect(describe);
  useEffect(() => {
    window.addEventListener("resize", describe);
    return () => window.removeEventListener("resize", describe);
  });

  const toggle = (): void => {
    const el = ref.current;
    const b = body.current;
    if (el === null || b === null) {
      return;
    }
    const m = measure(b, el);
    const next = widthForKey("Enter", false, m.current, restore(), m.room, m.rem);
    if (next !== undefined) {
      onChange(next, true);
    }
  };

  return (
    <div
      ref={ref}
      class="app-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="Wave list width"
      aria-controls="app-search"
      tabIndex={0}
      title="Drag to resize the wave list; double-click to hide or show it"
      onPointerDown={(event) => {
        if (event.button !== 0 || ref.current === null) {
          return;
        }
        event.preventDefault();
        ref.current.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, moved: false };
        body.current?.classList.add("is-resizing");
      }}
      onPointerMove={(event) => {
        const el = ref.current;
        const b = body.current;
        if (drag.current?.id !== event.pointerId || el === null || b === null) {
          return;
        }
        drag.current.moved = true;
        const m = measure(b, el);
        onChange(clampWidth(event.clientX - m.left - m.half, m.room, m.rem), false);
      }}
      onPointerUp={(event) => {
        if (drag.current?.id !== event.pointerId) {
          return;
        }
        const moved = drag.current.moved;
        drag.current = null;
        body.current?.classList.remove("is-resizing");
        const el = ref.current;
        const b = body.current;
        // A click alone keeps the stylesheet's width.
        if (moved && el !== null && b !== null) {
          onChange(measure(b, el).current, true);
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
        body.current?.classList.remove("is-resizing");
      }}
      onDblClick={toggle}
      onKeyDown={(event) => {
        const el = ref.current;
        const b = body.current;
        if (el === null || b === null || event.ctrlKey || event.metaKey || event.altKey) {
          return;
        }
        const m = measure(b, el);
        const next = widthForKey(event.key, event.shiftKey, m.current, restore(), m.room, m.rem);
        if (next !== undefined) {
          event.preventDefault();
          onChange(next, true);
        }
      }}
      data-width={width === null ? "default" : String(width)}
    />
  );
}
