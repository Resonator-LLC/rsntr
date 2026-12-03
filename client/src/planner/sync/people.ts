// The item's people against who is on the wave. An item lists people as
// text; one whose text is a Resonator address is also a participant of the
// wave. Other clients add and remove participants without knowing the list,
// so the two are brought together here. No waves in this file, only the rule.
import type { Person } from "../model/item";

export interface PeopleMerge {
  // the list as it should be now
  list: Person[];
  // addresses to put on the wave and to take off it
  add: string[];
  remove: string[];
}

// list: the item's people as wanted now. wave: the addresses on the wave.
// base: the addresses the list held before this change (for a look with no
// change: the ones it holds). skip: addresses that are on the wave for other
// reasons (the viewer, the one who made it).
//
// - listed and on the wave, or a plain name: stays
// - listed, not on the wave, new to the list: goes on the wave
// - listed, not on the wave, was listed before: someone took them off the
//   wave, so they leave the list
// - on the wave, not listed, was listed before: taken off the list here, so
//   they leave the wave
// - on the wave, never listed: put there by another client, so listed
export function people3(
  list: Person[],
  wave: string[],
  base: string[],
  skip: Set<string>,
): PeopleMerge {
  const on = new Set(wave);
  const was = new Set(base);
  const add: string[] = [];
  const remove: string[] = [];
  const out: Person[] = [];
  const listed = new Set<string>();
  for (const p of list) {
    const a = p.address;
    if (!a || skip.has(a)) {
      out.push(p);
      if (a) listed.add(a);
      continue;
    }
    if (listed.has(a)) continue;
    if (!on.has(a) && was.has(a)) continue;
    if (!on.has(a)) add.push(a);
    out.push(p);
    listed.add(a);
  }
  for (const a of wave) {
    if (listed.has(a) || skip.has(a)) continue;
    if (was.has(a)) remove.push(a);
    else {
      out.push({ text: a, address: a });
      listed.add(a);
    }
  }
  return { list: out, add, remove };
}

export const addressesOf = (list: Person[]) =>
  list.map((p) => p.address).filter((a): a is string => !!a);

// the list as a look at the wave shows it, with nothing changed here
export function seenPeople(list: Person[], wave: string[], skip: Set<string>): Person[] {
  return people3(list, wave, addressesOf(list), skip).list;
}
