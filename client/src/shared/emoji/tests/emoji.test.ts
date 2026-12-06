import { readFileSync } from "node:fs";

import { expect, test } from "vitest";

import { COMMON_EMOJI, NEWEST_SHOWN, type RawEmojiData, emojiGroups, searchEmoji } from "../emoji";

const data = JSON.parse(readFileSync(new URL("../data.json", import.meta.url), "utf8")) as RawEmojiData;

test("the picker offers every group, without the emoji too new to be drawn", () => {
  const all = emojiGroups(data, Infinity);
  const groups = emojiGroups(data);
  expect(groups.map((g) => g.name)).toEqual(all.map((g) => g.name));
  expect(groups).toHaveLength(9);
  const count = (list: typeof groups): number => list.reduce((n, g) => n + g.emoji.length, 0);
  expect(count(groups)).toBeGreaterThan(1800);
  expect(count(groups)).toBeLessThan(count(all));
  expect(data.groups.flatMap((g) => g.emoji).some((e) => e[3] > NEWEST_SHOWN)).toBe(true);
  const offered = new Set(groups.flatMap((g) => g.emoji.map((e) => e.emoji)));
  for (const emoji of COMMON_EMOJI) {
    expect(offered.has(emoji), emoji).toBe(true);
  }
});

test("search is by name and keyword, every word, names that start with it first", () => {
  const groups = emojiGroups(data);
  const found = (query: string): string[] => searchEmoji(groups, query).map((e) => e.emoji);
  expect(found("thumbs up")[0]).toBe("\u{1F44D}");
  expect(found("party")).toContain("\u{1F389}");
  expect(found("ARMENIA")).toEqual(["\u{1F1E6}\u{1F1F2}"]);
  expect(found("red heart")[0]).toBe("\u{2764}\u{FE0F}");
  expect(found("cat").length).toBeGreaterThan(5);
  expect(searchEmoji(groups, "cat")[0]!.name.startsWith("cat")).toBe(true);
  expect(found("\u{1F389}")[0]).toBe("\u{1F389}");
  expect(found("")).toEqual([]);
  expect(found("no such emoji at all")).toEqual([]);
  expect(searchEmoji(groups, "face", 10)).toHaveLength(10);
});
