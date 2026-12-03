// Days as columns, hours down the side: a thing sits at its time and is as
// tall as it is long. Whole-day things are in a strip on top. For a day and
// a week. Ported from planator's TimeGrid; dragging is new: drag over the
// hours to make a thing that long, drag a thing to move it, drag its lower
// edge to make it longer or shorter.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

import { dates, type Item, type ItemPatch } from "../../planner";
import { Icon, itemTitle } from "../../planner/ui";
import {
  type Placed,
  type Segment,
  clockOf,
  column,
  minutesAt,
  minutesOfClock,
  moveSegment,
  openingMinutes,
  rangeOf,
  resizeTo,
  snapped,
} from "./calendarModel";
import { follow } from "./drag";

/** Whole-day things a day shows before it says how many more. */
const ROOM = 3;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const DAY = 24 * 60;

type Drag =
  | { readonly kind: "new"; readonly day: string; readonly from: number; readonly to: number }
  | { readonly kind: "move" | "resize"; readonly id: string; readonly day: string; readonly from: number; readonly to: number };

export interface TimeGridProps {
  readonly days: readonly string[];
  readonly segments: ReadonlyMap<string, readonly Segment[]>;
  readonly today: string;
  /** `HH:mm` of the device. */
  readonly clock: string;
  readonly selected: string;
  /** The wave of the item that is open. */
  readonly chosen: string | null;
  /** A day where a whole-day thing would be dropped. */
  readonly dropDay: string | null;
  readonly onPick: (day: string) => void;
  readonly onOpen: (segment: Segment) => void;
  readonly onAdd: (day: string, time?: string, duration?: number) => void;
  readonly onChange: (item: Item, patch: ItemPatch) => void;
  /** Starts a drag of a whole-day thing to another day. */
  readonly onDragDay: (event: PointerEvent, segment: Segment) => void;
}

const pct = (minutes: number): string => `${(minutes / DAY) * 100}%`;
const weekday = (day: string): string => dates.formatDay(day).slice(0, 3);

export function TimeGrid(props: TimeGridProps) {
  const { days, segments, today, clock, selected, chosen, dropDay } = props;
  const body = useRef<HTMLDivElement>(null);
  const cols = useRef(new Map<string, HTMLElement>());
  const [drag, setDrag] = useState<Drag | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);

  const columns = days.map((day) => ({ day, ...column(segments.get(day) ?? []) }));
  const anyWhole = columns.some((c) => c.whole.length > 0);
  // on a phone the hours are written on the lines of one day, today if shown
  const hourDay = days.includes(today) ? today : days[0];
  const nowAt = minutesOfClock(clock);
  const single = days.length === 1;

  // opens at what matters: a little before now, the first thing, or the morning
  const opening = openingMinutes(
    // what goes on from the day before does not count: it starts at midnight
    columns.flatMap((c) => c.placed.filter((p) => p.segment.first)),
    days.includes(today) ? nowAt : null,
  );
  const firstDay = days[0];
  // before the first paint, so the hours do not jump
  useLayoutEffect(() => {
    const el = body.current;
    if (el === null) return;
    const hours = el.firstElementChild as HTMLElement | null;
    el.scrollTop = ((hours?.offsetHeight ?? 0) * opening) / DAY;
    // only when other days are shown, not at each change of an item
  }, [firstDay, days.length]);

  /** The column under a point, and the minute there. */
  const at = (event: PointerEvent, only?: string): { day: string; minute: number } | null => {
    let found: { day: string; box: DOMRect } | null = null;
    for (const [day, el] of cols.current) {
      if (only !== undefined && day !== only) continue;
      const box = el.getBoundingClientRect();
      if (found === null || (event.clientX >= box.left && event.clientX < box.right)) {
        found = { day, box };
        if (event.clientX >= box.left && event.clientX < box.right) break;
      }
    }
    if (found === null) return null;
    return { day: found.day, minute: ((event.clientY - found.box.top) / found.box.height) * DAY };
  };

  const track = (event: PointerEvent, next: (e: PointerEvent) => Drag | null, end: (d: Drag) => void): void => {
    if (event.button !== 0) return;
    stopDrag.current?.();
    let last: Drag | null = null;
    stopDrag.current = follow(event, {
      move: (e) => {
        last = next(e);
        setDrag(last);
      },
      end: () => {
        setDrag(null);
        if (last !== null) end(last);
      },
      cancel: () => setDrag(null),
    });
  };

  // over empty hours: a new thing as long as the drag
  const onColumnDown = (event: PointerEvent, day: string): void => {
    const el = cols.current.get(day);
    if (el === undefined) return;
    const box = el.getBoundingClientRect();
    const anchor = minutesAt(event.clientY - box.top, box.height);
    track(
      event,
      (e) => {
        const point = at(e, day);
        return point === null ? null : { kind: "new", day, ...rangeOf(anchor, minutesAt(point.minute, DAY)) };
      },
      (d) => props.onAdd(d.day, clockOf(d.from), d.to - d.from),
    );
  };

  const onChipDown = (event: PointerEvent, p: Placed): void => {
    event.stopPropagation();
    const col = cols.current.get(p.segment.day);
    if (col === undefined) return;
    // where on the thing it was taken, as minutes from its top: the hours
    // may scroll under the pointer (a focused thing is scrolled into view)
    const chip = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const grab = ((event.clientY - chip.top) / col.getBoundingClientRect().height) * DAY;
    const length = p.to - p.from;
    track(
      event,
      (e) => {
        const point = at(e);
        if (point === null) return null;
        const from = snapped(point.minute - grab);
        return { kind: "move", id: p.id, day: point.day, from, to: Math.min(DAY, from + length) };
      },
      (d) => {
        const patch = moveSegment(p.segment, d.day, d.from);
        if (patch !== null) props.onChange(p.segment.item, patch);
      },
    );
  };

  const onEdgeDown = (event: PointerEvent, p: Placed): void => {
    event.stopPropagation();
    track(
      event,
      (e) => {
        const point = at(e, p.segment.day);
        if (point === null) return null;
        const to = Math.min(DAY, Math.max(p.from + 15, snapped(point.minute)));
        return { kind: "resize", id: p.id, day: p.segment.day, from: p.from, to };
      },
      (d) => {
        const patch = resizeTo(p.segment, d.to);
        if (patch !== null) props.onChange(p.segment.item, patch);
      },
    );
  };

  const chipClass = (s: Segment): string =>
    `calendar-tchip${s.item.todo ? " is-todo" : ""}${s.item.waveId === chosen ? " is-open" : ""}${s.first ? "" : " is-cont"}${s.more ? " is-more" : ""}`;

  return (
    <div class={`calendar-tg${single ? " is-single" : ""}`} style={{ "--calendar-cols": String(days.length) }}>
      <div class="calendar-tg-heads">
        <span class="calendar-tg-gutter" />
        {days.map((day) => (
          <button
            key={day}
            type="button"
            class={`calendar-tg-head${day === today ? " is-today" : ""}${day === selected ? " is-selected" : ""}${day === dropDay ? " is-drop" : ""}`}
            data-day={day}
            aria-pressed={day === selected}
            aria-current={day === today ? "date" : undefined}
            onClick={() => props.onPick(day)}
            onDblClick={() => props.onAdd(day)}
          >
            <span class="calendar-tg-wd" aria-hidden="true">
              {weekday(day)}
            </span>
            <span class="calendar-tg-n" aria-hidden="true">
              {Number(day.slice(8, 10))}
            </span>
            <span class="visually-hidden">{dates.formatDay(day)}</span>
          </button>
        ))}
      </div>

      {anyWhole ? (
        <div class="calendar-tg-wholes">
          <span class="calendar-tg-gutter" />
          {columns.map((c) => (
            <div key={c.day} class={`calendar-tg-whole${c.day === dropDay ? " is-drop" : ""}`} data-day={c.day}>
              {c.whole.slice(0, ROOM).map((s) => (
                <button
                  key={s.item.id}
                  type="button"
                  class={`${chipClass(s)} is-whole`}
                  data-item={s.item.id}
                  title={itemTitle(s.item)}
                  aria-current={s.item.waveId === chosen ? "true" : undefined}
                  onPointerDown={(e) => props.onDragDay(e, s)}
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onOpen(s);
                  }}
                >
                  {s.item.todo ? <Icon name="todo" /> : null}
                  <span class="calendar-what">{itemTitle(s.item)}</span>
                </button>
              ))}
              {c.whole.length > ROOM ? (
                <button type="button" class="calendar-tg-more" onClick={() => props.onPick(c.day)}>
                  +{c.whole.length - ROOM}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <div class="calendar-tg-body" ref={body} role="region" aria-label="Hours" tabindex={0}>
        <div class="calendar-tg-hours">
          <div class="calendar-tg-gutter" aria-hidden="true">
            {HOURS.map((h) =>
              h === 0 ? null : (
                <span key={h} class="calendar-tg-hour" style={{ top: pct(h * 60) }}>
                  {clockOf(h * 60)}
                </span>
              ),
            )}
          </div>
          {columns.map((c) => (
            <div
              key={c.day}
              ref={(el) => {
                if (el === null) cols.current.delete(c.day);
                else cols.current.set(c.day, el);
              }}
              class={`calendar-tg-day${c.day === today ? " is-today" : ""}${c.day === selected ? " is-selected" : ""}`}
              data-day={c.day}
              onPointerDown={(e) => onColumnDown(e, c.day)}
              onClick={() => props.onPick(c.day)}
              onDblClick={(e) => {
                const el = cols.current.get(c.day);
                if (el === undefined) return;
                const box = el.getBoundingClientRect();
                const minute = Math.floor((((e.clientY - box.top) / box.height) * DAY) / 30) * 30;
                props.onAdd(c.day, clockOf(Math.max(0, Math.min(DAY - 30, minute))));
              }}
            >
              {c.day === hourDay ? (
                <span class="calendar-tg-inhours" aria-hidden="true">
                  {/* an hour with a thing on its line is not written: half of it would show */}
                  {HOURS.map((h) =>
                    h === 0 || c.placed.some((p) => p.from - 10 < h * 60 && h * 60 < p.to + 10) ? null : (
                      <span key={h} class="calendar-tg-inhour" style={{ top: pct(h * 60) }}>
                        {clockOf(h * 60)}
                      </span>
                    ),
                  )}
                </span>
              ) : null}
              {c.placed.map((p) => {
                const s = p.segment;
                const moving = drag !== null && drag.kind !== "new" && drag.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    class={`${chipClass(s)} is-timed${p.to - p.from < 45 ? " is-short" : ""}${moving ? " is-moving" : ""}`}
                    data-item={s.item.id}
                    title={s.time ? `${s.time} ${itemTitle(s.item)}` : itemTitle(s.item)}
                    aria-current={s.item.waveId === chosen ? "true" : undefined}
                    style={{
                      top: pct(p.from),
                      height: pct(p.to - p.from),
                      left: `${(p.lane / p.lanes) * 100}%`,
                      width: `${100 - (p.lane / p.lanes) * 100}%`,
                      zIndex: String(p.lane + 1),
                    }}
                    onPointerDown={(e) => onChipDown(e, p)}
                    onDblClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onOpen(s);
                    }}
                  >
                    {s.time ? <span class="calendar-at">{s.time}</span> : null}
                    <span class="calendar-what">{itemTitle(s.item)}</span>
                    {s.more ? null : (
                      <span
                        class="calendar-edge"
                        aria-hidden="true"
                        onPointerDown={(e) => onEdgeDown(e, p)}
                        onClick={(e) => e.stopPropagation()}
                      />
                    )}
                  </button>
                );
              })}
              {drag !== null && drag.day === c.day ? (
                <span
                  class={`calendar-ghost${drag.kind === "new" ? " is-new" : ""}`}
                  style={{ top: pct(drag.from), height: pct(drag.to - drag.from) }}
                  aria-hidden="true"
                >
                  {clockOf(drag.from)} to {clockOf(drag.to === DAY ? 0 : drag.to)}
                </span>
              ) : null}
              {c.day === today ? <span class="calendar-now" style={{ top: pct(nowAt) }} aria-hidden="true" /> : null}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
