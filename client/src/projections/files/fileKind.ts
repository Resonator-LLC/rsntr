// What kind of file a name and a content type make, for the icon and the
// "Kind" column. Pure.

export type FileKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "document"
  | "spreadsheet"
  | "slides"
  | "archive"
  | "code"
  | "app"
  | "other";

const BY_EXTENSION: Record<string, FileKind> = {};
const extensions = (kind: FileKind, list: string): void => {
  for (const ext of list.split(" ")) BY_EXTENSION[ext] = kind;
};
extensions("image", "png jpg jpeg gif webp svg bmp tif tiff heic heif avif ico");
extensions("video", "mp4 mov m4v mkv webm avi mpg mpeg wmv 3gp");
extensions("audio", "mp3 m4a wav flac ogg oga opus aac wma aiff mid midi");
extensions("pdf", "pdf");
extensions("text", "txt md markdown rtf log tex");
extensions("document", "doc docx odt pages epub");
extensions("spreadsheet", "xls xlsx ods csv tsv numbers");
extensions("slides", "ppt pptx odp key");
extensions("archive", "zip tar gz tgz bz2 xz 7z rar zst jar iso dmg");
extensions(
  "code",
  "js mjs ts tsx jsx json html htm css xml yml yaml toml rs go py rb java kt swift c h cpp hpp cs php sh bash sql lua pl ini conf",
);
extensions("app", "wapp");

/** The part of a file name after its last dot, lower case; empty if there is none. */
export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
}

const BY_TYPE: readonly (readonly [RegExp, FileKind])[] = [
  [/^image\//, "image"],
  [/^video\//, "video"],
  [/^audio\//, "audio"],
  [/^application\/pdf$/, "pdf"],
  [/spreadsheet|ms-excel|^text\/csv$/, "spreadsheet"],
  [/presentation|ms-powerpoint/, "slides"],
  [/wordprocessing|msword|opendocument\.text|epub/, "document"],
  [/zip|x-tar|gzip|x-7z|x-rar|x-bzip|x-xz/, "archive"],
  [/json|javascript|xml|x-sh|^text\/(html|css)$/, "code"],
  [/^text\//, "text"],
];

/** The kind of a file: by the end of its name first, then by its content type. */
export function kindOf(name: string, mimeType: string): FileKind {
  const byName = BY_EXTENSION[extensionOf(name)];
  if (byName !== undefined) return byName;
  const type = mimeType.toLowerCase();
  return BY_TYPE.find(([pattern]) => pattern.test(type))?.[1] ?? "other";
}

const LABELS: Record<FileKind, string> = {
  image: "Picture",
  video: "Video",
  audio: "Sound",
  pdf: "PDF",
  text: "Text",
  document: "Document",
  spreadsheet: "Spreadsheet",
  slides: "Slides",
  archive: "Archive",
  code: "Code",
  app: "App",
  other: "File",
};

/** The words for a kind in the "Kind" column: `PDF`, `Picture (PNG)`, `ZIP archive`. */
export function kindLabel(kind: FileKind, name: string): string {
  const ext = extensionOf(name).toUpperCase();
  if (kind === "pdf" || ext === "") return LABELS[kind];
  if (kind === "other") return `${ext} file`;
  if (kind === "archive") return `${ext} archive`;
  return `${LABELS[kind]} (${ext})`;
}

const UNITS = ["KB", "MB", "GB", "TB"];

/** A size as a person reads it: `512 bytes`, `1.5 KB`, `24 MB`. */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${UNITS[unit]}`;
}
