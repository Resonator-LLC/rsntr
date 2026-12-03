// What the Notes tree shows and where a moved note lands. Pure.
import { changedAt, matches, tree, type Item } from "../../planner";

/** One line of the tree, as it is drawn. */
export interface NoteRow {
  readonly item: Item;
  readonly depth: number;
  /** The last among its siblings: its elbow ends half way. */
  readonly last: boolean;
  /** For each level above it: does that branch go on below this row. */
  readonly lines: readonly boolean[];
  /** How many notes sit right under it, shown or folded. */
  readonly kids: number;
  /** The note it sits under in the tree, or undefined at the top. */
  readonly parent: string | undefined;
  /** Its place among its siblings, from 1, and how many they are. */
  readonly pos: number;
  readonly size: number;
}

/** The whole tree, without what sits under a folded note. */
export function noteRows(items: readonly Item[], closed: ReadonlySet<string>): NoteRow[] {
  const roots = tree.buildTree([...items]);
  const parents = new Map<string, string>();
  const place = new Map<string, { pos: number; size: number }>();
  const walk = (nodes: tree.Node[], parent: string | undefined): void => {
    nodes.forEach((node, i) => {
      if (parent !== undefined) parents.set(node.item.id, parent);
      place.set(node.item.id, { pos: i + 1, size: nodes.length });
      walk(node.children, node.item.id);
    });
  };
  walk(roots, undefined);
  return tree
    .flatten(roots, (id) => !closed.has(id))
    .map((row) => ({
      item: row.node.item,
      depth: row.depth,
      last: row.last,
      lines: row.lines,
      kids: row.node.children.length,
      parent: parents.get(row.node.item.id),
      pos: place.get(row.node.item.id)!.pos,
      size: place.get(row.node.item.id)!.size,
    }));
}

/** With filter words: everything that matches, flat, last changed first. */
export function foundNotes(items: readonly Item[], words: string): Item[] {
  return items.filter((item) => matches(item, words)).sort((a, b) => changedAt(b) - changedAt(a));
}

/** Where a note goes: under `parent` (undefined: the top), at `index` among the others there. */
export interface Move {
  readonly parent: string | undefined;
  readonly index: number;
}

export type Zone = "before" | "inside" | "after";

/** The part of a row a pointer is over, by how far down the row it is (0 to 1). */
export const zoneAt = (fraction: number): Zone => (fraction < 0.28 ? "before" : fraction > 0.72 ? "after" : "inside");

// the note an item sits under as the tree draws it: a dated item with no
// parent of its own sits under "Scheduled"
function treeParent(items: readonly Item[], id: string): string | undefined {
  const find = (nodes: tree.Node[], parent: string | undefined): string | undefined | null => {
    for (const node of nodes) {
      if (node.item.id === id) return parent;
      const deeper = find(node.children, node.item.id);
      if (deeper !== null) return deeper;
    }
    return null;
  };
  return find(tree.buildTree([...items]), undefined) ?? undefined;
}

// the others under a parent, without the one that moves
const others = (items: readonly Item[], parent: string | undefined, moved: string): Item[] =>
  tree.siblings([...items], parent).filter((item) => item.id !== moved);

/** Dropping `moved` before, into or after `target`. Null where it cannot go. */
export function dropMove(items: readonly Item[], moved: string, target: string, zone: Zone): Move | null {
  return lands(items, moved, dropTo(items, moved, target, zone));
}

/** Dropping `moved` on the drop zone of the top level. */
export const topMove = (items: readonly Item[], moved: string): Move | null =>
  lands(items, moved, { parent: undefined, index: 0 });

// a dated item can not sit at the top: there it would show under "Scheduled"
function lands(items: readonly Item[], moved: string, move: Move | null): Move | null {
  if (move === null || move.parent !== undefined) return move;
  return items.find((i) => i.id === moved)?.start ? null : move;
}

function dropTo(items: readonly Item[], moved: string, target: string, zone: Zone): Move | null {
  if (moved === target || !items.some((i) => i.id === target)) return null;
  if (zone === "inside") {
    if (!tree.canMove([...items], moved, target)) return null;
    return { parent: target, index: 0 };
  }
  const parent = treeParent(items, target);
  if (!tree.canMove([...items], moved, parent)) return null;
  const at = others(items, parent, moved).findIndex((i) => i.id === target);
  return { parent, index: zone === "before" ? at : at + 1 };
}

/** The moves of the keyboard: one up or down among its siblings, under the one above, out of its parent. */
export type Step = "up" | "down" | "in" | "out";

export function stepMove(items: readonly Item[], id: string, step: Step): Move | null {
  return lands(items, id, stepTo(items, id, step));
}

function stepTo(items: readonly Item[], id: string, step: Step): Move | null {
  const parent = treeParent(items, id);
  const around = tree.siblings([...items], parent);
  const at = around.findIndex((i) => i.id === id);
  if (at < 0) return null;
  switch (step) {
    case "up":
      return at === 0 ? null : { parent, index: at - 1 };
    case "down":
      return at === around.length - 1 ? null : { parent, index: at + 1 };
    case "in": {
      const above = around[at - 1];
      if (above === undefined) return null;
      return { parent: above.id, index: tree.siblings([...items], above.id).length };
    }
    case "out": {
      if (parent === undefined) return null;
      const up = treeParent(items, parent);
      const at2 = others(items, up, id).findIndex((i) => i.id === parent);
      return { parent: up, index: at2 + 1 };
    }
  }
}
