// One count of who uses which open wave, for the whole application.
//
// A `WaveClient` keeps one `OpenWave` per wave and `close()` closes it for
// everyone. The wave panel, the planner and its item editor may all show
// the same wave, so each takes it here and gives it back here; the wave is
// closed after the last one gave it back, and after its last changes went
// out.
//
// The object has the shape of the planner's `WaveHolder`
// (`planner/sync/waves.ts`): `open`, `create`, `release`.

import type { OpenWave, WaveClient } from "../../client";

type Client = Pick<WaveClient, "attachWave" | "createWave">;

export class SharedWaves {
  private readonly holds = new WeakMap<OpenWave, { count: number }>();

  constructor(private readonly client: Client) {}

  private take(wave: OpenWave): OpenWave {
    const hold = this.holds.get(wave) ?? { count: 0 };
    hold.count++;
    this.holds.set(wave, hold);
    return wave;
  }

  /**
   * The wave, opening or open, at once: its wavelets may arrive later
   * (`wave.whenOpened()`). Throws when nobody is signed in.
   */
  attach(waveId: string): OpenWave {
    return this.take(this.client.attachWave(waveId));
  }

  /** The wave with its wavelets arrived. Rejects, holding nothing, if it cannot be opened. */
  async open(waveId: string): Promise<OpenWave> {
    const wave = this.attach(waveId);
    try {
      await wave.whenOpened();
    } catch (error) {
      this.release(wave);
      throw error;
    }
    return wave;
  }

  /** A new wave with a root conversation and an empty first blip. */
  async create(): Promise<OpenWave> {
    return this.take((await this.client.createWave()).wave);
  }

  /** How many hold the wave now. */
  uses(wave: OpenWave): number {
    return this.holds.get(wave)?.count ?? 0;
  }

  /** One release for every `attach`, `open` or `create`. */
  release(wave: OpenWave): void {
    const hold = this.holds.get(wave);
    if (hold === undefined || hold.count === 0 || --hold.count > 0) {
      return;
    }
    const close = (): void => {
      // Taken again while the last changes went out: it stays open.
      if (hold.count === 0) {
        wave.close();
      }
    };
    if (wave.state === "open" && !wave.unsavedState.saved) {
      // Nothing is sent after closing: let the last changes go out first.
      wave.whenSaved().then(close, close);
    } else {
      close();
    }
  }
}

const shared = new WeakMap<object, SharedWaves>();

/** The one holder of a client. Everything that shows waves of it uses this. */
export function sharedWaves(client: Client): SharedWaves {
  let found = shared.get(client);
  if (found === undefined) {
    found = new SharedWaves(client);
    shared.set(client, found);
  }
  return found;
}
