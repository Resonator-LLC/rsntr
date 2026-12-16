// The wave panel: shows the wave the route names, or says why it cannot.

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";

import "../styles/wave.css";

import type { OpenWave, WaveClient } from "../../client";
import type { ProfileStore } from "../profiles/profileStore";
import { WaveId } from "../../model/id";
import { ContinueWaveNotice, isRemoteWave } from "./ContinueWave";
import { BackIcon } from "./icons";
import type { PublicMode } from "./publicWave";
import { sharedWaves } from "./sharedWaves";
import { WavePreviews } from "./wavePreviews";
import type { WaveTarget } from "./target";
import { WaveView } from "./WaveView";

export interface WavePanelProps {
  readonly client: WaveClient;
  readonly profiles: ProfileStore;
  /** The wave to show; null shows the empty state. */
  readonly target: WaveTarget | null;
  /**
   * The wave was created by this session a moment ago ("New wave"): start
   * editing its root blip once it is shown.
   */
  readonly startEditing: boolean;
  /** The user asked to leave the wave (the back button of the phone layout). */
  readonly onClose: () => void;
  /**
   * Something a list of waves shows may have changed (read state, title,
   * participants, inbox/archive...). The owner refreshes its list soon.
   */
  readonly onWaveChanged: () => void;
  /** Go to another wave or blip, e.g. after following a wave link. */
  readonly onNavigate: (target: WaveTarget) => void;
  /** The absolute URL of a wave or blip (for "Link to this blip"). */
  readonly linkFor: (target: WaveTarget) => string;
  /** Shown above the conversation of an open wave (a way to another view of it). */
  readonly banner?: ComponentChildren;
  /** Buttons for the wave's toolbar, shown after Link. */
  readonly tools?: ComponentChildren;
}

// The previews of linked waves, kept while the session lasts.
const previews = new WeakMap<WaveClient, WavePreviews>();

function previewsOf(client: WaveClient): WavePreviews {
  let found = previews.get(client);
  if (found === undefined) {
    found = new WavePreviews(async (waveId) => {
      // Answered only for a wave the user may read.
      const answer = await client.search(`id:${waveId}`, 0, 1);
      return answer.digests.find((digest) => digest.waveId === waveId) ?? null;
    });
    previews.set(client, found);
  }
  return found;
}

/** How many waves the wave chooser lists. */
const MAX_WAVES_OFFERED = 8;

type Status =
  | { readonly kind: "none" }
  | { readonly kind: "loading"; readonly wave: OpenWave }
  | { readonly kind: "open"; readonly wave: OpenWave }
  | { readonly kind: "closed" }
  | { readonly kind: "failed"; readonly message: string; readonly notAuthorized: boolean };

function statusOf(wave: OpenWave): Status {
  switch (wave.state) {
    case "open":
      return { kind: "open", wave };
    case "failed": {
      const error = wave.live.error;
      return {
        kind: "failed",
        message: error?.message ?? "The wave stopped working.",
        notAuthorized: error?.notAuthorized ?? false,
      };
    }
    case "closed":
      return { kind: "closed" };
    default:
      return { kind: "loading", wave };
  }
}

export function WavePanel(props: WavePanelProps) {
  const { client, target } = props;
  const waveId = target?.waveId ?? null;
  const [status, setStatus] = useState<Status>({ kind: "none" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (waveId === null) {
      setStatus({ kind: "none" });
      return;
    }
    // The wave may be shown elsewhere too (the planner): the count is shared.
    const waves = sharedWaves(client);
    let wave: OpenWave;
    try {
      wave = waves.attach(waveId);
    } catch (error) {
      setStatus({
        kind: "failed",
        message: error instanceof Error ? error.message : String(error),
        notAuthorized: false,
      });
      return;
    }
    const update = (): void => setStatus(statusOf(wave));
    update();
    const offs = [
      wave.events.on("opened", update),
      wave.events.on("failed", update),
      wave.events.on("closed", update),
    ];
    return () => {
      offs.forEach((off) => off());
      waves.release(wave);
    };
  }, [client, waveId, attempt]);

  if (status.kind === "open" && waveId !== null) {
    const session = client.session;
    const address = client.address;
    const localDomain = session?.domain ?? address?.domain() ?? null;
    let waveDomain = "";
    try {
      waveDomain = WaveId.deserialise(waveId).domain;
    } catch {
      // Not a wave id: nothing to ask about.
    }
    // Person mode federates: a wave of another person may lose its host.
    const notice =
      session?.device !== undefined && session.federation === true && isRemoteWave(waveDomain, localDomain) ? (
        <ContinueWaveNotice
          key={waveId}
          api={client.api.person}
          waveId={waveId}
          onContinued={(newWave) => {
            props.onWaveChanged();
            props.onNavigate({ waveId: newWave, waveletId: null, blipId: null });
          }}
        />
      ) : null;
    return (
      <WaveView
        key={`${waveId}#${attempt}`}
        wave={status.wave}
        profiles={props.profiles}
        waveletId={target?.waveletId ?? null}
        blipId={target?.blipId ?? null}
        startEditing={props.startEditing}
        viewer={address?.address ?? null}
        localDomain={session?.domain ?? address?.domain() ?? null}
        directory={
          // Device mode: the people one knows instead of the server's accounts.
          session?.device !== undefined
            ? (query) => client.api.contacts(query)
            : (query) => client.api.directory(query)
        }
        {...(session?.federation === true ? { probe: (address: string) => client.api.probe(address) } : {})}
        attachmentService={client.api.attachments}
        apps={{
          open: (request, handlers) => client.openApp(request, handlers),
          event: (request) => client.appEvent(request),
          media: (request) => client.appMedia(request),
          rtc: (request) => client.appRtc(request),
        }}
        idSeed={session?.idSeed ?? null}
        onClose={props.onClose}
        onWaveChanged={props.onWaveChanged}
        onNavigate={props.onNavigate}
        linkFor={props.linkFor}
        {...(session?.reactions === true
          ? {
              setReaction: (waveletId: string, blipId: string, emoji: string, on: boolean) =>
                client.api.setReaction(waveId, waveletId, blipId, emoji, on),
            }
          : {})}
        {...(session?.publicWaves === true
          ? {
              publicWaves: {
                get: () => client.api.publicState(waveId),
                set: (mode: PublicMode) => client.api.setPublicState(waveId, mode),
              },
            }
          : {})}
        moveMessage={(request) => client.api.moveMessage(request)}
        borrowWave={async (id) => {
          // Counted: the wave may be shown elsewhere while it is read.
          const waves = sharedWaves(client);
          const wave = await waves.open(id);
          return { wave, release: () => waves.release(wave) };
        }}
        previews={previewsOf(client)}
        searchWaves={async (query) =>
          (await client.search(query.trim() === "" ? "in:inbox" : query, 0, MAX_WAVES_OFFERED)).digests
        }
        // A device's own address means nothing to others.
        shortLinks={session?.device === undefined}
        tools={props.tools}
        notice={
          props.banner !== undefined && props.banner !== null ? (
            <>
              {props.banner}
              {notice}
            </>
          ) : (
            notice
          )
        }
      />
    );
  }

  if (status.kind === "none" || waveId === null) {
    return (
      <section class="wave-panel wave-panel-empty" aria-label="Wave">
        <div class="wave-state">
          <p class="wave-state-title">No wave selected</p>
          <p>Select a wave from the list to read it, or start a new wave.</p>
        </div>
      </section>
    );
  }

  let body;
  if (status.kind === "loading") {
    body = (
      <div class="wave-state" role="status">
        <span class="wave-spinner" aria-hidden="true" />
        <p>Loading…</p>
      </div>
    );
  } else if (status.kind === "failed") {
    body = (
      <div class="wave-state" role="alert">
        <p class="wave-state-title">{status.notAuthorized ? "No access" : "The wave could not be shown"}</p>
        <p>
          {status.notAuthorized
            ? "You no longer have access to this wave."
            : status.message}
        </p>
        {status.notAuthorized ? null : (
          <button type="button" class="btn" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        )}
      </div>
    );
  } else {
    body = (
      <div class="wave-state" role="status">
        <p class="wave-state-title">Wave closed</p>
        <p>This wave is no longer open.</p>
        <button type="button" class="btn" onClick={() => setAttempt((n) => n + 1)}>
          Open again
        </button>
      </div>
    );
  }
  return (
    <section class="wave-panel" aria-label="Wave">
      <header class="wave-header">
        <button type="button" class="icon-btn wave-back" aria-label="Back to the list of waves" onClick={props.onClose}>
          <BackIcon />
        </button>
        <h2 class="wave-title wave-title-empty">Wave</h2>
      </header>
      {body}
    </section>
  );
}
