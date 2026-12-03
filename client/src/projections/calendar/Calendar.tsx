// The Calendar projection: a day, a week, the week ahead, a month or a
// year of days, each with what is on it. The span and the chosen day are
// the route's path (`#~calendar/week/2026-12-03`); a path with no span
// (`#~calendar`, the switcher's link) shows the span last looked at. A day and a week are days side by side
// with the hours down them (TimeGrid). The chosen day lists its items
// underneath. An item opens beside the calendar, or over it at phone
// width. Ported from planator's Month and TimeGrid.
import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import "./calendar.css";

import type { ProjectionProps } from "../../app/projection";
import { projectionRoute } from "../../app/route";
import { dates, type Item, type ItemPatch } from "../../planner";
import { Icon, ItemRow, PlannerLayout, itemTitle, useClock } from "../../planner/ui";
import {
  type Place,
  type Segment,
  type Span,
  SPANS,
  byDay,
  chosen as chosenIn,
  daysBetween,
  inMonth,
  isSpan,
  moveByDays,
  pathOf,
  placeOf,
  shownDays,
  step,
  titleOf,
} from "./calendarModel";
import { follow } from "./drag";
import { TimeGrid } from "./TimeGrid";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);
const pad = (n: number): string => String(n).padStart(2, "0");
/** Empty places before the first day of a month, so it starts under its weekday. */
const lead = (day: string): number => WEEKDAYS.indexOf(dates.formatDay(day).slice(0, 3));

/** The number of a day, and for a screen reader the whole day and how much is on it. */
function DayNumber({ day, count }: { day: string; count: number }) {
  return (
    <>
      <span aria-hidden="true">{Number(day.slice(8, 10))}</span>
      <span class="visually-hidden">
        {dates.formatDay(day)}
        {count > 0 ? `, ${count} ${count === 1 ? "item" : "items"}` : ""}
      </span>
    </>
  );
}

export function Calendar({ services, route, topBarSlot }: ProjectionProps) {
  const { planner, nav } = services;
  const { store, ui } = planner;
  const { today, clock } = useClock();

  const place = placeOf(route.path, today, ui.calendarSpan.value);
  const { span, day: selected } = place;
  // the span of the route is the one to come back to
  const named = route.path[0];
  useEffect(() => {
    if (isSpan(named)) ui.keepCalendarSpan(named);
  }, [named]);
  const items = store.items.value;
  const ready = store.ready.value;
  const words = ui.query.value;
  const chosen = route.wave?.waveId ?? null;

  const segments = useMemo(() => byDay(items, words), [items, words]);
  const days = shownDays(place);
  const onSelected = segments.get(selected) ?? [];

  const go = (to: Place, wave = route.wave): void => nav.go(projectionRoute(route.place, pathOf(to), wave));
  // a day chosen stays in what is shown where it can; a day of another
  // month shows that month
  const pick = (day: string): void => {
    if (day !== selected) go(chosenIn(place, day));
  };
  const open = (segment: Segment): void => {
    const keep = span === "month" ? inMonth(place, segment.day) : span === "year" || days.includes(segment.day);
    const item = segment.item;
    if (item.waveId === undefined) return;
    if (keep && segment.day !== selected) {
      go(chosenIn(place, segment.day), { waveId: item.waveId, waveletId: null, blipId: null });
    } else {
      planner.openItem(item);
    }
  };
  const add = (day: string, time?: string, duration?: number): void => {
    if (day !== selected) go(chosenIn(place, day));
    void planner.newItem(
      { start: time ? `${day}T${time}` : day, ...(duration !== undefined ? { duration } : {}) },
      "scheduled",
    );
  };
  const change = (item: Item, patch: ItemPatch): void => void store.update(item.id, patch);

  // ---- a thing dragged to another day: month cells, whole days ----

  const [drop, setDrop] = useState<{ id: string; day: string } | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);
  const dragDay = (event: PointerEvent, segment: Segment): void => {
    if (event.button !== 0) return;
    event.stopPropagation();
    stopDrag.current?.();
    let target: string | null = null;
    stopDrag.current = follow(event, {
      move: (e) => {
        const cell = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>(".calendar [data-day]");
        target = cell?.dataset.day ?? null;
        setDrop(target === null ? null : { id: segment.item.id, day: target });
      },
      end: () => {
        setDrop(null);
        if (target === null) return;
        const patch = moveByDays(segment.item, daysBetween(segment.day, target));
        if (patch !== null) change(segment.item, patch);
      },
      cancel: () => setDrop(null),
    });
  };

  // ---- the top bar: before, today, after, and how much to show ----

  const spanName = span === "ahead" ? "seven days" : SPANS.find((s) => s.span === span)!.name.toLowerCase();
  const bar = (
    <div class="calendar-bar">
      <button
        type="button"
        class="calendar-bar-btn"
        data-action="before"
        aria-label={`Previous ${spanName}`}
        title={`Previous ${spanName}`}
        onClick={() => go(step(place, -1))}
      >
        <Icon name="left" />
      </button>
      <button type="button" class="calendar-bar-btn calendar-bar-today" data-action="today" onClick={() => go({ span, day: today })}>
        Today
      </button>
      <button
        type="button"
        class="calendar-bar-btn"
        data-action="after"
        aria-label={`Next ${spanName}`}
        title={`Next ${spanName}`}
        onClick={() => go(step(place, 1))}
      >
        <Icon name="right" />
      </button>
      <div class="calendar-spans" role="group" aria-label="How much to show">
        {SPANS.map((s) => (
          <button
            key={s.span}
            type="button"
            class={`calendar-span${s.span === span ? " is-on" : ""}`}
            data-span={s.span}
            aria-pressed={s.span === span}
            onClick={() => go({ span: s.span, day: selected })}
          >
            {s.name}
          </button>
        ))}
      </div>
      <label class="calendar-span-pick">
        <span class="visually-hidden">How much to show</span>
        <select
          class="calendar-span-select"
          value={span}
          onChange={(event) => go({ span: event.currentTarget.value as Span, day: selected })}
        >
          {SPANS.map((s) => (
            <option key={s.span} value={s.span}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );

  // ---- a month ----

  const chip = (s: Segment) => (
    <button
      key={s.item.id}
      type="button"
      class={`calendar-chip${s.item.waveId === chosen ? " is-open" : ""}${s.first ? "" : " is-cont"}${s.more ? " is-more" : ""}${drop?.id === s.item.id ? " is-moving" : ""}`}
      data-item={s.item.id}
      title={itemTitle(s.item)}
      aria-current={s.item.waveId === chosen ? "true" : undefined}
      onPointerDown={(e) => dragDay(e, s)}
      onDblClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        open(s);
      }}
    >
      {s.item.todo ? <Icon name="todo" /> : null}
      {s.time ? <span class="calendar-at">{s.time}</span> : null}
      <span class="calendar-what">{itemTitle(s.item)}</span>
    </button>
  );

  const cell = (day: string) => {
    const list = segments.get(day) ?? [];
    const other = !inMonth(place, day);
    return (
      <div
        key={day}
        class={`calendar-cell${other ? " is-other" : ""}${day === today ? " is-today" : ""}${day === selected ? " is-selected" : ""}${drop?.day === day ? " is-drop" : ""}`}
        data-day={day}
        onClick={() => pick(day)}
        onDblClick={() => add(day)}
      >
        <button
          type="button"
          class="calendar-n"
          aria-pressed={day === selected}
          aria-current={day === today ? "date" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            pick(day);
          }}
        >
          <DayNumber day={day} count={list.length} />
        </button>
        {list.slice(0, 5).map(chip)}
        {list.length > 3 ? <span class="calendar-more calendar-more-3">+{list.length - 3} more</span> : null}
        {list.length > 5 ? <span class="calendar-more calendar-more-5">+{list.length - 5} more</span> : null}
        {list.length > 0 ? <span class="calendar-dot" aria-hidden="true" /> : null}
      </div>
    );
  };

  const month = (
    <div class="calendar-month">
      {WEEKDAYS.map((name) => (
        <div key={name} class="calendar-wd" aria-hidden="true">
          {name}
        </div>
      ))}
      {days.map(cell)}
    </div>
  );

  // ---- a year: twelve small months, a day with something on it stands out ----

  const year = Number(selected.slice(0, 4));
  const yearView = (
    <div class="calendar-year">
      {MONTHS.map((m) => {
        const first = `${year}-${pad(m)}-01`;
        return (
          <div key={m} class="calendar-mini">
            <button type="button" class="calendar-mini-name" onClick={() => go({ span: "month", day: first })}>
              {dates.MONTH_NAMES[m - 1]}
            </button>
            <div class="calendar-mini-days">
              {WEEKDAYS.map((w) => (
                <span key={w} class="calendar-mini-wd" aria-hidden="true">
                  {w[0]}
                </span>
              ))}
              {Array.from({ length: lead(first) }, (_, i) => (
                <span key={`lead${i}`} />
              ))}
              {dates.monthDays(year, m).map((day) => {
                const count = segments.get(day)?.length ?? 0;
                return (
                  <button
                    key={day}
                    type="button"
                    class={`calendar-mini-day${count > 0 ? " is-has" : ""}${day === today ? " is-today" : ""}${day === selected ? " is-selected" : ""}`}
                    data-day={day}
                    aria-pressed={day === selected}
                    aria-current={day === today ? "date" : undefined}
                    onClick={() => pick(day)}
                    onDblClick={() => add(day)}
                  >
                    <DayNumber day={day} count={count} />
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );

  // the items of the chosen day, each once
  const chosenItems = onSelected.map((s) => s.item);

  return (
    <PlannerLayout
      services={services}
      route={route}
      label="Calendar"
      shape="wide"
      empty="Pick an item in a day, or double-click a day to add one."
    >
      {topBarSlot !== null ? createPortal(bar, topBarSlot) : null}
      <div class={`pl-view-inner calendar is-${span}`} data-span={span}>
        <h2 class="calendar-title">{titleOf(place)}</h2>
        {!ready ? (
          <p class="pl-hint" role="status">
            {store.status.value.error !== null ? "The items could not be read. Trying again..." : "Opening..."}
          </p>
        ) : null}

        {span === "month" ? month : null}
        {span === "year" ? yearView : null}
        {span === "day" || span === "week" || span === "ahead" ? (
          <TimeGrid
            days={days}
            segments={segments}
            today={today}
            clock={clock}
            selected={selected}
            chosen={chosen}
            dropDay={drop?.day ?? null}
            onPick={pick}
            onOpen={open}
            onAdd={add}
            onChange={change}
            onDragDay={dragDay}
          />
        ) : null}

        <section class="calendar-list" aria-labelledby="calendar-list-head">
          <div class="calendar-list-bar">
            <h3 id="calendar-list-head">{dates.formatDay(selected)}</h3>
            <button type="button" class="calendar-list-add" data-action="add-on-day" onClick={() => add(selected)}>
              <Icon name="plus" /> Add on this day
            </button>
          </div>
          {chosenItems.map((item) => (
            <ItemRow key={item.id} item={item} chosen={item.waveId === chosen} onOpen={planner.openItem} />
          ))}
          {chosenItems.length === 0 ? <p class="pl-hint calendar-none">Nothing on this day.</p> : null}
        </section>
      </div>
    </PlannerLayout>
  );
}
