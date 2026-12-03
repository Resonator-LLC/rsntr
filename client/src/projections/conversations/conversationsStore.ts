// The state of the Conversations projection that is not in the route:
// the wave "New wave" just made, and when the list must search again.
// Made when the projection is shown and disposed when it goes.

import { type Signal, batch, effect, signal } from "@preact/signals";

import type { AppServices } from "../../app/services";
import { holdTyping } from "../../app/typeAhead";

export class ConversationsStore {
  /** The wave "New wave" made, while it is the one shown. */
  readonly newWaveId: Signal<string | null> = signal<string | null>(null);
  readonly creatingWave: Signal<boolean> = signal(false);
  /** Passed to the search panel; see `SearchPanelProps.refreshToken`. */
  readonly refreshToken: Signal<number> = signal(0);

  private readonly stop: () => void;

  constructor(private readonly services: AppServices) {
    // Another wave, or none: the new wave is new no more.
    this.stop = effect(() => {
      const shown = services.nav.route.value.wave?.waveId ?? null;
      if (shown !== this.newWaveId.peek()) {
        this.newWaveId.value = null;
      }
    });
  }

  dispose(): void {
    this.stop();
  }

  /**
   * "New Wave": a wave with the creator as its only participant and an
   * empty root blip, shown at once and edited (`WebClient.openWave` with
   * `isNewWave`).
   */
  newWave = async (): Promise<void> => {
    const { client, session, shell, nav } = this.services;
    if (this.creatingWave.value) {
      return;
    }
    this.creatingWave.value = true;
    shell.report(null);
    const dropTyping = holdTyping();
    try {
      const { wave } = await client.createWave();
      if (session.phase.value !== "signedIn") {
        dropTyping();
        return;
      }
      const waveId = wave.waveId.serialise();
      batch(() => {
        nav.openWave(waveId);
        this.newWaveId.value = waveId;
      });
      // The original searches again half a second after creating a wave.
      this.waveChanged();
    } catch {
      dropTyping();
      if (session.phase.value === "signedIn") {
        shell.report(
          session.connection.value === "connected"
            ? "The wave could not be created. Please try again."
            : "The wave could not be created while offline. Try again when the connection is back.",
        );
      }
    } finally {
      this.creatingWave.value = false;
    }
  };

  /** Something the search panel shows may have changed. */
  waveChanged = (): void => {
    this.refreshToken.value++;
  };
}
