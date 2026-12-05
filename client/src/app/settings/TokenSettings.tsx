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

export function TokenSettings({ api, now = Date.now }: { readonly api: TokensService; readonly now?: () => number }) {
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
    </>
  );
}
