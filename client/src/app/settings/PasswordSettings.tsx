// Changing the password, in Settings under "You": the current password,
// the new one twice. The server ends the account's other sessions; this
// one stays signed in. Access tokens stay as they are.

import { useState } from "preact/hooks";

import { AuthError } from "../../net/errors";

/** What the form needs of the server (`WaveHttpApi`). */
export interface PasswordApi {
  /** Resolves to the number of other sessions that were ended. */
  changePassword(current: string, next: string): Promise<number>;
}

/** What to tell the user about a refused change; `otherwise` when the server gave no words. */
export function passwordProblem(
  failure: unknown,
  otherwise = "The password could not be changed. Please try again.",
): string {
  if (failure instanceof AuthError) {
    const detail = failure.detail;
    if (detail.kind === "rateLimited") {
      const wait = detail.retryAfterSecs;
      return wait === null ? "Too many attempts. Try again later." : `Too many attempts. Try again in ${wait} seconds.`;
    }
    if (detail.kind === "unauthorized") {
      return "You are signed out. Sign in and try again.";
    }
    if (detail.message !== "") {
      return detail.message;
    }
  }
  return otherwise;
}

function ended(count: number): string {
  if (count === 0) {
    return "Your password is changed.";
  }
  return `Your password is changed. You were signed out ${count === 1 ? "in one other place" : `in ${count} other places`}.`;
}

export function PasswordSettings({ api, address }: { readonly api: PasswordApi; readonly address: string }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);

  const close = (): void => {
    setOpen(false);
    setCurrent("");
    setNext("");
    setAgain("");
    setProblem(null);
  };

  const submit = async (): Promise<void> => {
    if (next !== again) {
      setProblem("The two new passwords are not the same.");
      return;
    }
    if (next === current) {
      setProblem("The new password is the same as the current one.");
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const count = await api.changePassword(current, next);
      close();
      setSaid(ended(count));
    } catch (failure) {
      setProblem(passwordProblem(failure));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <div class="settings-row" data-part="password">
        <div class="settings-row-main">
          <span>Password</span>
          {said !== null ? (
            <span class="settings-row-sub" role="status" data-testid="password-said">
              {said}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          class="btn"
          data-action="change-password"
          onClick={() => {
            setSaid(null);
            setOpen(true);
          }}
        >
          Change password
        </button>
      </div>
    );
  }
  return (
    <form
      class="settings-form"
      data-part="password"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {/* For password managers: which account the passwords belong to. */}
      <input class="visually-hidden" type="text" name="username" autocomplete="username" value={address} readOnly tabIndex={-1} aria-hidden="true" />
      <label class="field">
        <span>Current password</span>
        <input
          class="input"
          type="password"
          name="current-password"
          autocomplete="current-password"
          required
          value={current}
          onInput={(event) => setCurrent(event.currentTarget.value)}
        />
      </label>
      <label class="field">
        <span>New password</span>
        <input
          class="input"
          type="password"
          name="new-password"
          autocomplete="new-password"
          required
          value={next}
          onInput={(event) => setNext(event.currentTarget.value)}
        />
      </label>
      <label class="field">
        <span>New password again</span>
        <input
          class="input"
          type="password"
          name="new-password-again"
          autocomplete="new-password"
          required
          value={again}
          onInput={(event) => setAgain(event.currentTarget.value)}
        />
      </label>
      <p class="settings-help">
        Your other browsers and devices are signed out; this one stays signed in. Access tokens keep working: revoke them
        under Integrations if somebody else may have them.
      </p>
      {problem !== null ? (
        <p class="notice notice-error" role="alert" data-testid="password-problem">
          {problem}
        </p>
      ) : null}
      <div class="settings-actions">
        <button type="submit" class="btn btn-primary" data-action="save-password" disabled={busy || current === "" || next === "" || again === ""}>
          {busy ? "Changing…" : "Change password"}
        </button>
        <button type="button" class="btn" data-action="cancel-password" disabled={busy} onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}
