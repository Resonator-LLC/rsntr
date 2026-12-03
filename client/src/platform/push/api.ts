// The Web Push routes of the server (`/push/web/*`, docs/web-push.md).
// Used by the page (`pushStore.ts`) and by the service worker.

import { type Requester, RequestError, answerObject, expectOk } from "../request";

/** The kinds of push a browser can ask for. */
export const PUSH_KINDS = ["message", "added", "reminder"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

/** A subscription as the server lists it. The keys are never returned. */
export interface PushSubscriptionInfo {
  readonly id: number;
  readonly endpoint: string;
  readonly label: string;
  readonly kinds: readonly PushKind[];
  readonly createdAt: number;
  readonly lastSuccessAt: number | null;
}

function isKind(value: unknown): value is PushKind {
  return (PUSH_KINDS as readonly unknown[]).includes(value);
}

/** One entry of the list; null if it is malformed. */
export function parseSubscriptionInfo(value: unknown): PushSubscriptionInfo | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const r = value as Record<string, unknown>;
  if (typeof r["id"] !== "number" || typeof r["endpoint"] !== "string") {
    return null;
  }
  return {
    id: r["id"],
    endpoint: r["endpoint"],
    label: typeof r["label"] === "string" ? r["label"] : "",
    kinds: Array.isArray(r["kinds"]) ? (r["kinds"] as unknown[]).filter(isKind) : [],
    createdAt: typeof r["created_at"] === "number" ? r["created_at"] : 0,
    lastSuccessAt: typeof r["last_success_at"] === "number" ? r["last_success_at"] : null,
  };
}

/** What is posted: `PushSubscription.toJSON()` plus the optional fields. */
export interface NewSubscription {
  /** `PushSubscription.toJSON()`. */
  readonly subscription: unknown;
  /** Absent: all kinds. */
  readonly kinds?: readonly PushKind[];
  /** Absent: the server makes one from the user agent. */
  readonly label?: string;
}

export class PushApi {
  constructor(private readonly request: Requester) {}

  /** The server's public key; null when Web Push is off there (404). */
  async key(): Promise<string | null> {
    const answer = await this.request("/push/web/key");
    if (answer.status === 404) {
      return null;
    }
    const key = answerObject(expectOk(answer))["public_key"];
    if (typeof key !== "string" || key === "") {
      throw new RequestError(answer.status, "The server sent no key.");
    }
    return key;
  }

  /** The account's subscriptions, oldest first. */
  async list(): Promise<PushSubscriptionInfo[]> {
    const body = answerObject(expectOk(await this.request("/push/web/subscriptions")));
    const list = Array.isArray(body["subscriptions"]) ? (body["subscriptions"] as unknown[]) : [];
    return list.map(parseSubscriptionInfo).filter((s): s is PushSubscriptionInfo => s !== null);
  }

  /** Stores a subscription, or changes the kinds and label of a stored one. */
  async add(what: NewSubscription): Promise<PushSubscriptionInfo | null> {
    const json = {
      ...(what.subscription as Record<string, unknown>),
      ...(what.kinds !== undefined ? { kinds: what.kinds } : {}),
      ...(what.label !== undefined && what.label !== "" ? { label: what.label } : {}),
    };
    const answer = expectOk(await this.request("/push/web/subscriptions", { method: "POST", json }));
    return parseSubscriptionInfo(answerObject(answer));
  }

  /** Removes one. A subscription that is already gone is fine. */
  async remove(id: number): Promise<void> {
    const answer = await this.request(`/push/web/subscriptions/${id}`, { method: "DELETE" });
    if (answer.status !== 404) {
      expectOk(answer);
    }
  }
}

/** The bytes of base64url text, with or without padding. */
export function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Whether a subscription was made for this server key. Unknown counts as yes. */
export function madeForKey(applicationServerKey: ArrayBuffer | null | undefined, publicKey: string): boolean {
  if (applicationServerKey === null || applicationServerKey === undefined) {
    return true;
  }
  let wanted: Uint8Array;
  try {
    wanted = decodeBase64Url(publicKey);
  } catch {
    return true;
  }
  const have = new Uint8Array(applicationServerKey);
  return have.length === wanted.length && have.every((byte, i) => byte === wanted[i]);
}
