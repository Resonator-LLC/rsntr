// A drag with the pointer, for the Calendar. With a mouse it begins once
// the pointer has moved a little, so a click stays a click. With a finger
// it begins after a short hold, so a swipe still scrolls; while it goes
// on, the page does not scroll. Once a drag ended, the click that follows
// it is swallowed.

export interface DragHandlers {
  /** The drag began. */
  readonly begin?: (event: PointerEvent) => void;
  readonly move: (event: PointerEvent) => void;
  readonly end: (event: PointerEvent) => void;
  readonly cancel: () => void;
}

const MOUSE_SLOP = 4;
const TOUCH_SLOP = 8;
const HOLD_MS = 450;

/** Follows a pointer from its `pointerdown`. Returns a function that stops following. */
export function follow(down: PointerEvent, handlers: DragHandlers): () => void {
  const mouse = down.pointerType === "mouse";
  const x0 = down.clientX;
  const y0 = down.clientY;
  let active = false;
  let done = false;
  let hold: ReturnType<typeof setTimeout> | undefined;

  const noScroll = (event: TouchEvent): void => {
    if (active) event.preventDefault();
  };
  const noMenu = (event: Event): void => {
    if (active || hold !== undefined) event.preventDefault();
  };

  const start = (event: PointerEvent): void => {
    active = true;
    handlers.begin?.(event);
    handlers.move(event);
  };

  const onMove = (event: PointerEvent): void => {
    if (event.pointerId !== down.pointerId) return;
    const far = Math.hypot(event.clientX - x0, event.clientY - y0);
    if (active) {
      handlers.move(event);
    } else if (mouse && far > MOUSE_SLOP) {
      start(event);
    } else if (!mouse && far > TOUCH_SLOP) {
      // a swipe: let the page scroll
      stop();
    }
  };

  const onUp = (event: PointerEvent): void => {
    if (event.pointerId !== down.pointerId) return;
    const was = active;
    stop();
    if (was) {
      handlers.end(event);
      swallowClick();
    }
  };

  const onCancel = (event: PointerEvent): void => {
    if (event.pointerId !== down.pointerId) return;
    const was = active;
    stop();
    if (was) handlers.cancel();
  };

  function stop(): void {
    if (done) return;
    done = true;
    clearTimeout(hold);
    hold = undefined;
    active = false;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    document.removeEventListener("touchmove", noScroll);
    document.removeEventListener("contextmenu", noMenu);
  }

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  document.addEventListener("touchmove", noScroll, { passive: false });
  document.addEventListener("contextmenu", noMenu);
  if (!mouse) {
    hold = setTimeout(() => {
      hold = undefined;
      if (!done) start(down);
    }, HOLD_MS);
  }
  return () => {
    const was = active;
    stop();
    if (was) handlers.cancel();
  };
}

function swallowClick(): void {
  const swallow = (event: Event): void => {
    event.stopPropagation();
    event.preventDefault();
  };
  window.addEventListener("click", swallow, { capture: true, once: true });
  // no click came: forget it
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
}
