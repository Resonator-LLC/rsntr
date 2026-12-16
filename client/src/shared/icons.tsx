// The icons of the shell and the search panel: simple strokes on a 24 unit
// grid, drawn here (class `icon` of base.css gives size and stroke).

import type { ComponentChildren } from "preact";

function Icon({ children }: { children: ComponentChildren }) {
  return (
    <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export function PlusIcon() {
  return (
    <Icon>
      <path d="M12 5v14M5 12h14" />
    </Icon>
  );
}

export function SearchIcon() {
  return (
    <Icon>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4.5 4.5" />
    </Icon>
  );
}

export function RefreshIcon() {
  return (
    <Icon>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
      <path d="M19.5 4.5v4h-4" />
    </Icon>
  );
}

export function MoreIcon() {
  return (
    <Icon>
      <circle cx="12" cy="5.5" r="0.9" />
      <circle cx="12" cy="12" r="0.9" />
      <circle cx="12" cy="18.5" r="0.9" />
    </Icon>
  );
}

export function SignOutIcon() {
  return (
    <Icon>
      <path d="M14 4.5H6.5v15H14" />
      <path d="M10.5 12h9.5M16.5 8.5L20 12l-3.5 3.5" />
    </Icon>
  );
}

export function ArchiveIcon() {
  return (
    <Icon>
      <path d="M4 5h16v4H4zM5.5 9v10h13V9M10 13h4" />
    </Icon>
  );
}

export function InboxIcon() {
  return (
    <Icon>
      <path d="M4 13.5l2.5-8h11l2.5 8v5.5H4z" />
      <path d="M4 13.5h4.5l1 2.5h5l1-2.5H20" />
    </Icon>
  );
}

export function CheckIcon() {
  return (
    <Icon>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Icon>
  );
}

export function PinIcon() {
  return (
    <Icon>
      <path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" />
    </Icon>
  );
}

export function MuteIcon() {
  return (
    <Icon>
      <path d="M6 9.5v5h3l4.5 4v-13L9 9.5zM17 9.5l4 5M21 9.5l-4 5" />
    </Icon>
  );
}

export function TrashIcon() {
  return (
    <Icon>
      <path d="M4.5 6.5h15M9.5 6.5V4.5h5v2M6.5 6.5l1 13h9l1-13M10.5 10v6M13.5 10v6" />
    </Icon>
  );
}

export function RestoreIcon() {
  return (
    <Icon>
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" />
      <path d="M4.5 4.5v4h4" />
    </Icon>
  );
}

/** The mark of the product: three waves. */
export function SettingsIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="4" stroke="none" fill="var(--connection-color, currentColor)" />
      <path d="M9.8 5L10.1 2.6h3.8L14.2 5l1.2.5L17.3 4 20 6.7l-1.5 1.9.5 1.2 2.4.3v3.8l-2.4.3-.5 1.2 1.5 1.9-2.7 2.7-1.9-1.5-1.2.5-.3 2.4h-3.8L9.8 19l-1.2-.5L6.7 20 4 17.3l1.5-1.9-.5-1.2-2.4-.3v-3.8L5 9.8l.5-1.2L4 6.7 6.7 4l1.9 1.5z" />
    </Icon>
  );
}

// The choices of Settings, one icon each.

export function LookIcon() {
  return (
    <Icon>
      <path d="M12 3a9 9 0 1 0 0 18c1.2 0 1.8-.8 1.8-1.7 0-1.3-1-1.5-1-2.6 0-.9.7-1.7 1.8-1.7H17a4 4 0 0 0 4-4c0-4.4-4-8-9-8z" />
      <path d="M7.5 12.5h.01M9 8.5h.01M13 6.8h.01M16.6 9.2h.01" />
    </Icon>
  );
}

export function TextSizeIcon() {
  return (
    <Icon>
      <path d="M2.5 18l3.5-9 3.5 9M3.7 15h4.6" />
      <path d="M11.5 18l5-13 5 13M13.2 13.6h6.6" />
    </Icon>
  );
}

export function ThemeIcon() {
  return (
    <Icon>
      <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z" />
    </Icon>
  );
}

export function ContrastIcon() {
  return (
    <Icon>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" />
    </Icon>
  );
}

export function MotionIcon() {
  return (
    <Icon>
      <path d="M3 8h8M2 12h9M5 16h6" />
      <circle cx="17" cy="12" r="4" />
    </Icon>
  );
}

export function SpacingIcon() {
  return (
    <Icon>
      <path d="M11 6h10M11 12h10M11 18h10" />
      <path d="M5 4.5v15M2.5 7L5 4.5 7.5 7M2.5 17L5 19.5 7.5 17" />
    </Icon>
  );
}

export function TargetsIcon() {
  return (
    <Icon>
      <rect x="2.5" y="6.5" width="19" height="11" rx="3" />
      <path d="M8.5 12h7" />
    </Icon>
  );
}

export function DensityIcon() {
  return (
    <Icon>
      <path d="M4 5.5h16M4 10h16M4 14.5h16M4 19h16" />
    </Icon>
  );
}

export function UnderlineIcon() {
  return (
    <Icon>
      <path d="M7 4v7a5 5 0 0 0 10 0V4M5 20h14" />
    </Icon>
  );
}

export function KeyboardIcon() {
  return (
    <Icon>
      <rect x="2.5" y="6" width="19" height="12" rx="2" />
      <path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17.5 10h.01M8 14h8" />
    </Icon>
  );
}

export function WaveMark() {
  return (
    <svg class="wave-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path d="M4 11c4-5 8-5 12 0s8 5 12 0" />
      <path d="M4 17c4-5 8-5 12 0s8 5 12 0" />
      <path d="M4 23c4-5 8-5 12 0s8 5 12 0" />
    </svg>
  );
}
