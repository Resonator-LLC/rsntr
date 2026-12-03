// The notes tree. Any item can hold others (there are no folders as a kind
// of their own): an item names the one it sits under, and has a place among
// its siblings.
import { idTime, type Item, type Role } from "./item";

export interface Node {
  item: Item;
  children: Node[];
}

// the place of an item among its siblings: the one it was given by hand,
// or, never moved, newest first
export const place = (item: Item) => item.order ?? -idTime(item.id);

// the item an item sits under, as far as that makes sense: a parent that is
// gone, or that sits under the item itself, is no parent
export function parentOf(byId: Map<string, Item>, item: Item): Item | undefined {
  const parent = item.parent ? byId.get(item.parent) : undefined;
  if (!parent || parent.id === item.id) return undefined;
  const seen = new Set([item.id]);
  for (let up: Item | undefined = parent; up; up = up.parent ? byId.get(up.parent) : undefined) {
    if (seen.has(up.id)) return undefined;
    seen.add(up.id);
  }
  return parent;
}

// the note that is the home of a kind of items: the oldest with that role
export function homeOf(items: Item[], role: Role): Item | undefined {
  return items.filter((i) => i.role === role).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
}

// a dated item with no parent has no place of its own in the tree
export const adrift = (byId: Map<string, Item>, item: Item) =>
  !!item.start && !parentOf(byId, item);

// roots are the items with no date and no parent; under an item come all its
// children, dated or not (a note can hold its events). a dated item with no
// parent sits under the "Scheduled" note, so everything is somewhere
export function buildTree(items: Item[]): Node[] {
  const live = items;
  const byId = new Map(live.map((i) => [i.id, i]));
  const nodes = new Map(live.map((i) => [i.id, { item: i, children: [] } as Node]));
  const scheduled = homeOf(live, "scheduled");
  const roots: Node[] = [];
  for (const item of live) {
    const parent = parentOf(byId, item);
    if (parent) nodes.get(parent.id)!.children.push(nodes.get(item.id)!);
    else if (!item.start || item === scheduled) roots.push(nodes.get(item.id)!);
    else if (scheduled) nodes.get(scheduled.id)!.children.push(nodes.get(item.id)!);
  }
  const sort = (list: Node[]) => {
    list.sort((a, b) => place(a.item) - place(b.item) || (a.item.id < b.item.id ? 1 : -1));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}

// an item cannot go under itself or under something that sits under it
export function canMove(items: Item[], id: string, under: string | undefined): boolean {
  if (!under) return true;
  if (under === id) return false;
  const byId = new Map(items.map((i) => [i.id, i]));
  const seen = new Set<string>();
  for (
    let up = byId.get(under);
    up && !seen.has(up.id);
    up = up.parent ? byId.get(up.parent) : undefined
  ) {
    if (up.id === id) return false;
    seen.add(up.id);
  }
  return true;
}

// a place between two neighbours, either of which may be missing (an end)
export function placeBetween(before: number | undefined, after: number | undefined): number {
  if (before !== undefined && after !== undefined) return (before + after) / 2;
  if (after !== undefined) return after - 1024;
  if (before !== undefined) return before + 1024;
  return 0;
}

export interface Row {
  node: Node;
  depth: number;
  // for drawing the tree's lines: the last among its siblings, and for each
  // level above it whether that branch goes on below this row
  last: boolean;
  lines: boolean[];
}

// every node in the order it is shown, with how deep it sits
export function flatten(
  nodes: Node[],
  open: (id: string) => boolean,
  depth = 0,
  out: Row[] = [],
  lines: boolean[] = [],
): Row[] {
  nodes.forEach((node, i) => {
    const last = i === nodes.length - 1;
    out.push({ node, depth, last, lines });
    if (node.children.length > 0 && open(node.item.id))
      flatten(node.children, open, depth + 1, out, depth === 0 ? [] : [...lines, !last]);
  });
  return out;
}

// the items under a parent (or at the top), in their order
export function siblings(items: Item[], parent: string | undefined): Item[] {
  const roots = buildTree(items);
  if (!parent) return roots.map((n) => n.item);
  const find = (nodes: Node[]): Node | undefined => {
    for (const n of nodes) {
      if (n.item.id === parent) return n;
      const deeper = find(n.children);
      if (deeper) return deeper;
    }
    return undefined;
  };
  // a dated item with no parent is not in the tree, its children still are its own
  const node =
    find(roots) ??
    find(
      items
        .filter((i) => i.start && !i.parent)
        .map((i) => ({ item: i, children: buildUnder(items, i.id) })),
    );
  return (node?.children ?? buildUnder(items, parent)).map((n) => n.item);
}

function buildUnder(items: Item[], parent: string): Node[] {
  return items
    .filter((i) => i.parent === parent)
    .sort((a, b) => place(a) - place(b) || (a.id < b.id ? 1 : -1))
    .map((item) => ({ item, children: [] }));
}
