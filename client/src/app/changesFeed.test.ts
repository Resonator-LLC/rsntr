import { describe, expect, test } from "vitest";

import { ChangesFeed, type ChangesRequest } from "./changesFeed";
import type { FinishedNotice } from "./notifier";

/** A server whose answers the test gives one by one. */
function server() {
  const asked: string[] = [];
  const waiting: ((answer: { ok: boolean; status: number; text: string }) => void)[] = [];
  const aborted: boolean[] = [];
  const request: ChangesRequest = (path, signal) =>
    new Promise((resolve, reject) => {
      asked.push(path);
      waiting.push(resolve);
      const index = aborted.push(false) - 1;
      signal.addEventListener("abort", () => {
        aborted[index] = true;
        reject(new Error("aborted"));
      });
    });
  const answer = async (body: unknown, status = 200) => {
    waiting.shift()!({ ok: status === 200, status, text: JSON.stringify(body) });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { asked, aborted, request, answer };
}

describe("the changes feed", () => {
  test("tells of each change after the first answer, and hands on the notices", async () => {
    const s = server();
    const notices: FinishedNotice[][] = [];
    const feed = new ChangesFeed({ request: s.request, onNotices: (n) => notices.push(n) });
    let heard = 0;
    const off = feed.onChange(() => heard++);
    feed.start();
    feed.start();
    expect(s.asked).toEqual(["/search/changes"]);
    await s.answer({ generation: "g1" });
    expect(heard).toBe(0);
    expect(s.asked[1]).toBe("/search/changes?since=g1&timeout=30");
    await s.answer({ generation: "g1", changed: false });
    expect(heard).toBe(0);
    await s.answer({
      generation: "g2",
      changed: true,
      finished: [{ kind: "message", waveId: "example.com/w+a", author: "b@example.com", title: "T", snippet: "s", time: 5 }],
    });
    expect(heard).toBe(1);
    expect(feed.generation.value).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]![0]!.waveId).toBe("example.com/w+a");
    off();
    await s.answer({ generation: "g3", changed: true });
    expect(heard).toBe(1);
    expect(feed.generation.value).toBe(2);
    feed.stop();
  });

  test("stop ends the request; start begins afresh", async () => {
    const s = server();
    const feed = new ChangesFeed({ request: s.request });
    feed.start();
    expect(feed.running).toBe(true);
    feed.stop();
    expect(feed.running).toBe(false);
    expect(s.aborted).toEqual([true]);
    feed.start();
    expect(s.asked).toEqual(["/search/changes", "/search/changes"]);
    feed.stop();
  });

  test("a failure backs off and asks again; a failing listener does not stop the feed", async () => {
    const s = server();
    const slept: number[] = [];
    const feed = new ChangesFeed({ request: s.request, sleep: async (ms) => void slept.push(ms) });
    let heard = 0;
    feed.onChange(() => {
      throw new Error("listener");
    });
    feed.onChange(() => heard++);
    feed.start();
    await s.answer({}, 500);
    expect(slept).toEqual([4000]);
    await s.answer({ generation: "g1" });
    const errors = console.error;
    console.error = () => {};
    await s.answer({ generation: "g2" });
    console.error = errors;
    expect(heard).toBe(1);
    expect(s.asked).toHaveLength(4);
    feed.stop();
  });

  test("with no request there is no feed", () => {
    const feed = new ChangesFeed({ request: null });
    feed.start();
    expect(feed.running).toBe(false);
  });
});
