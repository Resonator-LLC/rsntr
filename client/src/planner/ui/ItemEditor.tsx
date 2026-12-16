// The item editor: the text, and beside or under it what makes a note an
// event or a reminder: to do, when, how long, remind, where, who, and its
// place among the notes. Every planner projection shows items with it
// (through `ItemPane`). Ported from planator's Editor.
import { useEffect, useRef, useState } from "preact/hooks";

import type { AppServices } from "../../app/services";
import { BackIcon } from "../../shared/wave/icons";
import {
  dayOf,
  deviceZone,
  formatDuration,
  formatStamp,
  formatWhen,
  isAllDay,
  quickDate,
  shownStart,
  storedWall,
  timeOf,
  validWall,
  type Quick,
} from "../model/dates";
import { person, type Item, type Reminder } from "../model/item";
import { findPlace } from "../model/place";
import { canMove, flatten, siblings } from "../model/tree";
import type { ItemPatch } from "../sync/fields";
import type { OpenItem } from "../sync/planner";
import { DateField } from "./DateField";
import { Icon } from "./icons";
import { ItemText } from "./ItemText";

export interface ItemEditorProps {
  readonly services: AppServices;
  /** The item shown, as the store has it now. */
  readonly item: Item;
  /** The user is done with the item: close it. */
  readonly onClose: () => void;
}

/** The words of a reminder: "10 min before", "On the day at 09:00", or a date and time. */
export function reminderLabel(reminder: Reminder, allDay: boolean): string {
  if (typeof reminder === "string") return formatWhen(reminder);
  if (allDay) {
    const days = Math.ceil(reminder / 1440);
    const at = ((-reminder % 1440) + 1440) % 1440;
    const clock = `${String(Math.floor(at / 60)).padStart(2, "0")}:${String(at % 60).padStart(2, "0")}`;
    return days <= 0
      ? `On the day at ${clock}`
      : days === 1
        ? `The day before at ${clock}`
        : `${days} days before at ${clock}`;
  }
  if (reminder === 0) return "At the start";
  return reminder > 0 ? `${formatDuration(reminder)} before` : `${formatDuration(-reminder)} after the start`;
}

// The editor shows all of an item's wave, so what is in it is read
// (`store.read(id, true)`): when it opens, once typing rests, when it goes.
const READ_AFTER_MS = 1500;

export function ItemEditor({ services, item, onClose }: ItemEditorProps) {
  const { planner, shell, client } = services;
  const { store } = planner;
  const id = item.id;
  const update = (patch: ItemPatch): void => void store.update(id, patch);

  // ---- the wave, held open while the editor shows ----

  // what a field holds that was typed and not yet left: kept before the editor goes
  const beforeLeave = useRef<() => void>(() => {});
  const [open, setOpen] = useState<OpenItem | null>(null);
  const [failed, setFailed] = useState(false);
  const [, redraw] = useState(0);
  useEffect(() => {
    let gone = false;
    let held: OpenItem | null = null;
    let off: (() => void) | null = null;
    let reading: ReturnType<typeof setTimeout> | null = null;
    const read = (): void => {
      if (document.visibilityState === "visible") store.read(id, true);
    };
    setOpen(null);
    setFailed(false);
    store.open(id).then(
      (made) => {
        if (gone) {
          made.close();
          return;
        }
        held = made;
        // comments and people follow the wave
        off = made.subscribe(() => {
          // not on every key: once typing rests, and when the editor goes
          if (reading === null) {
            reading = setTimeout(() => {
              reading = null;
              read();
            }, READ_AFTER_MS);
          }
          redraw((n) => n + 1);
        });
        read();
        setOpen(made);
      },
      () => {
        if (!gone) setFailed(true);
      },
    );
    return () => {
      gone = true;
      off?.();
      beforeLeave.current();
      if (reading !== null) clearTimeout(reading);
      // an item nobody wrote anything into is not kept
      if (held !== null && !store.drafts.peek().has(id)) read();
      store.leave(id);
      held?.close();
    };
  }, [store, id]);

  // ---- when ----

  const zone = deviceZone();
  const localStart = item.start ? shownStart(item.start, item.tz, zone) : "";
  const date = dayOf(localStart);
  const time = timeOf(localStart);
  const allDay = !!localStart && isAllDay(localStart);

  const setStart = (d: string, t: string): void => {
    if (!d) {
      // minutes before a start mean nothing without one
      update({
        start: undefined,
        duration: undefined,
        reminders: item.reminders.filter((r) => typeof r === "string"),
      });
      return;
    }
    const start = t ? `${d}T${t}` : d;
    if (!validWall(start)) return;
    const patch: ItemPatch = { start: storedWall(start, item.tz, zone) };
    if (!item.tz) patch.tz = zone;
    if (!t && item.duration !== undefined) patch.duration = undefined;
    update(patch);
  };

  const quick = (kind: Quick): void => {
    const start = quickDate(kind, new Date(), time);
    setStart(dayOf(start), timeOf(start));
  };

  const hours = item.duration ? Math.floor(item.duration / 60) : 0;
  const minutes = item.duration ? item.duration % 60 : 0;
  const setDuration = (h: number, m: number): void => {
    const total = Math.max(0, Math.round(h || 0)) * 60 + Math.max(0, Math.round(m || 0));
    update({ duration: total > 0 ? total : undefined });
  };

  // ---- reminders ----

  const presets: number[] = !item.start ? [] : allDay ? [-540, 900] : [0, 10, 30, 60, 1440];
  const [remindDate, setRemindDate] = useState("");
  const [remindTime, setRemindTime] = useState("");
  const remindAt = remindDate && remindTime ? `${remindDate}T${remindTime}` : "";

  const addReminder = (local: Reminder): void => {
    const reminder = typeof local === "string" ? storedWall(local, item.tz, zone) : local;
    if (item.reminders.some((r) => r === reminder)) return;
    const patch: ItemPatch = { reminders: [...item.reminders, reminder] };
    if (typeof reminder === "string" && !item.tz) patch.tz = zone;
    update(patch);
    // a reminder also rings outside the page where the browser lets it
    const api = services.notifications;
    if (api !== null && api.permission === "default") {
      void api.requestPermission().catch(() => undefined);
    }
  };

  // ---- place ----

  const [placeText, setPlaceText] = useState(item.location?.text ?? "");
  const shownPlace = item.location?.text ?? "";
  useEffect(() => setPlaceText(shownPlace), [shownPlace]);
  const placeRef = useRef({ text: placeText, item });
  placeRef.current = { text: placeText, item };
  // the name of the place. where it is on the map stays as it was pinned or
  // found; "Find" looks the new name up, the x by the coordinates takes it off
  const commitPlace = (): void => {
    const { text, item: now } = placeRef.current;
    if (text.trim() === (now.location?.text ?? "").trim()) return;
    const at = now.location?.lat !== undefined ? { lat: now.location.lat, lon: now.location.lon } : {};
    void store.update(id, { location: text.trim() ? { text: text.trim(), ...at } : undefined });
  };
  beforeLeave.current = commitPlace;

  const hasMap = services.projections.has("map");
  // the place search the server allows; none: no "Find"
  const searchHost = services.session.info.value?.placeSearchHosts?.[0] ?? null;
  const [finding, setFinding] = useState(false);
  // looks the name up on OpenStreetMap, on the user's word
  const findOnMap = async (): Promise<void> => {
    const text = placeText.trim();
    if (!text || searchHost === null) return;
    setFinding(true);
    try {
      const found = await findPlace(text, fetch, searchHost);
      if (!found) {
        shell.say(`The map knows no place called "${text}"`);
        return;
      }
      update({ location: { text, lat: found.lat, lon: found.lon } });
    } catch {
      shell.say("The map search could not be reached");
    } finally {
      setFinding(false);
    }
  };

  const usePosition = (): void => {
    if (!navigator.geolocation) {
      shell.say("This browser does not give a position");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(5));
        const lon = Number(pos.coords.longitude.toFixed(5));
        update({ location: { text: placeRef.current.text.trim() || `${lat}, ${lon}`, lat, lon } });
      },
      () => shell.say("Could not get the position"),
      { timeout: 10000 },
    );
  };

  // ---- people ----

  const [who, setWho] = useState("");
  const addPeople = (): void => {
    const names = who
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    setWho("");
    const have = new Set(item.participants.map((p) => p.text));
    const add = names.map(person).filter((p) => !have.has(p.text));
    if (add.length > 0) update({ participants: [...item.participants, ...add] });
  };

  // ---- where it sits among the notes ----

  const items = [...store.items.value];
  // every note this one may go under: not itself, not what sits under it
  const places = flatten(store.tree.value, () => true)
    .filter((row) => canMove(items, id, row.node.item.id))
    .map((row) => ({
      id: row.node.item.id,
      label: `${"  ".repeat(row.depth)}${row.node.item.title || "Untitled"}`,
    }));
  const around = siblings(items, item.parent);
  const index = around.findIndex((i) => i.id === id);

  const remove = (): void => {
    void store.remove(id);
    onClose();
  };

  // ---- what the item has from being a wave ----

  const viewer = services.session.address;
  const people = open?.people() ?? [];
  const comments = open?.comments() ?? [];
  const [said, setSaid] = useState("");
  const say = (): void => {
    if (!said.trim()) return;
    open?.comment(said);
    setSaid("");
  };

  const blank = !item.title && !item.note && item.assets.length === 0;

  return (
    <section class="pl pl-editor" aria-label="Item" data-item={id}>
      <header class="pl-editor-head">
        <button type="button" class="icon-btn pl-editor-back" aria-label="Back to the list" onClick={onClose}>
          <BackIcon />
        </button>
        <span class="pl-grow" />
        <button
          type="button"
          class="pl-small"
          data-action="open-as-conversation"
          title="Show this item's wave in Conversations"
          onClick={() => planner.openAsConversation(item)}
        >
          <Icon name="wave" /> Open as conversation
        </button>
      </header>
      <div class="pl-editor-scroll">
        <div class="pl-editor-cols">
          <div class="pl-editor-main">
            {open !== null ? (
              <ItemText key={id} open={open} client={client} blank={blank} onProblem={(text) => shell.say(text)} />
            ) : (
              <div class="pl-text">
                <div class="pl-text-page">
                  <p class="pl-text-wait" role="status">
                    {failed ? "The item could not be opened. Close it and try again." : "Opening..."}
                  </p>
                </div>
              </div>
            )}
            {open !== null ? (
              <div class="pl-shared">
                <span class="pl-label">
                  <Icon name="wave" /> On the wave
                </span>
                <p>
                  {people.filter((p) => p !== viewer).length > 0
                    ? `On the wave: ${people.join(", ")}.`
                    : "Only you are on this wave."}
                </p>
                {comments.map((c) => (
                  <div key={c.id} class="pl-comment">
                    <strong>{c.author.split("@")[0]}</strong> <span class="pl-comment-when">{formatStamp(c.time)}</span>
                    <br />
                    {c.text}
                  </div>
                ))}
                <div class="pl-say">
                  <input
                    class="pl-input pl-grow"
                    placeholder="Reply"
                    aria-label="Reply"
                    value={said}
                    onInput={(event) => setSaid(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") say();
                    }}
                  />
                  <button type="button" class="pl-small" disabled={!said.trim()} onClick={say}>
                    Send
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div class="pl-editor-side">
            <button
              type="button"
              class={`pl-todo${item.todo ? " is-on" : ""}`}
              role="switch"
              aria-checked={!!item.todo}
              onClick={() => update({ todo: item.todo ? undefined : true })}
            >
              <Icon name={item.todo ? "todoOn" : "todo"} size={1.15} />
              <span>To do</span>
              <span class="pl-hint">
                {item.todo ? "in the agenda until it is done" : "something to be done, some time"}
              </span>
            </button>

            <div class="pl-field">
              <span class="pl-label">
                <Icon name="clock" /> When
              </span>
              <div class="pl-line">
                <DateField date={date} time={time} onChange={setStart} />
                {date ? (
                  <button type="button" class="pl-small" onClick={() => setStart("", "")}>
                    No date
                  </button>
                ) : null}
              </div>
              <div class="pl-line">
                <button type="button" class="pl-small" onClick={() => quick("later")}>
                  Today, later
                </button>
                <button type="button" class="pl-small" onClick={() => quick("tomorrow")}>
                  Tomorrow
                </button>
                <button type="button" class="pl-small" onClick={() => quick("week")}>
                  In a week
                </button>
              </div>
              {item.tz && item.tz !== zone && !allDay ? <span class="pl-hint">Time in {zone}</span> : null}
            </div>

            {date && time ? (
              <div class="pl-field">
                <span class="pl-label">
                  <Icon name="hourglass" /> How long
                </span>
                <div class="pl-line">
                  <input
                    class="pl-input pl-num"
                    type="number"
                    min="0"
                    aria-label="Hours"
                    value={hours || ""}
                    onChange={(event) => setDuration(Number(event.currentTarget.value), minutes)}
                  />{" "}
                  h
                  <input
                    class="pl-input pl-num"
                    type="number"
                    min="0"
                    max="59"
                    step="5"
                    aria-label="Minutes"
                    value={minutes || ""}
                    onChange={(event) => setDuration(hours, Number(event.currentTarget.value))}
                  />{" "}
                  min
                </div>
              </div>
            ) : null}

            <div class="pl-field">
              <span class="pl-label">
                <Icon name="bell" /> Remind
              </span>
              <div class="pl-chips">
                {item.reminders.map((r) => {
                  const local = typeof r === "string" ? shownStart(r, item.tz, zone) : r;
                  const label = reminderLabel(local, allDay);
                  return (
                    <span key={String(r)} class="pl-chip">
                      {label}
                      <button
                        type="button"
                        aria-label={`Remove reminder: ${label}`}
                        onClick={() => update({ reminders: item.reminders.filter((x) => x !== r) })}
                      >
                        &times;
                      </button>
                    </span>
                  );
                })}
              </div>
              <div class="pl-line">
                {presets
                  .filter((p) => !item.reminders.includes(p))
                  .map((p) => (
                    <button key={p} type="button" class="pl-small" onClick={() => addReminder(p)}>
                      {reminderLabel(p, allDay)}
                    </button>
                  ))}
              </div>
              <div class="pl-line">
                <DateField
                  label="Remind at"
                  date={remindDate}
                  time={remindTime}
                  onChange={(d, t) => {
                    setRemindDate(d);
                    setRemindTime(t);
                  }}
                />
                <button
                  type="button"
                  class="pl-small"
                  disabled={!validWall(remindAt)}
                  onClick={() => {
                    addReminder(remindAt);
                    setRemindDate("");
                    setRemindTime("");
                  }}
                >
                  Remind then
                </button>
              </div>
            </div>

            <div class="pl-field">
              <span class="pl-label">
                <Icon name="pin" /> Where
              </span>
              <div class="pl-line">
                <input
                  class="pl-input pl-grow"
                  placeholder="Place"
                  aria-label="Place"
                  value={placeText}
                  onInput={(event) => setPlaceText(event.currentTarget.value)}
                  onBlur={commitPlace}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") commitPlace();
                  }}
                />
                {hasMap && searchHost !== null ? (
                  <button
                    type="button"
                    class="pl-small"
                    disabled={!placeText.trim() || finding}
                    title="Look this place up on OpenStreetMap"
                    onClick={() => void findOnMap()}
                  >
                    {finding ? "Looking..." : "Find"}
                  </button>
                ) : null}
                <button type="button" class="pl-small" title="Where this device is now" onClick={usePosition}>
                  Here
                </button>
              </div>
              {item.location?.lat !== undefined ? (
                <span class="pl-line">
                  {hasMap ? (
                    <button
                      type="button"
                      class="pl-link"
                      onClick={() => {
                        const route = planner.routeOf(item, "map");
                        if (route !== null) services.nav.go(route);
                      }}
                    >
                      On the map at {item.location.lat}, {item.location.lon}
                    </button>
                  ) : (
                    <span class="pl-hint">
                      At {item.location.lat}, {item.location.lon}
                    </span>
                  )}
                  <button
                    type="button"
                    class="pl-small"
                    aria-label="Take it off the map"
                    title="Take it off the map"
                    onClick={() => update({ location: { text: item.location?.text ?? "" } })}
                  >
                    &times;
                  </button>
                </span>
              ) : null}
            </div>

            <div class="pl-field">
              <span class="pl-label">
                <Icon name="people" /> Who
              </span>
              <div class="pl-chips">
                {item.participants.map((p) => (
                  <span key={p.text} class={`pl-chip${p.address ? " is-address" : ""}`}>
                    {p.text}
                    <button
                      type="button"
                      aria-label={`Remove ${p.text}`}
                      onClick={() => update({ participants: item.participants.filter((x) => x.text !== p.text) })}
                    >
                      &times;
                    </button>
                  </span>
                ))}
              </div>
              <div class="pl-line">
                <input
                  class="pl-input pl-grow"
                  placeholder="A name, or an address like anna@example.com"
                  aria-label="Who"
                  autoComplete="off"
                  autoCapitalize="off"
                  value={who}
                  onInput={(event) => setWho(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === ",") {
                      event.preventDefault();
                      addPeople();
                    }
                  }}
                  onBlur={addPeople}
                />
              </div>
            </div>

            <div class="pl-field">
              <span class="pl-label">
                <Icon name="tree" /> Under
              </span>
              <div class="pl-line">
                <select
                  class="pl-select pl-grow"
                  aria-label="Under which note"
                  value={item.parent ?? ""}
                  onChange={(event) => void store.moveTo(id, event.currentTarget.value || undefined, 0)}
                >
                  <option value="">Top level</option>
                  {places.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  class="pl-small"
                  aria-label="Move up"
                  disabled={index <= 0}
                  onClick={() => void store.moveTo(id, item.parent, index - 1)}
                >
                  <Icon name="up" />
                </button>
                <button
                  type="button"
                  class="pl-small"
                  aria-label="Move down"
                  disabled={index < 0 || index >= around.length - 1}
                  onClick={() => void store.moveTo(id, item.parent, index + 1)}
                >
                  <Icon name="down" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="pl-editor-bottom">
          <button type="button" class="pl-danger" data-action="delete-item" onClick={remove}>
            Delete
          </button>
          <button type="button" class="pl-done" data-action="done" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </section>
  );
}
