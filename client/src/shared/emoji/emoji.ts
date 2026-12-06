// The emoji one can react with: the fully-qualified emoji of Unicode
// (`data.json`, made by `client/scripts/gen-emoji.mjs`), without skin
// tones, loaded when the picker first opens. Search is by name and by
// the keywords of CLDR.

export interface EmojiEntry {
  readonly emoji: string;
  readonly name: string;
  /** The name and the keywords, lower case, for search. */
  readonly words: string;
}

export interface EmojiGroup {
  readonly name: string;
  readonly emoji: readonly EmojiEntry[];
}

/**
 * The newest Emoji version shown. Newer ones are valid reactions, and are
 * shown when someone reacts with them, but many devices in use draw them
 * as an empty box, so the picker does not offer them.
 */
export const NEWEST_SHOWN = 15.1;

type RawEntry = readonly [emoji: string, name: string, keywords: string, version: number];
export interface RawEmojiData {
  readonly groups: readonly { readonly name: string; readonly emoji: readonly RawEntry[] }[];
}

export function emojiGroups(data: RawEmojiData, newest: number = NEWEST_SHOWN): EmojiGroup[] {
  return data.groups
    .map((group) => ({
      name: group.name,
      emoji: group.emoji
        .filter((entry) => entry[3] <= newest)
        .map(([emoji, name, keywords]) => ({ emoji, name, words: `${name} ${keywords}`.toLowerCase() })),
    }))
    .filter((group) => group.emoji.length > 0);
}

/** The emoji matching every word of a query: those whose name starts with it first. */
export function searchEmoji(groups: readonly EmojiGroup[], query: string, limit = 120): EmojiEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter((term) => term !== "");
  if (terms.length === 0) {
    return [];
  }
  const first: EmojiEntry[] = [];
  const rest: EmojiEntry[] = [];
  for (const group of groups) {
    for (const entry of group.emoji) {
      if (entry.emoji === query.trim()) {
        first.unshift(entry);
      } else if (terms.every((term) => entry.words.includes(term))) {
        (entry.name.startsWith(terms[0]!) ? first : rest).push(entry);
      }
    }
  }
  return [...first, ...rest].slice(0, limit);
}

let loading: Promise<EmojiGroup[]> | null = null;

/** The groups of the picker, fetched once. */
export function loadEmoji(): Promise<EmojiGroup[]> {
  if (loading === null) {
    loading = fetch(new URL("./data.json", import.meta.url).href)
      .then((response) => {
        if (!response.ok) {
          throw new Error(`status ${response.status}`);
        }
        return response.json() as Promise<RawEmojiData>;
      })
      .then((data) => emojiGroups(data));
    loading.catch(() => {
      loading = null;
    });
  }
  return loading;
}

/** Offered before the user has used any. */
export const COMMON_EMOJI: readonly string[] = [
  "\u{1F44D}",
  "\u{2764}\u{FE0F}",
  "\u{1F602}",
  "\u{1F389}",
  "\u{1F62E}",
  "\u{1F622}",
  "\u{1F64F}",
  "\u{1F440}",
];

const RECENT_KEY = "resonator.emoji.recent";
const RECENT_MAX = 16;

function stored(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

/** The emoji the user picked last, newest first, filled up with the common ones. */
export function recentEmoji(): string[] {
  const recent = stored();
  return [...recent, ...COMMON_EMOJI.filter((emoji) => !recent.includes(emoji))].slice(0, RECENT_MAX);
}

export function rememberEmoji(emoji: string): void {
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify([emoji, ...stored().filter((other) => other !== emoji)].slice(0, RECENT_MAX)),
    );
  } catch {
    // No storage: nothing is remembered.
  }
}
