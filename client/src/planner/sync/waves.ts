// Who opens and closes waves for the planner. A `WaveClient` keeps one
// `OpenWave` per wave and `close()` closes it for everyone, so two parts of
// the app that show the same wave must agree on when it is closed. The
// planner asks for waves through this interface; the app can hand in a
// holder it shares with its other views.
import type { OpenWave, WaveClient } from "../../client";

export interface WaveHolder {
  // the wave, open, with its wavelets arrived
  open(waveId: string): Promise<OpenWave>;
  // a new wave with a root conversation and an empty first blip
  create(): Promise<OpenWave>;
  // one release for every open() or create()
  release(wave: OpenWave): void;
}

// The holder used when none is given. It counts the planner's own uses and
// closes a wave after the last one, but only a wave the planner opened: one
// that was open already belongs to whoever opened it and is left open.
//
// What it cannot know: that another part of the app took a wave the planner
// opened and still wants it, or closed one the planner still uses. The
// planner opens a wave again when it is closed under it.
export function ownWaves(client: WaveClient): WaveHolder {
  const held = new Map<OpenWave, { uses: number; ours: boolean }>();
  const take = (wave: OpenWave, ours: boolean) => {
    const entry = held.get(wave) ?? { uses: 0, ours };
    entry.uses++;
    held.set(wave, entry);
    return wave;
  };
  // waves being opened here right now
  const opening = new Set<string>();
  return {
    async open(waveId) {
      const open = client.wave(waveId);
      if (open) {
        const ours = opening.has(waveId);
        await open.whenOpened();
        return take(open, ours);
      }
      opening.add(waveId);
      try {
        return take(await client.openWave(waveId), true);
      } finally {
        opening.delete(waveId);
      }
    },
    async create() {
      return take((await client.createWave()).wave, true);
    },
    release(wave) {
      const entry = held.get(wave);
      if (!entry) return;
      if (--entry.uses > 0) return;
      held.delete(wave);
      if (entry.ours) wave.close();
    },
  };
}
