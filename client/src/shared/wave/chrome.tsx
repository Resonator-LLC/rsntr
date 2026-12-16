// The parts of the wave panel around the conversation: participants bar,
// toolbars, tags bar, the blip menu and the dialogs.
//
// Wording and behaviour follow the Apache Wave web client where it has the
// feature (`ParticipantController`, `MenuController`, `ViewToolbar`,
// `BlipLinkPopupWidget`, `AttachmentPopupWidget` and their message
// bundles, Apache License 2.0).

import { sha256 } from "../../model/version";
import type { ComponentChildren } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";

import type { DirectoryEntry, ProbeResult } from "../../net/http";
import { Avatar } from "../profiles/Avatar";
import { baseFileName } from "./attachments";
import { type WaveUi, WaveUiContext } from "./context";
import { AppLog } from "../waveapps/AppLog";
import { ConfirmDialog, Dialog } from "./Dialog";
import { WaveLinkDialog } from "./WaveLinkDialog";
import {
  ChevronIcon,
  FoldAllIcon,
  UnfoldAllIcon,
  ArchiveIcon,
  AttachIcon,
  CheckAllIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  DoneIcon,
  DownIcon,
  EditIcon,
  InboxIcon,
  InlineReplyIcon,
  LinkIcon,
  MoveIcon,
  PasteIcon,
  PlusIcon,
  ReactIcon,
  ReplyIcon,
  UnreadIcon,
  UpIcon,
} from "./icons";
import { MuteIcon, RestoreIcon, TrashIcon } from "../icons";
import { parseParticipantInput } from "./participants";
import {
  describePublicPlaces,
  type PublicMode,
  type PublicState,
  type PublicWavesUi,
} from "./publicWave";
import { describePending, pendingThread } from "./pendingThread";
import { EmojiPicker } from "../emoji/EmojiPicker";
import { Popup } from "./Popup";
import { ROOT_THREAD } from "./traversal";
import { editorToolbar } from "./viewFactory";
import { formatBytes } from "../editor/render";
import { pasteAsFiles } from "../editor/paste";

function useUi(): WaveUi {
  const ui = useContext(WaveUiContext);
  if (ui === null) {
    throw new Error("wave panel component used outside a wave");
  }
  return ui;
}

// ---- participants ----

/** The domain of `address` if it is not this server's; null otherwise or if unknown. */
export function remoteDomain(localDomain: string | null, address: string): string | null {
  const at = address.lastIndexOf("@");
  if (localDomain === null || at === -1) {
    return null;
  }
  const domain = address.slice(at + 1);
  return domain !== "" && domain !== localDomain ? domain : null;
}

/** A domain short enough for a badge: its first label, at most 8 characters. */
export function shortDomain(domain: string): string {
  const label = domain.split(".")[0] ?? domain;
  return label.length > 8 ? `${label.slice(0, 6)}…` : label;
}

export function ParticipantsBar() {
  const ui = useUi();
  const participants = ui.store.participants.value;
  const publicPlaces = ui.publicPlaces.value;
  return (
    <div class="wave-participants" role="group" aria-label="Participants">
      <ul class="wave-participant-list">
        {participants.map((address) => {
          const profile = ui.profiles.get(address);
          const remote = remoteDomain(ui.localDomain, address);
          return (
            <li key={address}>
              <button
                type="button"
                class={remote !== null ? "wave-participant wave-participant-remote" : "wave-participant"}
                aria-label={`${profile.name} (${address})`}
                title={remote !== null ? `${profile.name} (${address}, on another server)` : undefined}
                aria-haspopup="dialog"
                data-participant={address}
                onClick={(event) => {
                  const anchor = event.currentTarget as HTMLElement;
                  ui.participantCard.value =
                    ui.participantCard.peek()?.address === address ? null : { address, anchor };
                }}
              >
                <Avatar profiles={ui.profiles} address={address} size="lg" decorative />
                {remote !== null ? (
                  <span class="wave-participant-domain" aria-hidden="true">
                    {shortDomain(remote)}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        class="icon-btn wave-add-participant"
        aria-label="Share: add people, copy the link, make it public"
        title="Share"
        aria-haspopup="dialog"
        onClick={() => {
          ui.dialog.value = { kind: "share" };
        }}
      >
        <PlusIcon />
      </button>
      {publicPlaces.length > 0 ? (
        <button
          type="button"
          class="wave-public-mark"
          title={describePublicPlaces(publicPlaces)}
          aria-label={`Public. ${describePublicPlaces(publicPlaces)}`}
          aria-haspopup="dialog"
          onClick={() => {
            ui.dialog.value = { kind: "share" };
          }}
        >
          Public
        </button>
      ) : null}
    </div>
  );
}

/** The profile popup of a participant, with "Remove" (`handleParticipantClicked`). */
export function ParticipantCard() {
  const ui = useUi();
  const card = ui.participantCard.value;
  if (card === null) {
    return null;
  }
  const profile = ui.profiles.get(card.address);
  const close = (): void => {
    ui.participantCard.value = null;
  };
  return (
    <Popup anchor={card.anchor} onClose={close} role="dialog" label={`Participant ${profile.name}`}>
      <div class="wave-card-body">
        <Avatar profiles={ui.profiles} address={card.address} size="lg" decorative />
        <div class="wave-card-text">
          <div class="wave-card-name">{profile.name}</div>
          <div class="wave-card-address">{card.address}</div>
        </div>
      </div>
      <div class="wave-card-actions">
        <button
          type="button"
          class="btn"
          onClick={() => {
            close();
            if (card.address === ui.viewer) {
              ui.dialog.value = { kind: "removeSelf", address: card.address };
            } else {
              ui.store.removeParticipant(card.address);
            }
          }}
        >
          Remove
        </button>
      </div>
    </Popup>
  );
}

/** How long typing must pause before the directory is asked again. */
const SUGGEST_DELAY_MS = 150;

/** What is known of a remote address being added. */
export type ProbeState = ProbeResult | "checking" | "failed";

/** The full address of another domain typed in, if federation is on and it is not in the wave yet. */
export function remoteCandidate(ui: WaveUi, term: string, participants: readonly string[]): string | null {
  if (ui.probe === null || !/^[^@\s,]+@[^@\s,]+$/.test(term)) {
    return null;
  }
  const address = term.toLowerCase();
  if (remoteDomain(ui.localDomain, address) === null || participants.includes(address)) {
    return null;
  }
  return address;
}

export function probeStateName(state: ProbeState): string {
  if (state === "checking" || state === "failed") {
    return state;
  }
  if (!state.allowed) {
    return "not-allowed";
  }
  if (!state.reachable) {
    return "unreachable";
  }
  return state.exists === false ? "unknown-address" : "reachable";
}

export function describeProbe(state: ProbeState, domain: string): string {
  switch (probeStateName(state)) {
    case "checking":
      return `Checking ${domain}…`;
    case "failed":
      return "Cannot check right now";
    case "not-allowed":
      return `Not allowed: this server does not federate with ${domain}`;
    case "unreachable":
      return `${domain} is unreachable right now; it gets the wave once it is back`;
    case "unknown-address":
      return `${domain} does not know this address`;
    default:
      return `Reachable on ${domain}`;
  }
}

/** A link to copy: the address, a Copy button and what came of it. */
function CopyRow({ id, url }: { id: string; url: string }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const copy = (): void => {
    const done = (ok: boolean): void => setCopied(ok ? "yes" : "failed");
    const fallback = (): void => {
      inputRef.current?.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      done(ok);
    };
    if (navigator.clipboard?.writeText !== undefined) {
      navigator.clipboard.writeText(url).then(() => done(true), fallback);
    } else {
      fallback();
    }
  };
  return (
    <>
      <div class="wave-link-row">
        <input
          id={id}
          ref={inputRef}
          class="input"
          type="text"
          readOnly
          value={url}
          onFocus={(event) => (event.currentTarget as HTMLInputElement).select()}
        />
        <button type="button" class="btn" data-action="copy" onClick={copy}>
          <CopyIcon />
          Copy
        </button>
      </div>
      <div class="wave-link-status" role="status">
        {copied === "yes" ? "Copied" : copied === "failed" ? "Could not copy; select the text and copy it" : ""}
      </div>
    </>
  );
}

const PUBLIC_CHOICES: readonly { readonly mode: PublicMode; readonly label: string; readonly hint: string }[] = [
  { mode: "off", label: "Off", hint: "Only the participants read this wave." },
  { mode: "link", label: "Anyone with the link", hint: "Whoever has the address reads it. Nothing lists it." },
  {
    mode: "indexed",
    label: "Search engines and AI too",
    hint: "As with the link, and search engines and language models may find and keep it.",
  },
];

/** Whether anyone can read the wave, and the choice of it (`publicWave.ts`). */
function PublicSection({ publicWaves }: { publicWaves: PublicWavesUi }) {
  const [state, setState] = useState<PublicState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The choice waiting for a yes: making a private wave public. */
  const [asked, setAsked] = useState<PublicMode | null>(null);
  /** The choice being sent: shown as chosen until the server answers. */
  const [sent, setSent] = useState<PublicMode | null>(null);
  useEffect(() => {
    let current = true;
    publicWaves.get().then(
      (found) => {
        if (current) {
          setState(found);
        }
      },
      () => {
        if (current) {
          setError("Could not ask the server whether this wave is public.");
        }
      },
    );
    return () => {
      current = false;
    };
  }, [publicWaves]);
  const save = (mode: PublicMode): void => {
    setAsked(null);
    setSent(mode);
    setSaving(true);
    setError(null);
    publicWaves.set(mode).then(
      (next) => {
        setState(next);
        setSent(null);
        setSaving(false);
      },
      (cause: unknown) => {
        setSent(null);
        setSaving(false);
        setError(cause instanceof Error && cause.message !== "" ? cause.message : "The server did not take the change.");
      },
    );
  };
  const choose = (mode: PublicMode): void => {
    if (state === null || saving || mode === state.mode) {
      return;
    }
    // Out of private is asked once more; back, and between the public ones, is not.
    if (state.mode === "off") {
      setAsked(mode);
    } else {
      save(mode);
    }
  };
  const url = state !== null && typeof location !== "undefined" ? `${location.origin}${state.path}` : "";
  return (
    <fieldset class="wave-public" data-mode={state?.mode ?? "unknown"} disabled={state === null || saving}>
      <legend>Public</legend>
      {PUBLIC_CHOICES.filter((choice) => choice.mode !== "indexed" || state?.indexing === true).map((choice) => (
        <label key={choice.mode} class="wave-public-choice">
          <input
            type="radio"
            name="wave-public-mode"
            value={choice.mode}
            checked={(asked ?? sent ?? state?.mode) === choice.mode}
            onChange={() => choose(choice.mode)}
          />
          <span>
            <span class="wave-public-label">{choice.label}</span>
            <span class="wave-public-hint">{choice.hint}</span>
          </span>
        </label>
      ))}
      {asked !== null ? (
        <div class="wave-public-confirm" role="alertdialog" aria-label="Make this wave public?">
          <p>
            Anyone will read every message of this wave, with the names of its participants (not their addresses) and
            its files. Private replies stay private. Everyone in the wave sees that it is public.
          </p>
          <div class="wave-public-confirm-actions">
            <button type="button" class="btn" data-action="public-cancel" onClick={() => setAsked(null)}>
              Keep it private
            </button>
            <button type="button" class="btn btn-primary" data-action="public-confirm" onClick={() => save(asked)}>
              Make it public
            </button>
          </div>
        </div>
      ) : null}
      {state !== null && state.mode !== "off" ? (
        <div class="field wave-public-link">
          <label for="wave-public-input">The public address, read only for whoever opens it:</label>
          <CopyRow id="wave-public-input" url={url} />
        </div>
      ) : null}
      {error !== null ? (
        <div class="field-error" role="alert">
          {error}
        </div>
      ) : null}
    </fieldset>
  );
}

/**
 * Sharing a wave: adding people, the link for them, and whether anyone
 * can read it. Opened by the "+" of the participants.
 */
function ShareDialog({ onClose }: { onClose: () => void }) {
  const ui = useUi();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<readonly DirectoryEntry[]>([]);
  const participants = ui.store.participants.value;
  // What is being typed now: the text after the last comma.
  const term = (value.split(",").pop() ?? "").trim();
  useEffect(() => {
    const directory = ui.directory;
    if (directory === null) {
      return;
    }
    let current = true;
    const timer = setTimeout(
      () => {
        directory(term).then(
          (entries) => {
            if (current) {
              setFound(entries);
            }
          },
          () => {
            if (current) {
              setFound([]);
            }
          },
        );
      },
      term === "" ? 0 : SUGGEST_DELAY_MS,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [ui.directory, term]);
  const suggestions = found.filter((entry) => !participants.includes(entry.address));
  // With federation, a full address of another domain: probed and offered.
  const remoteAddress = remoteCandidate(ui, term, participants);
  const [probed, setProbed] = useState<{ readonly address: string; readonly result: ProbeState } | null>(null);
  useEffect(() => {
    const probe = ui.probe;
    if (probe === null || remoteAddress === null) {
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      setProbed({ address: remoteAddress, result: "checking" });
      probe(remoteAddress).then(
        (result) => {
          if (current) {
            setProbed({ address: remoteAddress, result });
          }
        },
        () => {
          if (current) {
            setProbed({ address: remoteAddress, result: "failed" });
          }
        },
      );
    }, SUGGEST_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [ui.probe, remoteAddress]);
  const remoteState: ProbeState = probed !== null && probed.address === remoteAddress ? probed.result : "checking";
  const submit = (event: Event): void => {
    event.preventDefault();
    if (value.trim() === "") {
      onClose();
      return;
    }
    const parsed = parseParticipantInput(ui.localDomain, value);
    if (!parsed.ok) {
      setError(parsed.message);
      return;
    }
    ui.store.addParticipants(parsed.participants.map((p) => p.address));
    onClose();
  };
  // Adds a suggested account at once; the dialog stays open for more.
  const pick = (entry: DirectoryEntry): void => {
    ui.store.addParticipants([entry.address]);
    const typed = value.split(",");
    typed.pop();
    setValue(typed.length > 0 ? `${typed.join(",")}, ` : "");
    setError(null);
  };
  return (
    <Dialog title="Share" onClose={onClose}>
      <form onSubmit={submit}>
        <div class="dialog-body wave-share">
          <div class="field">
            <label for="wave-add-participant-input">Add people: name or address (separate several with commas):</label>
            <input
              id="wave-add-participant-input"
              class="input"
              type="text"
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
              value={value}
              aria-invalid={error !== null}
              aria-describedby={error !== null ? "wave-add-participant-error" : undefined}
              aria-controls={ui.directory !== null && suggestions.length > 0 ? "wave-add-participant-suggestions" : undefined}
              onInput={(event) => {
                setValue((event.currentTarget as HTMLInputElement).value);
                setError(null);
              }}
            />
            {error !== null ? (
              <div id="wave-add-participant-error" class="field-error" role="alert">
                {error}
              </div>
            ) : null}
          </div>
          {remoteAddress !== null ? (
            <div class="suggestions suggestions-remote">
              <div class="suggestions-title" id="wave-add-participant-remote-title">
                On another server
              </div>
              <ul
                id="wave-add-participant-remote"
                class="suggestion-list"
                aria-labelledby="wave-add-participant-remote-title"
              >
                <li>
                  <button
                    type="button"
                    class="suggestion suggestion-remote"
                    data-address={remoteAddress}
                    data-probe={probeStateName(remoteState)}
                    onClick={() => pick({ address: remoteAddress, name: remoteAddress, kind: "human" })}
                  >
                    <Avatar profiles={ui.profiles} address={remoteAddress} size="sm" decorative />
                    <span class="suggestion-text">
                      <span class="suggestion-name">{remoteAddress}</span>
                      <span
                        class="suggestion-remote-status"
                        data-state={probeStateName(remoteState) === "reachable" ? "ok" : "warn"}
                        role="status"
                      >
                        {describeProbe(remoteState, remoteDomain(ui.localDomain, remoteAddress) ?? "")}
                      </span>
                    </span>
                    <span class="suggestion-add" aria-hidden="true">
                      Add
                    </span>
                  </button>
                </li>
              </ul>
            </div>
          ) : null}
          {ui.directory !== null ? (
            <div class="suggestions">
              <div class="suggestions-title" id="wave-add-participant-suggestions-title">
                {term === "" ? "People on this server" : "Matches"}
              </div>
              {suggestions.length === 0 ? (
                <div class="suggestions-empty">
                  {found.length > 0 ? "Everyone listed is already in this wave." : "Nobody found."}
                </div>
              ) : (
                <ul
                  id="wave-add-participant-suggestions"
                  class="suggestion-list"
                  aria-labelledby="wave-add-participant-suggestions-title"
                >
                  {suggestions.map((entry) => (
                    <li key={entry.address}>
                      <button
                        type="button"
                        class="suggestion"
                        data-address={entry.address}
                        onClick={() => pick(entry)}
                      >
                        <Avatar profiles={ui.profiles} address={entry.address} size="sm" decorative />
                        <span class="suggestion-text">
                          <span class="suggestion-name">
                            {entry.name}
                            {entry.kind !== "human" ? (
                              <span class="suggestion-kind">{entry.kind === "agent" ? "AI" : "robot"}</span>
                            ) : null}
                          </span>
                          <span class="suggestion-address">{entry.address}</span>
                        </span>
                        <span class="suggestion-add" aria-hidden="true">
                          Add
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
          <div class="wave-share-people">
            <div class="suggestions-title" id="wave-share-people-title">
              In this wave
            </div>
            <ul class="wave-share-people-list" aria-labelledby="wave-share-people-title">
              {participants.map((address) => (
                <li key={address} data-address={address}>
                  <Avatar profiles={ui.profiles} address={address} size="sm" decorative />
                  <span class="suggestion-text">
                    <span class="suggestion-name">{ui.profiles.get(address).name}</span>
                    <span class="suggestion-address">{address}</span>
                  </span>
                  <button
                    type="button"
                    class="btn"
                    data-action="remove-participant"
                    aria-label={`Remove ${ui.profiles.get(address).name}`}
                    onClick={() => {
                      if (address === ui.viewer) {
                        ui.dialog.value = { kind: "removeSelf", address };
                      } else {
                        ui.store.removeParticipant(address);
                      }
                    }}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div class="field wave-share-link">
            <label for="wave-share-link-input">The link for the participants (they sign in to open it):</label>
            <CopyRow id="wave-share-link-input" url={ui.linkForWave()} />
          </div>
          {ui.publicWaves !== null ? <PublicSection publicWaves={ui.publicWaves} /> : null}
        </div>
        <div class="dialog-actions">
          <button type="button" class="btn" onClick={onClose}>
            Close
          </button>
          <button type="submit" class="btn btn-primary">
            {value.trim() === "" ? "Done" : "Add"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---- tags ----

export function TagsBar() {
  const ui = useUi();
  const tags = ui.store.tags.value;
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const addRef = useRef<HTMLButtonElement>(null);
  const finish = (add: boolean): void => {
    if (add) {
      for (const tag of value.split(",")) {
        ui.store.addTag(tag);
      }
    }
    setValue("");
    setAdding(false);
  };
  return (
    <div class="wave-tags" role="group" aria-label="Tags">
      <span class="wave-tags-label" aria-hidden="true">
        Tags:
      </span>
      <ul class="wave-tag-list">
        {tags.map((tag) => (
          <li key={tag} class="wave-tag">
            <span class="wave-tag-name" title={tag}>{tag}</span>
            <button
              type="button"
              class="wave-tag-remove"
              aria-label={`Remove tag ${tag}`}
              title="Remove tag"
              onClick={() => ui.store.removeTag(tag)}
            >
              <CloseIcon />
            </button>
          </li>
        ))}
      </ul>
      {adding ? (
        <form
          class="wave-tag-form"
          onSubmit={(event) => {
            event.preventDefault();
            finish(true);
            addRef.current?.focus();
          }}
        >
          <input
            class="input wave-tag-input"
            type="text"
            aria-label="New tag"
            placeholder="New tag"
            autocomplete="off"
            value={value}
            ref={(el) => el?.focus()}
            onInput={(event) => setValue((event.currentTarget as HTMLInputElement).value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                finish(false);
              }
            }}
            onBlur={() => finish(value.trim() !== "")}
          />
        </form>
      ) : (
        <button
          ref={addRef}
          type="button"
          class="icon-btn wave-tag-add"
          aria-label="Add tag"
          title="Add tag"
          onClick={() => setAdding(true)}
        >
          <PlusIcon />
        </button>
      )}
    </div>
  );
}

// ---- toolbars ----

/** Fold all is offered from this many messages in the conversation. */
const FOLD_ALL_FROM = 3;

/** The read-mode toolbar (`ViewToolbar`: Recent, Next unread, Previous, Next), plus archive and read state. */
function ViewToolbar({ tools }: { tools?: ComponentChildren }) {
  const ui = useUi();
  const store = ui.store;
  const archived = store.archived.value;
  const followed = store.followed.value;
  const trashed = store.trashed.value;
  const unread = store.threads.get(ROOT_THREAD)?.unread.value ?? 0;
  // Folding all is offered where there is something to gain by it.
  const folds = store.foldCounts();
  const canFoldAll = ui.zoom.value === null && folds.total >= FOLD_ALL_FROM;
  const unfoldAll = folds.folded === folds.total;
  return (
    <div class="wave-toolbar" role="toolbar" aria-label="Wave">
      <button type="button" class="btn btn-ghost wave-tool" onClick={() => store.focusMostRecent()}>
        <ClockIcon />
        <span class="wave-tool-label">Recent</span>
      </button>
      <button type="button" class="btn btn-ghost wave-tool" data-action="next-unread" onClick={() => store.nextUnread()}>
        <UnreadIcon />
        <span class="wave-tool-label">Next unread</span>
        {unread > 0 ? (
          <span class="badge-unread" aria-label={`${unread} unread`}>
            {unread}
          </span>
        ) : null}
      </button>
      <button type="button" class="btn btn-ghost wave-tool" aria-label="Previous" title="Previous" onClick={() => store.moveUp()}>
        <UpIcon />
        <span class="wave-tool-label wave-tool-label-wide">Previous</span>
      </button>
      <button type="button" class="btn btn-ghost wave-tool" aria-label="Next" title="Next" onClick={() => store.moveDown()}>
        <DownIcon />
        <span class="wave-tool-label wave-tool-label-wide">Next</span>
      </button>
      {canFoldAll ? (
        <button
          type="button"
          class="btn btn-ghost wave-tool"
          data-action={unfoldAll ? "unfold-all" : "fold-all"}
          aria-label={unfoldAll ? "Unfold all" : "Fold all"}
          title={unfoldAll ? "Unfold every message" : "Fold every message to one line"}
          onClick={() => store.foldAll(!unfoldAll)}
        >
          {unfoldAll ? <UnfoldAllIcon /> : <FoldAllIcon />}
          <span class="wave-tool-label wave-tool-label-fold">{unfoldAll ? "Unfold all" : "Fold all"}</span>
        </button>
      ) : null}
      <span class="wave-toolbar-gap" />
      <button
        type="button"
        class="btn btn-ghost wave-tool"
        data-action="wave-link"
        title="Copy the link to this wave"
        onClick={() => {
          ui.dialog.value = { kind: "link", blipId: null };
        }}
      >
        <LinkIcon />
        <span class="wave-tool-label wave-tool-label-wide">Link</span>
      </button>
      {tools ?? null}
      {unread > 0 ? (
        <button type="button" class="btn btn-ghost wave-tool" title="Mark the whole wave as read" onClick={() => store.markAllRead()}>
          <CheckAllIcon />
          <span class="wave-tool-label wave-tool-label-wide">Mark read</span>
        </button>
      ) : null}
      <button
        type="button"
        class="btn btn-ghost wave-tool"
        data-action={archived ? "to-inbox" : "to-archive"}
        title={archived ? "Move to the inbox" : "Move to the archive"}
        onClick={() => store.setArchived(!archived)}
      >
        {archived ? <InboxIcon /> : <ArchiveIcon />}
        <span class="wave-tool-label wave-tool-label-wide">{archived ? "To Inbox" : "To Archive"}</span>
      </button>
      <button
        type="button"
        class="btn btn-ghost wave-tool"
        data-action={followed ? "mute" : "unmute"}
        aria-pressed={!followed}
        title={followed ? "Mute: stop following this wave" : "Unmute: follow this wave again"}
        onClick={() => store.setFollowed(!followed)}
      >
        <MuteIcon />
        <span class="wave-tool-label wave-tool-label-wide">{followed ? "Mute" : "Unmute"}</span>
      </button>
      <button
        type="button"
        class="btn btn-ghost wave-tool"
        data-action={trashed ? "restore" : "trash"}
        title={trashed ? "Restore: take this wave out of the trash" : "Move this wave to the trash"}
        onClick={() => store.setTrashed(!trashed)}
      >
        {trashed ? <RestoreIcon /> : <TrashIcon />}
        <span class="wave-tool-label wave-tool-label-wide">{trashed ? "Restore" : "Trash"}</span>
      </button>
    </div>
  );
}

/** While a blip is edited: the editor's toolbar, or a minimal one if the editor has none. */
function EditingToolbar() {
  const ui = useUi();
  const store = ui.store;
  const view = store.editingView.value;
  if (view === null) {
    return <div class="wave-toolbar wave-edit-toolbar" role="toolbar" aria-label="Editing" />;
  }
  // Attachments use the same upload queue as drops. An app is one bundle.
  const chooseFile = (kind: "attachment" | "app"): void => {
    for (const stale of document.querySelectorAll("input.wave-file-input")) {
      stale.remove();
    }
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = kind === "attachment";
    if (kind === "app") {
      input.accept = ".zip,application/zip";
    }
    input.className = "wave-file-input";
    input.hidden = true;
    input.setAttribute("aria-label", kind === "attachment" ? "Files to upload" : "App to upload");
    input.addEventListener("change", () => {
      const files = [...(input.files ?? [])];
      input.remove();
      const [file] = files;
      if (file !== undefined) {
        ui.dialog.value = kind === "attachment" ? { kind, files } : { kind, file };
      }
    });
    input.addEventListener("cancel", () => input.remove());
    document.body.append(input);
    input.click();
  };
  const onInsertAttachment = (): void => chooseFile("attachment");
  const canPaste = typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";
  const onInsertApp = ui.apps !== null && ui.attachments !== null ? (): void => chooseFile("app") : undefined;
  const onInsertInlineReply = (): void => store.inlineReplyAtCaret();
  const onLinkWave =
    ui.searchWaves !== null
      ? (): void => {
          ui.dialog.value = { kind: "waveLink" };
        }
      : undefined;
  const onDone = (): void => store.stopEditing();
  const EditorToolbar = editorToolbar();
  if (EditorToolbar !== null) {
    return (
      <div class="wave-edit-toolbar">
        <EditorToolbar
          view={view}
          onInsertAttachment={onInsertAttachment}
          {...(canPaste ? { onPaste: () => void pasteClipboard(ui) } : {})}
          {...(onInsertApp !== undefined ? { onInsertApp } : {})}
          onInsertInlineReply={onInsertInlineReply}
          {...(onLinkWave !== undefined ? { onLinkWave } : {})}
          onDone={onDone}
        />
      </div>
    );
  }
  // Keeps the caret in the document when a button is pressed.
  const keepSelection = (event: Event): void => event.preventDefault();
  return (
    <div class="wave-toolbar wave-edit-toolbar" role="toolbar" aria-label="Editing" onMouseDown={keepSelection}>
      <button type="button" class="btn btn-ghost wave-tool" data-action="attachment" onClick={onInsertAttachment}>
        <AttachIcon />
        <span class="wave-tool-label">Attachment</span>
      </button>
      {canPaste ? (
        <button
          type="button"
          class="btn btn-ghost wave-tool"
          data-action="paste-clipboard"
          title="Paste what is in the clipboard: text, or an image as an attachment"
          onClick={() => void pasteClipboard(ui)}
        >
          <PasteIcon />
          <span class="wave-tool-label">Paste</span>
        </button>
      ) : null}
      <button type="button" class="btn btn-ghost wave-tool" data-action="inline-reply" onClick={onInsertInlineReply}>
        <InlineReplyIcon />
        <span class="wave-tool-label">Inline reply</span>
      </button>
      <span class="wave-toolbar-gap" />
      <button type="button" class="btn btn-primary wave-tool" data-action="done" onClick={onDone}>
        <DoneIcon />
        <span class="wave-tool-label">Done</span>
      </button>
    </div>
  );
}

/** The toolbar row: the edit toolbar during an edit session, else the view toolbar (`ToolbarSwitcher`). */
export function Toolbar({ tools }: { tools?: ComponentChildren }) {
  const ui = useUi();
  return ui.store.editingId.value !== null ? <EditingToolbar /> : <ViewToolbar tools={tools} />;
}

// ---- blip menu ----

/**
 * The menu of a blip: Reply, Edit or Done, Delete, Link (`MenuController`),
 * and Copy, Move and, while a message is held, Paste as reply.
 */
export function BlipMenu() {
  const ui = useUi();
  const store = ui.store;
  const menu = ui.menu.value;
  if (menu === null) {
    return null;
  }
  const { blipId, anchor } = menu;
  const editing = store.editingId.value === blipId;
  const pending = pendingThread.value;
  const close = (): void => {
    ui.menu.value = null;
  };
  const act = (action: () => void) => (): void => {
    close();
    action();
  };
  return (
    <Popup anchor={anchor} onClose={close} role="menu" label="Message actions">
      {editing ? (
        <button type="button" class="menu-item" role="menuitem" data-action="done" onClick={act(() => store.stopEditing())}>
          <DoneIcon />
          Done
        </button>
      ) : (
        <>
          <button type="button" class="menu-item" role="menuitem" data-action="reply" onClick={act(() => store.reply(blipId))}>
            <ReplyIcon />
            Reply
          </button>
          <button type="button" class="menu-item" role="menuitem" data-action="edit" onClick={act(() => store.startEditing(blipId))}>
            <EditIcon />
            Edit
          </button>
          <button
            type="button"
            class="menu-item menu-item-danger"
            role="menuitem"
            data-action="delete"
            onClick={(event) => {
              close();
              // As the original: no confirmation with the shift key held.
              if (event.shiftKey) {
                store.deleteBlip(blipId);
              } else {
                ui.dialog.value = { kind: "delete", blipId };
              }
            }}
          >
            <DeleteIcon />
            Delete
          </button>
          {ui.zoom.value === null && store.canFold(blipId) ? (
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              data-action="fold"
              onClick={act(() => store.toggleFolded(blipId))}
            >
              <ChevronIcon />
              {store.blips.get(blipId)?.folded.value === true ? "Unfold" : "Fold"}
            </button>
          ) : null}
          <button
            type="button"
            class="menu-item"
            role="menuitem"
            data-action="link"
            onClick={act(() => {
              ui.dialog.value = { kind: "link", blipId };
            })}
          >
            <LinkIcon />
            Link
          </button>
          {ui.reactions.canReact.value ? (
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              data-action="react"
              onClick={act(() => {
                ui.reactionPicker.value = { blipId, anchor };
              })}
            >
              <ReactIcon />
              React
            </button>
          ) : null}
          <button type="button" class="menu-item" role="menuitem" data-action="copy" onClick={act(() => store.holdThread(blipId, "copy"))}>
            <CopyIcon />
            Copy
          </button>
          <button type="button" class="menu-item" role="menuitem" data-action="move" onClick={act(() => store.holdThread(blipId, "move"))}>
            <MoveIcon />
            Move to...
          </button>
          {store.canShift(blipId, "up") ? (
            <button type="button" class="menu-item" role="menuitem" data-action="shift-up" onClick={act(() => store.shift(blipId, "up"))}>
              <UpIcon />
              Move up
            </button>
          ) : null}
          {store.canShift(blipId, "down") ? (
            <button type="button" class="menu-item" role="menuitem" data-action="shift-down" onClick={act(() => store.shift(blipId, "down"))}>
              <DownIcon />
              Move down
            </button>
          ) : null}
          {pending !== null ? (
            <button
              type="button"
              class="menu-item"
              role="menuitem"
              data-action="paste"
              disabled={store.pasting.value}
              onClick={act(() => void store.pasteThread({ replyTo: blipId }))}
            >
              <PasteIcon />
              Paste as reply
            </button>
          ) : null}
        </>
      )}
    </Popup>
  );
}

/** The emoji picker of the message being reacted to. */
export function ReactionPicker() {
  const ui = useUi();
  const picker = ui.reactionPicker.value;
  if (picker === null) {
    return null;
  }
  const { blipId, anchor } = picker;
  return (
    <EmojiPicker
      anchor={anchor}
      onClose={() => {
        ui.reactionPicker.value = null;
      }}
      onPick={(emoji) => {
        // Choosing one the user already reacted with leaves it set.
        if (!ui.reactions.of(blipId).some((r) => r.emoji === emoji && r.mine)) {
          ui.reactions.toggle(blipId, emoji);
        }
      }}
    />
  );
}

/** While a message is held for Copy or Move: what is held, Paste at end, Cancel. */
export function HeldBar() {
  const ui = useUi();
  const pending = pendingThread.value;
  if (pending === null) {
    return null;
  }
  const pasting = ui.store.pasting.value;
  return (
    <div class="notice wave-held" role="status" data-testid="wave-held">
      <span>
        {describePending(pending)}
        {pasting ? "..." : ". Open the menu of a message to paste it as a reply."}
      </span>
      <span class="wave-held-actions">
        <button
          type="button"
          class="btn btn-ghost"
          data-action="paste-end"
          disabled={pasting}
          onClick={() => void ui.store.pasteThread({ atEnd: true })}
        >
          Paste at end
        </button>
        <button
          type="button"
          class="btn btn-ghost"
          data-action="cancel-held"
          disabled={pasting}
          onClick={() => {
            pendingThread.value = null;
          }}
        >
          Cancel
        </button>
      </span>
    </div>
  );
}

// ---- dialogs ----

function LinkDialog({ blipId, onClose }: { blipId: string | null; onClose: () => void }) {
  const ui = useUi();
  const url = blipId === null ? ui.linkForWave() : ui.linkForBlip(blipId);
  const inputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<"no" | "yes" | "failed">("no");
  const copy = (): void => {
    const done = (ok: boolean): void => setCopied(ok ? "yes" : "failed");
    const fallback = (): void => {
      inputRef.current?.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      done(ok);
    };
    if (navigator.clipboard?.writeText !== undefined) {
      navigator.clipboard.writeText(url).then(() => done(true), fallback);
    } else {
      fallback();
    }
  };
  // The link to a wave is asked for to be pasted: it is copied at once.
  useEffect(() => {
    if (blipId === null && navigator.clipboard?.writeText !== undefined) {
      navigator.clipboard.writeText(url).then(
        () => setCopied("yes"),
        () => {},
      );
    }
  }, []);
  return (
    <Dialog title={blipId === null ? "Link to this wave" : "Link to this blip"} onClose={onClose}>
      <div class="dialog-body">
        <div class="field">
          <label for="wave-link-input">
            {blipId === null
              ? "Paste this link into a message, or anywhere on the web"
              : "Use this reference to link to this blip from the web"}
          </label>
          <div class="wave-link-row">
            <input
              id="wave-link-input"
              ref={inputRef}
              class="input"
              type="text"
              readOnly
              value={url}
              onFocus={(event) => (event.currentTarget as HTMLInputElement).select()}
            />
            <button type="button" class="btn" data-action="copy" onClick={copy}>
              <CopyIcon />
              Copy
            </button>
          </div>
          <div class="wave-link-status" role="status">
            {copied === "yes" ? "Copied" : copied === "failed" ? "Could not copy; select the text and copy it" : ""}
          </div>
        </div>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn btn-primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

/**
 * The upload of chosen, pasted or dropped files (after `AttachmentPopupWidget`,
 * without its form): uploads them one after another, inserts each at the
 * caret and closes; stays open only to say which of them failed and why.
 */
function AttachmentDialog({ files, onClose }: { files: readonly File[]; onClose: () => void }) {
  const ui = useUi();
  const [current, setCurrent] = useState(0);
  const [errors, setErrors] = useState<readonly string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    const attachments = ui.attachments;
    const view = ui.store.editingView.peek();
    if (attachments === null || view === null) {
      setErrors(["Error! The message is no longer being edited."]);
      return;
    }
    void (async () => {
      const failed: string[] = [];
      for (const [index, file] of files.entries()) {
        if (cancelled) {
          return;
        }
        setCurrent(index);
        const attachmentId = ui.newAttachmentId();
        try {
          await attachments.upload(attachmentId, file, file.name);
        } catch (failure) {
          if (failure instanceof Error && (failure as { status?: number }).status === 413) {
            failed.push(`"${file.name}" (${formatBytes(file.size)}) is too large to attach here.`);
          } else {
            const detail = failure instanceof Error && failure.message !== "" ? `: ${failure.message}` : "";
            failed.push(`Error! The upload of "${file.name}" failed${detail}`);
          }
          continue;
        }
        if (cancelled) {
          return;
        }
        // The session may have ended or moved on while the file went up.
        if (ui.store.editingView.peek() !== view) {
          failed.push("The file was uploaded, but the message is no longer being edited.");
          break;
        }
        view.exec({ type: "insertAttachment", attachmentId, caption: baseFileName(file.name) });
      }
      if (cancelled) {
        return;
      }
      if (failed.length === 0) {
        onClose();
      } else {
        setErrors(failed);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const file = files[current];
  return (
    <Dialog title="Upload attachment" onClose={onClose}>
      <div class="dialog-body">
        {errors === null ? (
          <div class="wave-upload-status" role="status">
            <span class="wave-spinner" aria-hidden="true" />
            Uploading {files.length > 1 ? `${current + 1} of ${files.length}: ` : ""}
            {file !== undefined ? baseFileName(file.name) : ""}...
          </div>
        ) : (
          <div class="notice notice-error" role="alert">
            {errors.map((error) => (
              <div key={error}>{error}</div>
            ))}
          </div>
        )}
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onClose}>
          {errors === null ? "Cancel" : "Close"}
        </button>
      </div>
    </Dialog>
  );
}

/** Something to tell the user, with a button to close it. */
function NoteDialog({ title, text, onClose }: { title: string; text: string; onClose: () => void }) {
  return (
    <Dialog title={title} onClose={onClose}>
      <div class="dialog-body">
        <div class="notice" role="alert">
          {text}
        </div>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}

/** The file name of a pasted image without one: `pasted-image.png`. */
function pastedName(type: string): string {
  const ext = /^image\/([a-z0-9]+)/.exec(type)?.[1] ?? "png";
  return `pasted-image.${ext === "jpeg" ? "jpg" : ext}`;
}

/**
 * The "Paste" button: what the system clipboard holds goes into the message
 * being edited, images as attachments and text as a paste of it. (Browsers
 * give copied files to a paste by key only, not to this.)
 */
async function pasteClipboard(ui: WaveUi): Promise<void> {
  const view = ui.store.editingView.peek();
  if (view === null) {
    return;
  }
  const note = (text: string): void => {
    ui.dialog.value = { kind: "note", title: "Paste", text };
  };
  let items: ClipboardItems;
  try {
    items = await navigator.clipboard.read();
  } catch {
    note("The clipboard could not be read. Allow it for this site, or paste with the keyboard.");
    return;
  }
  const files: File[] = [];
  let html = "";
  let text = "";
  for (const item of items) {
    const image = item.types.find((type) => type.startsWith("image/"));
    if (image !== undefined) {
      files.push(new File([await item.getType(image)], pastedName(image), { type: image }));
    }
    if (html === "" && item.types.includes("text/html")) {
      html = await (await item.getType("text/html")).text();
    }
    if (text === "" && item.types.includes("text/plain")) {
      text = await (await item.getType("text/plain")).text();
    }
  }
  if (ui.store.editingView.peek() !== view) {
    return;
  }
  if (ui.attachments !== null && pasteAsFiles(files.length, html)) {
    ui.dialog.value = { kind: "attachment", files };
  } else if (html !== "" || text !== "") {
    view.exec({ type: "paste", html, text });
  } else {
    note("There is nothing in the clipboard that can be pasted here.");
  }
}

/** A random gadget id: 12 bytes, base64url. */
function newGadgetId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `app-${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Inserts a wave app: uploads its bundle (a zip) as an attachment, inserts
 * a gadget naming it and its hash at the caret, and allows it for the user
 * who inserted it.
 */
function InsertAppDialog({ file, onClose }: { file: File; onClose: () => void }) {
  const ui = useUi();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const attachments = ui.attachments;
    const apps = ui.apps;
    const view = ui.store.editingView.peek();
    if (attachments === null || apps === null || view === null) {
      setError("Error! The message is no longer being edited.");
      return;
    }
    const attachmentId = ui.newAttachmentId();
    void (async () => {
      try {
        // Hashed here, not with crypto.subtle, which plain-http pages lack.
        const app = `sha256:${hex(sha256(new Uint8Array(await file.arrayBuffer())))}`;
        await attachments.upload(attachmentId, file, file.name);
        if (ui.store.editingView.peek() !== view) {
          setError("The app was uploaded, but the message is no longer being edited.");
          return;
        }
        const gadgetId = newGadgetId();
        apps.allow(gadgetId, app);
        view.exec({ type: "insertApp", gadgetId, app, bundle: attachmentId });
        onClose();
      } catch (failure) {
        if (failure instanceof Error && (failure as { status?: number }).status === 413) {
          setError(`"${file.name}" (${formatBytes(file.size)}) is too large to upload here.`);
          return;
        }
        const detail = failure instanceof Error && failure.message !== "" ? `: ${failure.message}` : "";
        setError(`Error! The upload failed${detail}`);
      }
    })();
  }, []);
  return (
    <Dialog title="Insert app" onClose={onClose}>
      <div class="dialog-body">
        {error === null ? (
          <div class="wave-upload-status" role="status">
            <span class="wave-spinner" aria-hidden="true" />
            Uploading {baseFileName(file.name)}...
          </div>
        ) : (
          <div class="notice notice-error" role="alert">
            {error}
          </div>
        )}
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={onClose}>
          {error === null ? "Cancel" : "Close"}
        </button>
      </div>
    </Dialog>
  );
}

export function Dialogs() {
  const ui = useUi();
  const dialog = ui.dialog.value;
  if (dialog === null) {
    return null;
  }
  const close = (): void => {
    if (ui.dialog.peek() === dialog) {
      ui.dialog.value = null;
    }
  };
  switch (dialog.kind) {
    case "delete":
      return ui.store.deletesWave(dialog.blipId) ? (
        <ConfirmDialog
          title="Delete wave"
          message="This is the last message. Deleting it deletes the wave for everyone on it."
          confirm="Delete"
          danger
          onConfirm={() => ui.store.deleteBlip(dialog.blipId)}
          onClose={close}
        />
      ) : (
        <ConfirmDialog
          title="Delete message"
          message="Please confirm the deletion of this message"
          confirm="Delete"
          danger
          onConfirm={() => ui.store.deleteBlip(dialog.blipId)}
          onClose={close}
        />
      );
    case "removeSelf":
      return (
        <ConfirmDialog
          title="Leave this wave"
          message="Remove yourself from this wave? You will no longer be able to open it."
          confirm="Remove"
          danger
          onConfirm={() => ui.store.removeParticipant(dialog.address)}
          onClose={close}
        />
      );
    case "link":
      return <LinkDialog blipId={dialog.blipId} onClose={close} />;
    case "waveLink":
      return <WaveLinkDialog onClose={close} />;
    case "share":
      return <ShareDialog onClose={close} />;
    case "attachment":
      return <AttachmentDialog files={dialog.files} onClose={close} />;
    case "note":
      return <NoteDialog title={dialog.title} text={dialog.text} onClose={close} />;
    case "app":
      return <InsertAppDialog file={dialog.file} onClose={close} />;
    case "appLog":
      return <AppLog wave={ui.store.wave} gadgetId={dialog.gadgetId} name={dialog.name} onClose={close} />;
  }
}
