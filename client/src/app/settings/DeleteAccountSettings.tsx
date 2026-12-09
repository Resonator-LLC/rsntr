// Deleting the account, in Settings under "You": asked twice, once by
// the button and once by the password. The server deletes the person's
// waves as "Delete forever" does, then the account; the page then loads
// again, signed out.

import { useState } from "preact/hooks";

import { passwordProblem } from "./PasswordSettings";

/** What the form needs of the server (`WaveHttpApi`). */
export interface DeleteAccountApi {
  deleteAccount(password: string): Promise<void>;
}

export interface DeleteAccountProps {
  readonly api: DeleteAccountApi;
  readonly address: string;
  /** After the account is gone; by default the page loads again. */
  readonly onDeleted?: () => void;
}

export function DeleteAccountSettings({ api, address, onDeleted }: DeleteAccountProps) {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const close = (): void => {
    setOpen(false);
    setPassword("");
    setProblem(null);
  };

  const submit = async (): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await api.deleteAccount(password);
      (onDeleted ?? (() => window.location.reload()))();
    } catch (failure) {
      setProblem(passwordProblem(failure, "The account could not be deleted. Please try again."));
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div class="settings-row" data-part="delete-account">
        <div class="settings-row-main">
          <span>Delete account</span>
          <span class="settings-row-sub">Removes {address} and your waves for good.</span>
        </div>
        <button type="button" class="btn btn-danger" data-action="delete-account" onClick={() => setOpen(true)}>
          Delete account
        </button>
      </div>
    );
  }
  return (
    <form
      class="settings-form"
      data-part="delete-account"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p class="settings-help">
        This deletes the account {address} and cannot be undone. Waves that only you are on are deleted with their
        files. You leave the waves you share with others; what you wrote in them stays with those people. Your settings,
        reminders, calendar and inbox addresses and access tokens are deleted.
      </p>
      {/* For password managers: which account the password belongs to. */}
      <input class="visually-hidden" type="text" name="username" autocomplete="username" value={address} readOnly tabIndex={-1} aria-hidden="true" />
      <label class="field">
        <span>Your password, to confirm</span>
        <input
          class="input"
          type="password"
          name="delete-password"
          autocomplete="current-password"
          required
          value={password}
          onInput={(event) => setPassword(event.currentTarget.value)}
        />
      </label>
      {problem !== null ? (
        <p class="notice notice-error" role="alert" data-testid="delete-account-problem">
          {problem}
        </p>
      ) : null}
      <div class="settings-actions">
        <button type="submit" class="btn btn-danger" data-action="confirm-delete-account" disabled={busy || password === ""}>
          {busy ? "Deleting…" : "Delete my account for good"}
        </button>
        <button type="button" class="btn" data-action="cancel-delete-account" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
