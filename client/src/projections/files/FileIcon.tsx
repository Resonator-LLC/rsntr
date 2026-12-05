// The icons of the Files projection: a sheet with a folded corner for a
// file, with a picture of its kind or the end of its name on a band in
// the colour of the kind; folders, plain or of an automatic kind.
import { extensionOf, type FileKind } from "./fileKind";

const SHEET = "M6.5 2.5h7.5l4.5 4.5v14.5h-12z";
const CORNER = "M14 2.5v4.5h4.5";

const GLYPHS: Partial<Record<FileKind, string>> = {
  image: "M8 18l3-4 2 2.2 1.3-1.4 2.2 3.2z M10 10.5a1.1 1.1 0 1 0 0 2.2a1.1 1.1 0 0 0 0-2.2",
  video: "M10 11v6.5l5.5-3.25z",
  audio: "M10.5 17.2a1.4 1.4 0 1 1-1-1.35V10.8l5-1v6.2a1.4 1.4 0 1 1-1-1.35V11",
};

const BANDS: Record<FileKind, string> = {
  image: "IMG",
  video: "VID",
  audio: "SND",
  pdf: "PDF",
  text: "TXT",
  document: "DOC",
  spreadsheet: "XLS",
  slides: "PPT",
  archive: "ZIP",
  code: "</>",
  app: "APP",
  other: "",
};

/** What the band of a file says: the end of its name if it is short, else a word for its kind. */
export function bandText(kind: FileKind, name: string): string {
  const ext = extensionOf(name).toUpperCase();
  return ext !== "" && ext.length <= 4 ? ext : BANDS[kind];
}

export function FileIcon({ kind, name, large }: { kind: FileKind; name: string; large?: boolean }) {
  const glyph = GLYPHS[kind];
  const band = glyph === undefined ? bandText(kind, name) : "";
  return (
    <svg
      class={`files-icon files-kind-${kind}${large ? " is-large" : ""}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path class="files-icon-sheet" d={SHEET} />
      <path class="files-icon-corner" d={CORNER} />
      {glyph !== undefined ? <path class="files-icon-glyph" d={glyph} /> : null}
      {band !== "" ? (
        <>
          <rect class="files-icon-band" x="3" y="12.5" width="15" height="6.5" rx="1.2" />
          <text class={`files-icon-text${band.length > 3 ? " is-long" : ""}`} x="10.5" y="17.5" text-anchor="middle">
            {band}
          </text>
        </>
      ) : null}
    </svg>
  );
}

export type FolderIconKind = "folder" | "inbox" | "ensemble" | "wave" | "note";

const FOLDER = "M2.5 6.5a1.5 1.5 0 0 1 1.5-1.5h5l2 2.5h9a1.5 1.5 0 0 1 1.5 1.5v9.5a1.5 1.5 0 0 1-1.5 1.5h-16a1.5 1.5 0 0 1-1.5-1.5z";
const FOLDER_OPEN =
  "M2.5 18.5v-12a1.5 1.5 0 0 1 1.5-1.5h5l2 2.5h8a1.5 1.5 0 0 1 1.5 1.5v1.5 M2.5 18.5l2.6-7a1.5 1.5 0 0 1 1.4-1h14.4a1 1 0 0 1 .95 1.35l-2.5 7.15a1.5 1.5 0 0 1-1.4 1h-14a1.5 1.5 0 0 1-1.45-1.5z";
const MARKS: Partial<Record<FolderIconKind, string>> = {
  inbox: "M7.5 12.5h2.5l1 1.8h2l1-1.8h2.5",
  wave: "M7 13.5c1.3-1.6 2.6-1.6 3.9 0s2.6 1.6 3.9 0s1.8-1 2.6-.5",
};

// a sheet with a folded corner and lines of writing
const NOTE = "M6 2.5h8.5l4 4v13.5a1.5 1.5 0 0 1-1.5 1.5h-11a1.5 1.5 0 0 1-1.5-1.5v-16a1.5 1.5 0 0 1 1.5-1.5z";
const NOTE_LINES = "M14.5 2.5v4h4 M8 11h8 M8 14h8 M8 17h5";

/** A folder: plain, the inbox, an ensemble (in its colour, 1 to 6) or a wave. Or a note: a written sheet. */
export function FolderIcon({
  kind = "folder",
  colour,
  open,
  large,
}: {
  kind?: FolderIconKind;
  colour?: number;
  open?: boolean;
  large?: boolean;
}) {
  if (kind === "note") {
    return (
      <svg
        class={`files-icon files-note${large ? " is-large" : ""}`}
        viewBox="0 0 24 24"
        aria-hidden="true"
        focusable="false"
      >
        <path class="files-note-shape" d={NOTE} />
        <path class="files-note-lines" d={NOTE_LINES} />
      </svg>
    );
  }
  const mark = open ? undefined : MARKS[kind];
  return (
    <svg
      class={`files-icon files-folder files-folder-${kind}${colour !== undefined ? ` files-ens-${colour}` : ""}${large ? " is-large" : ""}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      <path class="files-folder-shape" d={open ? FOLDER_OPEN : FOLDER} />
      {mark !== undefined ? <path class="files-folder-mark" d={mark} /> : null}
    </svg>
  );
}
