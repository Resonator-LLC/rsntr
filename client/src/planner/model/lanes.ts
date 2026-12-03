// Things on one day's hours, side by side where they overlap: each gets a
// lane, and the number of lanes its group of overlapping things needs.
export interface Block {
  id: string;
  // minutes of the day
  from: number;
  to: number;
}

export interface Placed extends Block {
  lane: number;
  lanes: number;
}

export function lanes(blocks: Block[]): Placed[] {
  const sorted = [...blocks].sort((a, b) => a.from - b.from || b.to - a.to);
  const out: Placed[] = [];
  let group: Placed[] = [];
  let ends: number[] = [];
  let groupEnd = -1;
  const flush = () => {
    for (const p of group) p.lanes = ends.length;
    out.push(...group);
    group = [];
    ends = [];
  };
  for (const b of sorted) {
    if (group.length && b.from >= groupEnd) flush();
    let lane = ends.findIndex((end) => end <= b.from);
    if (lane < 0) lane = ends.length;
    ends[lane] = b.to;
    groupEnd = Math.max(groupEnd, b.to);
    group.push({ ...b, lane, lanes: 1 });
  }
  flush();
  return out;
}
