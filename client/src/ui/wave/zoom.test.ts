import { describe, expect, it } from "vitest";

import { DEFAULT_MAX_DEPTH, type FlatTree, flattensAtWidth, isFlatThread, maxDepthForWidth, pathTo, viewRootFor } from "./zoom";

/** A chain b0 <- b1 <- ... (each a reply to the one before), plus `side`, a second blip of the root thread. */
function chain(length: number): FlatTree {
  const index = (blipId: string): number => Number(blipId.slice(1));
  return {
    threadBlips: (threadId) => (threadId === "" ? ["b0", "side"] : [`b${index(threadId)}`]),
    threadOf: (blipId) => (blipId === "side" || blipId === "b0" ? "" : index(blipId) < length ? `t${index(blipId)}` : null),
    replyThreads: (blipId) => (blipId !== "side" && index(blipId) + 1 < length ? [`t${index(blipId) + 1}`] : []),
    parentBlipOf: (threadId) => (threadId === "" ? null : `b${index(threadId) - 1}`),
    isCollapsed: () => false,
    isAnchored: () => false,
  };
}

describe("pathTo", () => {
  it("lists the ancestors from the root thread down", () => {
    expect(pathTo(chain(4), "b3")).toEqual(["b0", "b1", "b2", "b3"]);
    expect(pathTo(chain(4), "side")).toEqual(["side"]);
  });
});

describe("viewRootFor", () => {
  const tree = chain(12);

  it("shows the whole conversation while the blip is within the depth", () => {
    expect(viewRootFor(tree, "b0", null, 3)).toBeNull();
    expect(viewRootFor(tree, "b3", null, 3)).toBeNull();
  });

  it("roots the view where the continue links lead", () => {
    expect(viewRootFor(tree, "b4", null, 3)).toBe("b3");
    expect(viewRootFor(tree, "b6", null, 3)).toBe("b3");
    expect(viewRootFor(tree, "b7", null, 3)).toBe("b6");
    expect(viewRootFor(tree, "b11", null, 3)).toBe("b9");
  });

  it("keeps a root that shows the blip", () => {
    expect(viewRootFor(tree, "b5", "b4", 3)).toBe("b4");
    expect(viewRootFor(tree, "b4", "b4", 3)).toBe("b4");
  });

  it("leaves a root that does not show the blip", () => {
    // Too deep below it, above it, and beside it.
    expect(viewRootFor(tree, "b8", "b4", 3)).toBe("b6");
    expect(viewRootFor(tree, "b2", "b4", 3)).toBeNull();
    expect(viewRootFor(tree, "side", "b4", 3)).toBeNull();
  });

  it("goes one step up from a root", () => {
    expect(viewRootFor(tree, "b6", null, 3)).toBe("b3");
    expect(viewRootFor(tree, "b3", null, 3)).toBeNull();
  });
});

describe("isFlatThread", () => {
  const tree = chain(6);

  it("is the only reply to the last blip of a reply thread", () => {
    // t1 hangs off b0, a blip of the root thread: always a level.
    expect(isFlatThread(tree, "")).toBe(false);
    expect(isFlatThread(tree, "t1")).toBe(false);
    expect(isFlatThread(tree, "t2")).toBe(true);
    expect(isFlatThread(tree, "t5")).toBe(true);
  });

  it("is not a thread with a sibling, an anchor, or a parent that is followed", () => {
    expect(isFlatThread({ ...tree, replyThreads: () => ["t3", "other"] }, "t3")).toBe(false);
    expect(isFlatThread({ ...tree, isAnchored: () => true }, "t3")).toBe(false);
    const followed = { ...tree, threadBlips: (id: string) => (id === "t2" ? ["b2", "later"] : tree.threadBlips(id)) };
    expect(isFlatThread(followed, "t3")).toBe(false);
    expect(isFlatThread(followed, "t4")).toBe(true);
  });
});

describe("viewRootFor with flat threads", () => {
  const tree = chain(12);
  const flat = (threadId: string): boolean => isFlatThread(tree, threadId);

  it("does not count flat threads as levels", () => {
    // b0, then t1 as a level, then everything flat.
    expect(viewRootFor(tree, "b11", null, 3, flat)).toBeNull();
    expect(viewRootFor(tree, "b11", null, 1, flat)).toBeNull();
  });

  it("counts the thread under the root of the view", () => {
    // Rooted on b4, its thread t5 is a level; the rest is flat.
    expect(viewRootFor(tree, "b11", "b4", 1, flat)).toBe("b4");
  });

  it("counts the threads that are not flat", () => {
    // Odd threads are levels: b0, t1, (t2), t3, (t4), t5, ...
    const odd = (threadId: string): boolean => Number(threadId.slice(1)) % 2 === 0;
    expect(viewRootFor(tree, "b6", null, 3, odd)).toBeNull();
    expect(viewRootFor(tree, "b7", null, 3, odd)).toBe("b6");
    // Rooted on b6: t7 is a level, (t8), t9, (t10), t11.
    expect(viewRootFor(tree, "b11", null, 3, odd)).toBe("b6");
  });
});

describe("flattensAtWidth", () => {
  it("is for phones", () => {
    expect(flattensAtWidth(390 / 16)).toBe(true);
    expect(flattensAtWidth(768 / 16)).toBe(false);
  });
});

describe("maxDepthForWidth", () => {
  it("shows fewer levels on narrow screens, within bounds", () => {
    expect(maxDepthForWidth(320 / 16)).toBe(3);
    expect(maxDepthForWidth(390 / 16)).toBe(5);
    expect(maxDepthForWidth(1200 / 16)).toBe(DEFAULT_MAX_DEPTH);
  });
});
