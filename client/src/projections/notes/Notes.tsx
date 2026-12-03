// The Notes projection: every item as a tree, any note can hold others.
// Dragging a note onto another puts it under it, onto the edge of one
// before or after it. A mouse drags at once; a finger holds still for a
// moment first, so a swipe still scrolls. The keyboard moves a note with
// Alt and the arrows, and the item editor has "Under" and up and down.
// Ported from planator's Notes.
import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import "./notes.css";

import type { ProjectionProps } from "../../app/projection";
import type { Item } from "../../planner";
import { Icon, ItemMarks, ItemRow, PlannerLayout, firstLine, itemDetails, itemTitle, itemWhen } from "../../planner/ui";
import { PlusIcon, SearchIcon } from "../../shared/icons";
import { type Move, type NoteRow, type Step, type Zone, dropMove, foundNotes, noteRows, stepMove, topMove, zoneAt } from "./notesModel";

/** How long a finger holds still before a drag starts, ms. */
const HOLD = 450;
/** How far a pointer may move and still be a press, px. */
const SLOP = 8;

interface Press {
  id: string;
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  started: boolean;
  timer: number | undefined;
  /** Takes the listeners of the window away again. */
  off: () => void;
}

interface Over {
  id: string;
  zone: Zone;
}

export function Notes({ services, route, topBarSlot }: ProjectionProps) {
  const { planner } = services;
  const { store, ui } = planner;

  const items = store.items.value;
  const ready = store.ready.value;
  const words = ui.query.value;
  const closed = ui.closed.value;
  const chosen = route.wave?.waveId ?? null;
  const searching = words.trim() !== "";

  const rows = useMemo(() => (searching ? [] : noteRows(items, closed)), [items, closed, searching]);
  const found = useMemo(() => (searching ? foundNotes(items, words) : []), [items, words, searching]);

  // the one row in the tab order (a roving tab stop)
  const [focused, setFocused] = useState<string | null>(null);
  const current =
    rows.find((r) => r.item.id === focused)?.item.id ??
    rows.find((r) => r.item.waveId === chosen)?.item.id ??
    rows[0]?.item.id;
  const treeRef = useRef<HTMLDivElement>(null);
  // a row moved by keys keeps the focus, also when it moves in the page
  const refocus = useRef<string | null>(null);
  const [said, setSaid] = useState("");

  const focusRow = (id: string | undefined): void => {
    if (id === undefined) return;
    setFocused(id);
    treeRef.current?.querySelector<HTMLElement>(`[data-note="${id}"]`)?.focus();
  };

  useEffect(() => {
    const id = refocus.current;
    if (id === null) return;
    const row = treeRef.current?.querySelector<HTMLElement>(`[data-note="${id}"]`);
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (row && lost) row.focus();
  });

  const titleOf = (id: string): string => {
    const item = store.item(id);
    return item ? itemTitle(item) : "";
  };

  const move = (id: string, to: Move): void => {
    if (to.parent !== undefined) ui.fold(to.parent, false);
    void store.moveTo(id, to.parent, to.index);
    const where = to.parent === undefined ? "at the top level" : `under ${titleOf(to.parent)}`;
    setSaid(`${titleOf(id)} is now ${where}, place ${to.index + 1}.`);
  };

  const step = (row: NoteRow, how: Step): void => {
    const to = stepMove(items, row.item.id, how);
    if (to === null) return;
    refocus.current = row.item.id;
    window.setTimeout(() => {
      if (refocus.current === row.item.id) refocus.current = null;
    }, 1000);
    setFocused(row.item.id);
    move(row.item.id, to);
  };

  const addUnder = (id: string): void => {
    ui.fold(id, false);
    void planner.newItem({ parent: id });
  };

  const open = (item: Item): void => {
    setFocused(item.id);
    planner.openItem(item);
  };

  const onKey = (event: KeyboardEvent, row: NoteRow, at: number): void => {
    // keys on a button of the row are the button's
    if (event.target !== event.currentTarget) return;
    const id = row.item.id;
    const isClosed = closed.has(id);
    const alt = event.altKey && !event.ctrlKey && !event.metaKey;
    let done = true;
    if (alt && event.key === "ArrowUp") step(row, "up");
    else if (alt && event.key === "ArrowDown") step(row, "down");
    else if (alt && event.key === "ArrowRight") step(row, "in");
    else if (alt && event.key === "ArrowLeft") step(row, "out");
    else if (event.altKey || event.ctrlKey || event.metaKey) done = false;
    else if (event.key === "ArrowDown") focusRow(rows[at + 1]?.item.id);
    else if (event.key === "ArrowUp") focusRow(rows[at - 1]?.item.id);
    else if (event.key === "Home") focusRow(rows[0]?.item.id);
    else if (event.key === "End") focusRow(rows[rows.length - 1]?.item.id);
    else if (event.key === "ArrowRight") {
      if (row.kids > 0 && isClosed) ui.fold(id, false);
      else if (row.kids > 0) focusRow(rows[at + 1]?.item.id);
    } else if (event.key === "ArrowLeft") {
      if (row.kids > 0 && !isClosed) ui.fold(id, true);
      else focusRow(row.parent);
    } else if (event.key === "Enter" || event.key === " ") open(row.item);
    else if (event.key === "+" || event.key === "Insert") addUnder(id);
    else done = false;
    if (done) event.preventDefault();
  };

  // ---- dragging, with a mouse, a pen or a finger ----

  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<Over | null>(null);
  const [overTop, setOverTop] = useState(false);
  const press = useRef<Press | null>(null);
  const target = useRef<{ over: Over | null; top: boolean }>({ over: null, top: false });
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const aim = (x: number, y: number): void => {
    const moved = press.current?.id;
    if (moved === undefined) return;
    const hit = document.elementFromPoint(x, y);
    const top = !!hit?.closest(".notes-top");
    const node = top ? null : (hit?.closest<HTMLElement>("[data-note]") ?? null);
    let next: Over | null = null;
    if (node !== null && treeRef.current?.contains(node)) {
      const id = node.dataset.note!;
      const box = node.getBoundingClientRect();
      const zone = zoneAt((y - box.top) / box.height);
      if (dropMove(itemsRef.current, moved, id, zone) !== null) next = { id, zone };
    }
    const onTop = top && topMove(itemsRef.current, moved) !== null;
    target.current = { over: next, top: onTop };
    setOver(next);
    setOverTop(onTop);
    // near an edge of the view, it scrolls
    const view = treeRef.current?.closest<HTMLElement>(".pl-view");
    if (view) {
      const box = view.getBoundingClientRect();
      const edge = 40;
      if (y < box.top + edge) view.scrollBy(0, -12);
      else if (y > box.bottom - edge) view.scrollBy(0, 12);
    }
  };

  const start = (): void => {
    const p = press.current;
    if (p === null || p.started) return;
    p.started = true;
    setDragging(p.id);
  };

  const finish = (drop: boolean): void => {
    const p = press.current;
    press.current = null;
    if (p === null) return;
    window.clearTimeout(p.timer);
    p.off();
    const { over: aimed, top } = target.current;
    target.current = { over: null, top: false };
    setDragging(null);
    setOver(null);
    setOverTop(false);
    if (!p.started) return;
    // the click that ends a drag opens nothing
    const swallow = (event: Event): void => {
      event.stopPropagation();
      event.preventDefault();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    window.setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
    if (!drop) return;
    const to = top
      ? topMove(itemsRef.current, p.id)
      : aimed
        ? dropMove(itemsRef.current, p.id, aimed.id, aimed.zone)
        : null;
    if (to !== null) move(p.id, to);
  };

  const onPointerDown = (event: PointerEvent, id: string): void => {
    if (event.button !== 0 || press.current !== null) return;
    if ((event.target as Element).closest(".notes-fold, .notes-add")) return;
    const touch = event.pointerType === "touch";
    const pointerId = event.pointerId;
    const onMove = (e: PointerEvent): void => {
      const p = press.current;
      if (p === null || e.pointerId !== pointerId) return;
      if (!p.started) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) <= SLOP) return;
        // a finger that moves before the hold scrolls; a mouse drags
        if (p.touch) {
          finish(false);
          return;
        }
        start();
      }
      aim(e.clientX, e.clientY);
    };
    const onUp = (e: PointerEvent): void => {
      if (e.pointerId === pointerId) finish(true);
    };
    const onCancel = (e: PointerEvent): void => {
      if (e.pointerId === pointerId) finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    press.current = {
      id,
      pointerId,
      touch,
      x: event.clientX,
      y: event.clientY,
      started: false,
      timer: touch ? window.setTimeout(start, HOLD) : undefined,
      off: () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      },
    };
  };

  // while a finger drags, the page does not scroll and no menu opens
  useEffect(() => {
    const el = treeRef.current;
    if (!el) return;
    const hold = (event: Event): void => {
      if (press.current?.started) event.preventDefault();
    };
    const menu = (event: Event): void => {
      if (press.current?.touch) event.preventDefault();
    };
    el.addEventListener("touchmove", hold, { passive: false });
    el.addEventListener("contextmenu", menu);
    return () => {
      el.removeEventListener("touchmove", hold);
      el.removeEventListener("contextmenu", menu);
    };
  }, [ready, searching]);

  useEffect(
    () => () => {
      const p = press.current;
      press.current = null;
      if (p !== null) {
        window.clearTimeout(p.timer);
        p.off();
      }
    },
    [],
  );

  // ---- drawing ----

  const node = (row: NoteRow, at: number) => {
    const { item, kids } = row;
    const isClosed = closed.has(item.id);
    const isChosen = item.waveId === chosen;
    const when = itemWhen(item, true);
    const details = itemDetails(item);
    const note = firstLine(item);
    const zone = over?.id === item.id ? over.zone : null;
    return (
      <div
        key={item.id}
        class={`notes-node${zone ? ` is-${zone}` : ""}${dragging === item.id ? " is-dragged" : ""}${isChosen ? " is-chosen" : ""}`}
        data-note={item.id}
        data-depth={row.depth}
        role="treeitem"
        aria-level={row.depth + 1}
        aria-setsize={row.size}
        aria-posinset={row.pos}
        aria-expanded={kids > 0 ? !isClosed : undefined}
        aria-selected={isChosen}
        aria-labelledby={`notes-r-${item.id}`}
        tabIndex={item.id === current ? 0 : -1}
        onKeyDown={(event) => onKey(event, row, at)}
        onFocus={(event) => {
          if (event.target !== event.currentTarget) return;
          if (refocus.current !== item.id) refocus.current = null;
          setFocused(item.id);
        }}
        onPointerDown={(event) => onPointerDown(event, item.id)}
      >
        {row.lines.map((on, i) => (
          <span key={i} class={`pl-rail${on ? " is-on" : ""}`} />
        ))}
        {row.depth > 0 ? <span class={`pl-rail is-on pl-elbow${row.last ? " is-last" : ""}`} /> : null}
        {kids > 0 ? (
          <button
            type="button"
            class="notes-fold"
            tabIndex={-1}
            aria-label={isClosed ? "Show what is under it" : "Hide what is under it"}
            onClick={() => {
              setFocused(item.id);
              ui.fold(item.id, !isClosed);
            }}
          >
            <Icon name={isClosed ? "right" : "down"} size={0.875} />
          </button>
        ) : (
          <span class="notes-fold" />
        )}
        <button
          type="button"
          class={`pl-row notes-row${isChosen ? " is-chosen" : ""}`}
          tabIndex={-1}
          id={`notes-r-${item.id}`}
          data-item={item.id}
          onClick={() => open(item)}
        >
          {item.todo ? (
            // words of its own, not a title: a title joins the name of the
            // row without a space ("To doBuy bread"), and the name then no
            // longer holds the text that shows
            <span class="pl-row-todo">
              <Icon name="todo" />
              <span class="visually-hidden">To do: </span>
            </span>
          ) : null}
          {when ? <span class="pl-row-when notes-when">{when}</span> : null}
          <span class="pl-row-what">
            <span class="pl-row-title notes-title">{itemTitle(item)}</span>
            {details ? <span class="pl-row-details notes-more">{details}</span> : null}
            {item.title && note ? <span class="pl-row-details pl-row-note notes-more">{note}</span> : null}
          </span>
          {item.start ? <span class="notes-date">{item.start.slice(0, 10)}</span> : null}
          <ItemMarks item={item} />
        </button>
        {kids > 0 && isClosed ? (
          // the number is drawn by CSS: aria-expanded tells that it is folded
          <span class="notes-count" data-count={kids} aria-hidden="true" />
        ) : null}
        <button
          type="button"
          class="notes-add"
          tabIndex={-1}
          aria-label="New note under this one"
          title="New note under this one"
          onClick={() => addUnder(item.id)}
        >
          <Icon name="plus" size={0.875} />
        </button>
      </div>
    );
  };

  const head = (
    <div class="search-head notes-head">
      <form class="search-form" role="search" onSubmit={(event) => event.preventDefault()}>
        <label class="search-box">
          <SearchIcon />
          <span class="visually-hidden">Filter notes</span>
          <input
            class="search-input"
            type="search"
            value={words}
            placeholder="Filter notes"
            enterKeyHint="search"
            autoComplete="off"
            spellcheck={false}
            onInput={(event) => (ui.query.value = event.currentTarget.value)}
          />
        </label>
      </form>
      <button type="button" class="btn btn-primary search-new" data-action="new-item" onClick={() => void planner.newItem()}>
        <PlusIcon />
        <span class="search-new-text">New note</span>
      </button>
    </div>
  );

  return (
    <PlannerLayout
      services={services}
      route={route}
      label="Notes"
      empty="Pick a note on the left, or make one with New note."
    >
      {topBarSlot !== null ? createPortal(head, topBarSlot) : null}
      <div class="pl-view-inner notes-view">
        {!ready ? (
          <p class="pl-hint" role="status">
            {store.status.value.error !== null ? "The notes could not be read. Trying again..." : "Opening..."}
          </p>
        ) : searching ? (
          <div class="notes-found" role="list" aria-label="Found notes">
            {found.map((item) => (
              <div key={item.id} role="listitem">
                <ItemRow item={item} day chosen={item.waveId === chosen} onOpen={open} />
              </div>
            ))}
            {found.length === 0 ? <p class="pl-hint notes-none">Nothing found.</p> : null}
          </div>
        ) : (
          <>
            <div
              ref={treeRef}
              class={`notes${dragging !== null ? " is-dragging" : ""}`}
              role="tree"
              aria-label="Notes"
              aria-describedby="notes-keys"
            >
              {rows.map(node)}
            </div>
            <p id="notes-keys" class="visually-hidden">
              Arrow keys go through the notes and fold them. Enter opens a note. Alt with an arrow moves it. Plus
              makes a note under it.
            </p>
            {rows.length === 0 ? (
              <p class="pl-hint notes-none">No notes yet. New note makes one; any note can hold others.</p>
            ) : null}
            {dragging !== null ? (
              <div class={`notes-top${overTop ? " is-over" : ""}`} aria-hidden="true">
                Drop here for the top level
              </div>
            ) : null}
          </>
        )}
        <p class="visually-hidden" role="status">
          {said}
        </p>
      </div>
    </PlannerLayout>
  );
}
