import { describe, expect, test } from "vitest";

import type { Digest } from "../../wire/search";
import { WavePreviews } from "./wavePreviews";

function digest(waveId: string, title: string): Digest {
  return { title, snippet: "", waveId, lastModified: 1n, unreadCount: 0, blipCount: 1, participants: [], author: "a@x.example" };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("WavePreviews", () => {
  test("asks once per wave and keeps the answer while it is fresh", async () => {
    const asked: string[] = [];
    let now = 1000;
    const previews = new WavePreviews(
      async (waveId) => {
        asked.push(waveId);
        return digest(waveId, `title ${asked.length}`);
      },
      () => now,
    );
    const first = previews.get("x.example/w+a");
    expect(first.value).toBeUndefined();
    expect(previews.get("x.example/w+a")).toBe(first);
    await settle();
    expect(first.value?.title).toBe("title 1");
    previews.get("x.example/w+a");
    expect(asked).toEqual(["x.example/w+a"]);

    // Old: asked again, the old answer shown meanwhile.
    now += 61_000;
    previews.get("x.example/w+a");
    expect(first.value?.title).toBe("title 1");
    await settle();
    expect(first.value?.title).toBe("title 2");
    expect(asked).toHaveLength(2);
  });

  test("a wave the user cannot read, or no answer, has no preview", async () => {
    const previews = new WavePreviews(async (waveId) => {
      if (waveId === "x.example/w+down") {
        throw new Error("offline");
      }
      return null;
    });
    const hidden = previews.get("x.example/w+hidden");
    const down = previews.get("x.example/w+down");
    await settle();
    expect(hidden.value).toBeNull();
    expect(down.value).toBeNull();
  });
});
