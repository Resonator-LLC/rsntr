// The Agenda projection: what is coming, in three sections that fold.
// Upcoming Events is a line through the days, today on top; Todos is what
// is to be done; Unread Waves is the inbox's unread. The item or wave that
// is opened shows beside the list, or over it at phone width. Ported from
// planator's Agenda.
import { type ComponentChildren, Fragment } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import "./agenda.css";

import type { ProjectionProps } from "../../app/projection";
import { dates, type Item } from "../../planner";
import { Icon, ItemMarks, PlannerLayout, away, firstLine, itemDetails, itemTitle, itemWhen, useClock } from "../../planner/ui";
import { PlusIcon, SearchIcon } from "../../shared/icons";
import { formatPastDate } from "../../shared/search/dates";
import { applyInbox, sharedEnsembleStore, shownKinds } from "../../shared/search/ensembles";
import { OpenWaveDigests } from "../../shared/search/liveDigest";
import { SearchStore } from "../../shared/search/searchStore";
import { type Day, type Entry, agendaDays, agendaTodos, nextToday, todaySummary } from "./agendaModel";

function Section({
  name,
  title,
  count,
  folded,
  onFold,
  children,
}: {
  name: string;
  title: string;
  count: number;
  folded: boolean;
  onFold: (folded: boolean) => void;
  children: ComponentChildren;
}) {
  return (
    <section class="agenda-section" data-section={name}>
      <h2 class="agenda-section-head">
        <button
          type="button"
          class="agenda-fold"
          aria-expanded={!folded}
          aria-controls={`agenda-${name}`}
          onClick={() => onFold(!folded)}
        >
          <Icon name={folded ? "right" : "down"} />
          <span class="agenda-section-title">{title}</span>
          <span class="agenda-count">{count}</span>
        </button>
      </h2>
      <div class="agenda-section-body" id={`agenda-${name}`} hidden={folded}>
        {folded ? null : children}
      </div>
    </section>
  );
}

function DayHead({
  day,
  title,
  sub,
  children,
}: {
  day: string;
  title: string;
  sub: string;
  children?: ComponentChildren;
}) {
  return (
    <header class="agenda-dayhead">
      <span class="agenda-badge">
        <span class="agenda-badge-wd">{dates.formatDay(day).slice(0, 3)}</span>
        <span class="agenda-badge-num">{Number(day.slice(8, 10))}</span>
      </span>
      <span class="agenda-names">
        <h3>{title}</h3>
        <span class="agenda-away">{sub}</span>
      </span>
      {children}
    </header>
  );
}

export function Agenda({ services, route, topBarSlot }: ProjectionProps) {
  const { planner, client, nav, changes } = services;
  const { store, ui } = planner;
  const { today, clock } = useClock();
  const [showEarlier, setShowEarlier] = useState(false);

  const items = store.items.value;
  const ready = store.ready.value;
  const words = ui.query.value;
  const chosen = route.wave?.waveId ?? null;

  const days = useMemo(() => agendaDays(items, words), [items, words]);
  const todos = useMemo(() => agendaTodos(items, words), [items, words]);
  const earlier = days.filter((d) => d.day < today);
  const coming = days.filter((d) => d.day > today);
  const todays = days.find((d) => d.day === today)?.entries ?? [];
  const next = nextToday(todays, clock);
  // "now" stands before the first timed thing still to come
  const nowBefore = next?.item.id ?? null;
  const upcoming = todays.length + coming.reduce((n, d) => n + d.entries.length, 0);

  // ---- unread waves: the inbox's search, kept fresh by the changes feed ----

  const live = useMemo(() => new OpenWaveDigests(client), [client]);
  // The inbox as Conversations lists it: without the planner's items,
  // except the kinds the user lists there (see `ensembles.ts`).
  const ensembles = useMemo(() => sharedEnsembleStore(client), [client]);
  useEffect(() => {
    ensembles.start().catch((error: unknown) => console.error("agenda: cannot load the ensembles", error));
    return () => ensembles.dispose();
  }, [ensembles]);
  const inbox = useMemo(
    () =>
      new SearchStore({
        search: (q, i, n) => client.search(applyInbox(q, shownKinds(ensembles.builtins.peek())), i, n),
        live,
      }),
    [client, live, ensembles],
  );
  const shown = shownKinds(ensembles.builtins.value).join(" ");
  const firstShown = useRef(shown);
  useEffect(() => {
    if (shown !== firstShown.current) {
      firstShown.current = shown;
      inbox.refresh();
    }
  }, [shown, inbox]);
  useEffect(() => {
    inbox.start();
    const onVisibility = (): void => inbox.setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", onVisibility);
    const offChanges = changes.onChange(() => inbox.refreshSoon());
    return () => {
      offChanges();
      document.removeEventListener("visibilitychange", onVisibility);
      inbox.stop();
      live.dispose();
    };
  }, [inbox, live, changes]);
  const unread = inbox.digests.value.filter((digest) => digest.unreadCount > 0);

  const folded = ui.folded.value;
  const section = (name: string) => ({
    name,
    folded: folded.has(`agenda.${name}`),
    onFold: (on: boolean) => ui.foldSection(`agenda.${name}`, on),
  });

  const addToday = (): void => void planner.newItem({ start: today }, "scheduled");

  const entry = (e: Entry, past: boolean) => (
    <Fragment key={e.item.id}>
      {e.item.id === nowBefore ? (
        <div class="agenda-now" aria-label="Now">
          <span>{clock}</span>
        </div>
      ) : null}
      <button
        type="button"
        class={`agenda-row${chosen === e.item.waveId ? " is-chosen" : ""}${past ? " is-past" : ""}`}
        data-item={e.item.id}
        aria-current={chosen === e.item.waveId ? "true" : undefined}
        onClick={() => planner.openItem(e.item)}
      >
        <span class="agenda-when">{e.time || "all day"}</span>
        <span class="agenda-knot" />
        <span class="agenda-what">
          <span class="agenda-title">
            {e.item.todo ? (
              <span class="agenda-todo" title="To do">
                <Icon name="todo" />
              </span>
            ) : null}
            {itemTitle(e.item)}
          </span>
          {itemDetails(e.item) ? <span class="agenda-details">{itemDetails(e.item)}</span> : null}
          {e.item.title && firstLine(e.item) ? (
            <span class="agenda-details agenda-note">{firstLine(e.item)}</span>
          ) : null}
        </span>
        <ItemMarks item={e.item} />
      </button>
    </Fragment>
  );

  const dayBlock = (d: Day, past: boolean) => (
    <div key={d.day} class={`agenda-day${past ? " is-past" : ""}`} data-day={d.day}>
      <DayHead
        day={d.day}
        title={dates.formatDay(d.day)}
        sub={[dates.MONTH_NAMES[Number(d.day.slice(5, 7)) - 1], away(d.day, today)].filter(Boolean).join(", ")}
      />
      <div class="agenda-line">{d.entries.map((e) => entry(e, past))}</div>
    </div>
  );

  const todoRow = (item: Item) => (
    <div
      key={item.id}
      class={`agenda-card${chosen === item.waveId ? " is-chosen" : ""}`}
      data-item={item.id}
    >
      <button
        type="button"
        class="agenda-check"
        aria-label={`Done: ${itemTitle(item)}`}
        title="Done"
        onClick={() => void store.update(item.id, { todo: undefined })}
      >
        <Icon name="todo" size={1.1} />
      </button>
      <button
        type="button"
        class="agenda-card-open"
        aria-current={chosen === item.waveId ? "true" : undefined}
        onClick={() => planner.openItem(item)}
      >
        <span class="agenda-title">{itemTitle(item)}</span>
        {item.start ? <span class="agenda-details agenda-card-when">{itemWhen(item, true)}</span> : null}
        {item.title && firstLine(item) ? <span class="agenda-details agenda-note">{firstLine(item)}</span> : null}
      </button>
    </div>
  );

  const head = (
    <div class="search-head agenda-head">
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
      <button type="button" class="btn btn-primary search-new" data-action="new-item" onClick={() => void planner.newItem()}>
        <PlusIcon />
        <span class="search-new-text">New item</span>
      </button>
    </div>
  );

  return (
    <PlannerLayout
      services={services}
      route={route}
      label="Agenda"
      empty="Pick something on the left, or add to today with its +."
      onWaveChanged={() => inbox.refreshSoon()}
    >
      {topBarSlot !== null ? createPortal(head, topBarSlot) : null}
      <div class="pl-view-inner agenda">
        {!ready ? (
          <p class="pl-hint" role="status">
            {store.status.value.error !== null ? "The items could not be read. Trying again..." : "Opening..."}
          </p>
        ) : null}

        <Section title="Upcoming Events" count={upcoming} {...section("events")}>
          {earlier.length > 0 ? (
            <button type="button" class="pl-link agenda-earlier" onClick={() => setShowEarlier(!showEarlier)}>
              {showEarlier ? "Hide" : "Show"} earlier ({earlier.reduce((n, d) => n + d.entries.length, 0)})
            </button>
          ) : null}
          {showEarlier ? earlier.map((d) => dayBlock(d, true)) : null}

          <div class="agenda-day agenda-hero" data-day={today}>
            <DayHead day={today} title={`Today, ${dates.formatDay(today)}`} sub={todaySummary(todays, next)}>
              <button
                type="button"
                class="pl-add agenda-add"
                data-action="add-today"
                onClick={addToday}
                aria-label="Add something today"
                title="Add something today"
              >
                <Icon name="plus" />
              </button>
            </DayHead>
            <div class="agenda-line">
              {todays.map((e) => entry(e, !!e.time && e.time < clock))}
              {todays.length > 0 && nowBefore === null && todays.some((e) => e.time) ? (
                <div class="agenda-now" aria-label="Now">
                  <span>{clock}</span>
                </div>
              ) : null}
              {todays.length === 0 ? (
                <button type="button" class="agenda-empty" onClick={addToday}>
                  Nothing today. Add something
                </button>
              ) : null}
            </div>
          </div>

          {coming.map((d) => dayBlock(d, false))}
        </Section>

        <Section title="Todos" count={todos.length} {...section("todos")}>
          {todos.length === 0 ? (
            <p class="pl-hint agenda-none">Nothing to do. Mark an item "To do" and it stays here until it is done.</p>
          ) : (
            <div class="agenda-cards">{todos.map(todoRow)}</div>
          )}
        </Section>

        <Section title="Unread Waves" count={unread.length} {...section("unread")}>
          {unread.length === 0 ? (
            <p class="pl-hint agenda-none">
              {inbox.failed.value ? "The inbox could not be read." : "Nothing unread in the inbox."}
            </p>
          ) : (
            <div class="agenda-cards">
              {unread.map((digest) => (
                <button
                  key={digest.waveId}
                  type="button"
                  class={`agenda-wave${chosen === digest.waveId ? " is-chosen" : ""}`}
                  data-wave={digest.waveId}
                  aria-current={chosen === digest.waveId ? "true" : undefined}
                  onClick={() => nav.showWave({ waveId: digest.waveId, waveletId: null, blipId: null })}
                >
                  <span class="agenda-wave-count" aria-label={`${digest.unreadCount} unread`}>
                    {digest.unreadCount}
                  </span>
                  <span class="agenda-what">
                    <span class="agenda-title">{digest.title.trim() || "Untitled wave"}</span>
                    {digest.snippet.trim() ? (
                      <span class="agenda-details agenda-note">{digest.snippet.trim()}</span>
                    ) : null}
                  </span>
                  <time class="agenda-details agenda-wave-time">
                    {formatPastDate(Number(digest.lastModified), Date.now())}
                  </time>
                </button>
              ))}
            </div>
          )}
        </Section>
      </div>
    </PlannerLayout>
  );
}
