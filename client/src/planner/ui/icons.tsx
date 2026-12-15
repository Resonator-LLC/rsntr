// The planner's icons, drawn here so they come with the app. 24 x 24,
// lines only; the size follows the text (`size` in em).

const PATHS = {
  clock: "M12 7v5l3 2 M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18",
  hourglass:
    "M7 3h10 M7 21h10 M8 3v3.5a4 4 0 0 0 1.6 3.2L12 12l2.4-2.3A4 4 0 0 0 16 6.5V3 M8 21v-3.5a4 4 0 0 1 1.6-3.2L12 12l2.4 2.3a4 4 0 0 1 1.6 3.2V21",
  bell: "M6 17V11a6 6 0 0 1 12 0v6l1.5 2h-15z M10 21a2 2 0 0 0 4 0",
  pin: "M12 21s-6.5-6.2-6.5-11a6.5 6.5 0 0 1 13 0C18.5 14.8 12 21 12 21z M12 7.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 0 0 0-5",
  people:
    "M9 11a3.5 3.5 0 1 0 0-7a3.5 3.5 0 0 0 0 7 M2.5 20a6.5 6.5 0 0 1 13 0 M16 4.2a3.5 3.5 0 0 1 0 6.6 M17.5 14a6.5 6.5 0 0 1 4 6",
  wave: "M2 9c2.5-3 5-3 7.5 0s5 3 7.5 0s3.5-2 5-1 M2 15c2.5-3 5-3 7.5 0s5 3 7.5 0s3.5-2 5-1",
  tree: "M5 4v13a2 2 0 0 0 2 2h4 M5 9h6 M14 6h6v6h-6z M14 16h6v5h-6z",
  clip: "M20 11.5l-8.2 8.2a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8",
  calendar: "M4 6h16v15H4z M4 10h16 M8 3v4 M16 3v4",
  agenda: "M8 6h12 M8 12h12 M8 18h12 M4 6h.01 M4 12h.01 M4 18h.01",
  plus: "M12 5v14 M5 12h14",
  target: "M12 7a5 5 0 1 0 0 10a5 5 0 0 0 0-10 M12 2v3 M12 19v3 M2 12h3 M19 12h3",
  todo: "M5 5h14v14H5z",
  check: "M5 12l5 5L19 7",
  todoOn: "M5 5h14v14H5z M8.5 12.5l2.5 2.5l4.5-5.5",
  down: "M6 9l6 6l6-6",
  right: "M9 6l6 6l-6 6",
  up: "M6 15l6-6l6 6",
  left: "M15 6l-6 6l6 6",
  close: "M6 6l12 12 M18 6L6 18",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14 M20 20l-4-4",
} as const;

export type IconName = keyof typeof PATHS;

/** `size` is in em of the text around it; the default is 1. */
export function Icon({ name, size }: { name: IconName; size?: number }) {
  return (
    <svg
      class="pl-icon"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      style={size !== undefined ? { width: `${size}em`, height: `${size}em` } : undefined}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The path of an icon, for a projection's switcher icon (`<svg class="icon">`). */
export const iconPath = (name: IconName): string => PATHS[name];
