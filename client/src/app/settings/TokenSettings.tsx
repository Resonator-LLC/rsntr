// The account's access tokens in Settings: what each may do, when it was
// made and last used, and a button that ends it. A token is what a
// program signs in with in place of the password, such as the computer
// that mounts the folders of Files. Its value is never shown here.

import { useEffect, useState } from "preact/hooks";

import type { AccessToken, TokensService } from "../../net/http";

const SCOPE_TEXT: Record<string, string> = {
  read: "read",
  write: "change",
  sql: "run queries",
};

/** What a token may do, in words. */
export function scopesText(scopes: readonly string[]): string {
  const words = scopes.map((scope) => SCOPE_TEXT[scope] ?? scope);
  return words.length === 0 ? "May do nothing" : `May ${words.join(", ")}`;
}

const day = (ms: number): string => new Date(ms).toLocaleDateString();

/** When a token was made and used, and when it ends. */
export function timesText(token: AccessToken, now: number): string {
  const parts = [`Made ${day(token.createdAt)}`];
  parts.push(token.lastUsedAt === null ? "never used" : `last used ${day(token.lastUsedAt)}`);
  if (token.expiresAt !== null) {
    parts.push(token.expiresAt <= now ? "expired" : `ends ${day(token.expiresAt)}`);
  }
  return parts.join(", ");
}

/** What mounting the folders of Files needs; given where the server has the mount on. */
export interface MountInfo {
  /** The WebDAV address. */
  readonly url: string;
  /** The account's address: the user name. */
  readonly user: string;
  /** Makes an access token that may only read, and returns it. */
  readonly makePassword: () => Promise<string>;
}

/** The mount of Files: its address, the user name, and a password made for it. */
function MountSettings({ mount, onMade }: { readonly mount: MountInfo; readonly onMade: () => void }) {
  const [password, setPassword] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const make = (): void => {
    setSaid("");
    mount.makePassword().then(
      (made) => {
        setPassword(made);
        onMade();
      },
      () => setSaid("The password could not be made."),
    );
  };
  const copy = (): void => {
    if (password === null) return;
    const failed = (): void => setSaid("Select the password and copy it.");
    if (navigator.clipboard?.writeText !== undefined) {
      navigator.clipboard.writeText(password).then(() => setSaid("Copied."), failed);
    } else {
      failed();
    }
  };
  return (
    <div class="settings-part" data-part="mount" data-testid="mount">
      <div class="settings-row">
        <div class="settings-row-main">
          <span>Mount your files</span>
          <span class="settings-row-sub">
            Address: <code data-mount="url">{mount.url}</code>
          </span>
          <span class="settings-row-sub">
            User name: <code data-mount="user">{mount.user}</code>
          </span>
          {password !== null ? (
            <span class="settings-row-sub">
              Password: <code data-mount="password">{password}</code>
            </span>
          ) : null}
        </div>
        <div class="settings-row-actions">
          {password === null ? (
            <button type="button" class="btn" data-action="mount-password" onClick={make}>
              Make a password
            </button>
          ) : (
            <button type="button" class="btn" data-action="mount-copy" onClick={copy}>
              Copy
            </button>
          )}
        </div>
      </div>
      <p class="settings-help">
        Your folders of Files open as a network drive on your computer, read-only, over WebDAV.
      </p>
      <p class="settings-help" role="status" data-testid="mount-said">
        {said}
      </p>
      <p class="settings-help">
        {password === null
          ? "The password is made for the mount alone: it can read your files and nothing else. It is not your own password."
          : "Keep it now: it is shown this once. It is listed below as Files mount, where it can be revoked."}{" "}
        macOS: Finder, Go, Connect to Server. Windows: Map network drive. Linux: the file manager's "Connect to
        server", with davs:// in place of https://.
      </p>
    </div>
  );
}

export function TokenSettings({
  api,
  mount,
  now = Date.now,
}: {
  readonly api: TokensService;
  readonly mount?: MountInfo;
  readonly now?: () => number;
}) {
  const [tokens, setTokens] = useState<readonly AccessToken[] | null>(null);
  const [said, setSaid] = useState("");
  const [confirming, setConfirming] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (): Promise<void> =>
    api.list().then(
      (list) => setTokens(list),
      () => setSaid("The access tokens could not be read."),
    );
  useEffect(() => {
    void load();
  }, [api]);

  const revoke = (token: AccessToken): void => {
    setBusy(true);
    setSaid("");
    api
      .revoke(token.id)
      .then(
        () => setSaid(`${token.name || "The token"} was revoked.`),
        () => setSaid(`${token.name || "The token"} could not be revoked.`),
      )
      .then(load)
      .finally(() => {
        setBusy(false);
        setConfirming(null);
      });
  };

  return (
    <>
      {mount !== undefined ? <MountSettings mount={mount} onMade={() => void load()} /> : null}
      <div class="settings-part" data-part="tokens">
        <div class="settings-row">
          <div class="settings-row-main">
            <span>Access tokens</span>
          </div>
        </div>
        <p class="settings-help">
          A program signs in with an access token in place of your password, such as a computer that mounts your files.
          Revoke one and whatever uses it is kept out at once.
        </p>
        {tokens !== null && tokens.length === 0 ? (
          <p class="settings-help" data-testid="tokens-none">
            There are none.
          </p>
        ) : null}
        {tokens !== null && tokens.length > 0 ? (
          <div class="settings-list" role="list" aria-label="Access tokens">
            {tokens.map((token) => (
              <div class="settings-row" role="listitem" key={token.id} data-token={token.id}>
                <div class="settings-row-main">
                  <span>{token.name || "(no name)"}</span>
                  <span class="settings-row-sub">
                    {scopesText(token.scopes)}. {timesText(token, now())}.
                  </span>
                </div>
                <div class="settings-row-actions">
                  {confirming === token.id ? (
                    <>
                      <button
                        type="button"
                        class="btn btn-danger"
                        data-action="token-revoke-yes"
                        disabled={busy}
                        onClick={() => revoke(token)}
                      >
                        Revoke
                      </button>
                      <button type="button" class="btn btn-ghost" disabled={busy} onClick={() => setConfirming(null)}>
                        Keep
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      class="btn"
                      data-action="token-revoke"
                      aria-label={`Revoke ${token.name || "the token"}`}
                      disabled={busy}
                      onClick={() => setConfirming(token.id)}
                    >
                      Revoke
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        ) : null}
        <p class="settings-help" role="status" data-testid="tokens-said">
          {said}
        </p>
      </div>
    </>
  );
}
