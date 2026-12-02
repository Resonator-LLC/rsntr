// How deep the reply threads of a conversation are shown, and which blip
// the view is rooted on when they go deeper.
//
// Every level of replies takes width, so only `maxDepth` levels are shown
// below the root of the view. A thread beyond that is a link ("Continue
// thread") that roots the view on its parent blip, which is then shown
// without indentation. This is not in the Apache Wave web client.
//
// On narrow screens a thread that is the only reply to the last blip of a
// reply thread is shown flat, in line with that blip: a back-and-forth of
// two people then takes no width at all. A flat thread is not a level.

import { type BlipTree, ROOT_THREAD } from "./traversal";

/** The levels of replies shown when the width is not known. */
export const DEFAULT_MAX_DEPTH = 10;
const MIN_MAX_DEPTH = 3;
/** The width, in rem, kept for the text of the deepest level. */
const TEXT_WIDTH_REM = 19;

/** The levels of replies a conversation of a width (in rem) shows; a level takes about 1rem. */
export function maxDepthForWidth(widthRem: number): number {
  const levels = Math.floor(widthRem - TEXT_WIDTH_REM);
  return Math.max(MIN_MAX_DEPTH, Math.min(DEFAULT_MAX_DEPTH, levels));
}

/** Below this width (in rem) threads that can be are shown flat: phones. */
const FLAT_BELOW_REM = 30;

export function flattensAtWidth(widthRem: number): boolean {
  return widthRem < FLAT_BELOW_REM;
}

/** A conversation as `isFlatThread` needs it. */
export interface FlatTree extends BlipTree {
  /** Whether a reply thread has an anchor in the text of its parent blip. */
  isAnchored(threadId: string): boolean;
}

/**
 * Whether a reply thread can be shown without indentation: it is the only
 * reply to its parent blip, has no anchor in the text, and nothing follows
 * the parent in its own thread, which is a reply thread too (replies to
 * the blips of the root thread always show as replies).
 */
export function isFlatThread(tree: FlatTree, threadId: string): boolean {
  const parent = tree.parentBlipOf(threadId);
  if (parent === null || tree.isAnchored(threadId)) {
    return false;
  }
  const parentThread = tree.threadOf(parent);
  if (parentThread === null || parentThread === ROOT_THREAD) {
    return false;
  }
  const siblings = tree.threadBlips(parentThread);
  return siblings[siblings.length - 1] === parent && tree.replyThreads(parent).length === 1;
}

/** The blips from a blip of the root thread down to `blipId`, which is last. */
export function pathTo(tree: BlipTree, blipId: string): string[] {
  const path: string[] = [];
  let current: string | null = blipId;
  while (current !== null && path.length < 1000) {
    path.push(current);
    const threadId = tree.threadOf(current);
    current = threadId === null ? null : tree.parentBlipOf(threadId);
  }
  return path.reverse();
}

/**
 * The blip to root the view on so that `blipId` is shown; null is the
 * whole conversation. `current` is kept if it shows the blip already.
 * Otherwise the root is the one reached by following the "Continue thread"
 * links from the whole conversation. `flat` tells the threads shown flat
 * (never those of the root of the view itself).
 */
export function viewRootFor(
  tree: BlipTree,
  blipId: string,
  current: string | null,
  maxDepth: number,
  flat: (threadId: string) => boolean = () => false,
): string | null {
  const path = pathTo(tree, blipId);
  /** Whether the thread of `path[i]` is a level in a view rooted on `path[root]` (-1: the whole conversation). */
  const isLevel = (i: number, root: number): boolean => i - 1 === root || !flat(tree.threadOf(path[i]!) ?? "");
  /** The first blip of the path a view does not show, or -1 if it shows them all. */
  const firstHidden = (root: number): number => {
    let depth = 0;
    for (let i = root + 1; i < path.length; i++) {
      if (i > 0 && isLevel(i, root) && ++depth > maxDepth) {
        return i;
      }
    }
    return -1;
  };
  if (current !== null) {
    const at = path.indexOf(current);
    if (at >= 0 && firstHidden(at) < 0) {
      return current;
    }
  }
  let root = -1;
  for (let hidden = firstHidden(root); hidden >= 0 && maxDepth > 0; hidden = firstHidden(root)) {
    // The link to the hidden thread is under its parent blip.
    root = hidden - 1;
  }
  return root < 0 ? null : path[root]!;
}
