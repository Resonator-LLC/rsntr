// What a link to a wave names. Shared by the router (`app/route.ts`) and
// the wave panel, so neither depends on the other.

/** A wave, and optionally one wavelet and one blip of it. */
export interface WaveTarget {
  /** Serialised wave id: `example.com/w+abc`. */
  readonly waveId: string;
  /** Serialised wavelet id (`example.com/conv+root`), if one is named. */
  readonly waveletId: string | null;
  /** The blip to focus (a deep link), or null. */
  readonly blipId: string | null;
}

/** The target that names a whole wave. */
export function waveTarget(waveId: string): WaveTarget {
  return { waveId, waveletId: null, blipId: null };
}

export function sameTarget(a: WaveTarget | null, b: WaveTarget | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.waveId === b.waveId && a.waveletId === b.waveletId && a.blipId === b.blipId;
}
