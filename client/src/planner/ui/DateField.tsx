// A date and a time written the one way: 2026-11-27 and 18:00. The
// browser's own date and time fields follow the system's locale, month
// first and AM/PM on many machines, so the planner has its own.
import { useEffect, useState } from "preact/hooks";

import { MONTH_NAMES, monthGrid, parseTime, today, validWall } from "../model/dates";
import { Icon } from "./icons";

export interface DateFieldProps {
  /** `YYYY-MM-DD`, or "" for none. */
  readonly date: string;
  /** `HH:mm`, or "" for a whole day. */
  readonly time: string;
  /** The accessible name of the date; the time is "<label>, time". */
  readonly label?: string;
  /** Both as they are now; ("", "") takes the date away. */
  readonly onChange: (date: string, time: string) => void;
}

const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

export function DateField({ date, time, label = "Date", onChange }: DateFieldProps) {
  // what is typed stays until it is a date; a change from outside replaces it
  const [dateText, setDateText] = useState(date);
  const [timeText, setTimeText] = useState(time);
  useEffect(() => setDateText(date), [date]);
  useEffect(() => setTimeText(time), [time]);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState({ year: 0, month: 0 });

  const badDate = dateText.trim() !== "" && !validWall(dateText.trim());
  const badTime = timeText.trim() !== "" && parseTime(timeText) === null;

  const commitDate = (): void => {
    const d = dateText.trim();
    if (d === date) return;
    if (d === "") onChange("", "");
    else if (validWall(d)) onChange(d, time);
  };

  const commitTime = (): void => {
    const t = timeText.trim();
    if (t === "") {
      if (time) onChange(date, "");
      return;
    }
    const parsed = parseTime(t);
    if (parsed === null) return;
    setTimeText(parsed);
    if (parsed !== time) onChange(date || today(), parsed);
  };

  const toggle = (): void => {
    const from = validWall(date) ? date : today();
    setShown({ year: Number(from.slice(0, 4)), month: Number(from.slice(5, 7)) });
    setOpen(!open);
  };

  const move = (by: number): void => {
    const m = shown.month + by;
    if (m < 1) setShown({ year: shown.year - 1, month: 12 });
    else if (m > 12) setShown({ year: shown.year + 1, month: 1 });
    else setShown({ year: shown.year, month: m });
  };

  const enter = (event: KeyboardEvent): void => {
    if (event.key === "Enter") (event.currentTarget as HTMLInputElement).blur();
  };

  return (
    <span class="pl-date">
      <input
        class={`pl-input pl-date-day${badDate ? " is-bad" : ""}`}
        aria-label={label}
        aria-invalid={badDate}
        placeholder="YYYY-MM-DD"
        inputMode="numeric"
        autoComplete="off"
        value={dateText}
        onInput={(event) => setDateText(event.currentTarget.value)}
        onBlur={commitDate}
        onKeyDown={enter}
      />
      <button type="button" class="pl-small" aria-label="Pick from a calendar" aria-expanded={open} onClick={toggle}>
        <Icon name="calendar" />
      </button>
      <input
        class={`pl-input pl-date-time${badTime ? " is-bad" : ""}`}
        aria-label={label === "Date" ? "Time" : `${label}, time`}
        aria-invalid={badTime}
        placeholder="HH:MM"
        inputMode="numeric"
        autoComplete="off"
        value={timeText}
        onInput={(event) => setTimeText(event.currentTarget.value)}
        onBlur={commitTime}
        onKeyDown={enter}
      />
      {open ? (
        <div class="pl-date-pop" role="dialog" aria-label="Calendar">
          <div class="pl-date-bar">
            <button type="button" onClick={() => move(-1)} aria-label="Month before">
              &lsaquo;
            </button>
            <strong>
              {MONTH_NAMES[shown.month - 1]} {shown.year}
            </strong>
            <button type="button" onClick={() => move(1)} aria-label="Month after">
              &rsaquo;
            </button>
          </div>
          <div class="pl-date-grid">
            {WEEKDAYS.map((d) => (
              <span key={d} class="pl-date-head">
                {d}
              </span>
            ))}
            {monthGrid(shown.year, shown.month).map((day) => (
              <button
                key={day}
                type="button"
                class={[
                  Number(day.slice(5, 7)) !== shown.month ? "is-other" : "",
                  day === today() ? "is-today" : "",
                  day === date ? "is-on" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                data-pick={day}
                aria-label={day}
                onClick={() => {
                  setOpen(false);
                  onChange(day, time);
                }}
              >
                {Number(day.slice(8, 10))}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </span>
  );
}
