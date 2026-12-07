// Where Files shows the files of a wave ("View as" -> File).

import { expect, test } from "vitest";

import { filesPathOfWave } from "./ItemPane";

const W = "example.com/w+1";

test("a wave of the inbox with files is under the inbox", async () => {
  const asked: string[] = [];
  const path = await filesPathOfWave(async (query) => {
    asked.push(query);
    return true;
  }, W);
  expect(path).toEqual(["inbox", W]);
  // Every group of the inbox search is narrowed to the wave.
  expect(asked).toEqual([`in:inbox -doc:planator id:${W} OR in:inbox doc:planator-conversation id:${W}`]);
});

test("an item the inbox leaves out is under its kind; a wave without files nowhere", async () => {
  const events = await filesPathOfWave(async (query) => query.includes("kind:event"), W);
  expect(events).toEqual(["e", "11", W]);
  const asked: string[] = [];
  const none = await filesPathOfWave(async (query) => {
    asked.push(query);
    return false;
  }, W);
  expect(none).toBeNull();
  // The inbox, then Notes, Events and Todos; never the folders of Files.
  expect(asked).toHaveLength(4);
  expect(asked.some((query) => query.includes("kind:folder"))).toBe(false);
});
