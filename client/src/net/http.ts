// The HTTP endpoints of the wave server: session, sign-in, registration,
// snapshots, profiles, locale, and (not yet served) search and attachments.
//
// Follows the client side of `WaveClientServlet` (session), `SnapshotFetcher`,
// `RemoteLocaleService`, `FetchProfilesServiceImpl`, `JsoSearchBuilderImpl`
// and the attachment upload form of Apache Wave, licensed under the Apache
// License, Version 2.0, against the endpoints of the resonator server
// (`crates/resonator-server/src/http`).

import { type WaveId, WaveRef, type WaveletId } from "../model/id";
import {
  AttachmentsResponse,
  DocumentSnapshot,
  type MessageCodec,
  ProfileResponse,
  SearchResponse,
  WaveViewSnapshot,
  WaveletSnapshot,
  parseJson,
} from "../wire";
import { AuthError, HttpError, InvalidResponseError, NetworkError } from "./errors";
import { PersonApi } from "./person";

/** The start of a link that adds a contact (`resonator:contact/<address>`). */
export const CONTACT_LINK_PREFIX = "resonator:contact/";

/** The `device` part of a `/session` body, if it is a device node's. */
function deviceInfo(body: Record<string, unknown>): { device?: DeviceInfo } {
  const device = body["device"];
  if (body["mode"] !== "device" || !isObject(device) || typeof device["account"] !== "string") {
    return {};
  }
  return {
    device: {
      account: device["account"],
      name: typeof device["name"] === "string" ? device["name"] : "",
      key: typeof device["key"] === "string" ? device["key"] : null,
      allowRemote: device["allow_remote"] === true,
    },
  };
}

/** What `GET /session` tells the client. */
export interface SessionInfo {
  /** The wave domain of the server. */
  readonly domain: string;
  /** The signed-in user's address; null if nobody is signed in. */
  readonly address: string | null;
  /** A seed for the client's id generator (`id` on the wire). */
  readonly idSeed: string;
  /**
   * The `host:port` the server names for the WebSocket. It is the server's
   * public address if configured, otherwise its first listen address, which
   * may be a wildcard: prefer {@link socketUrlFromBaseUrl} unless the
   * deployment sets a public address.
   */
  readonly websocketAddress: string;
  readonly registrationEnabled: boolean;
  /**
   * Domains of other servers where one may register instead (shown on the
   * registration screen); absent when the server names none.
   */
  readonly otherServers?: readonly string[];
  /**
   * Whether the server federates with other wave servers: participants of
   * other domains can be added, and attachment ids name this domain.
   */
  readonly federation?: boolean;
  /** Whether the server takes emoji reactions (`setReaction`). */
  readonly reactions?: boolean;
  /**
   * Origins (`https://host[:port]`) besides the server's own that images
   * may come from, such as map tiles. Absent from servers that name none.
   */
  readonly imageHosts?: readonly string[];
  /**
   * Origins the page may connect to for place search (a Nominatim
   * service). Absent or empty: place search is off.
   */
  readonly placeSearchHosts?: readonly string[];
  /**
   * The token for the `ProtocolAuthenticate` frame; null unless the request
   * carried a session cookie.
   */
  readonly socketToken: string | null;
  /**
   * Set when the server is a device node (`mode = "device"`): one account,
   * signed in by the app wrapping it; no registration, no sign-in screen,
   * contacts instead of the directory.
   */
  readonly device?: DeviceInfo;
  /** The server keeps a ledger of balances now (docs/ledger.md). */
  readonly ledger?: boolean;
  /** The server has Web Push (docs/web-push.md). */
  readonly webPush?: boolean;
  /** Accounts can have a calendar address here (docs/reminders.md). */
  readonly calendar?: boolean;
  /** Accounts can have an inbox address here (docs/inbox-address.md). */
  readonly inbox?: boolean;
  /** The server has Files: listing the files of waves (docs/files.md). */
  readonly files?: boolean;
  /** The folders can be mounted over WebDAV at `/dav/` (docs/files.md). */
  readonly webdav?: boolean;
  /**
   * The largest attachment the server takes, in bytes. Absent from a
   * server that does not say; it still refuses a larger one itself (413).
   */
  readonly attachmentMaxSize?: number;
  /** A participant can make a wave readable by anyone (docs/public-waves.md). */
  readonly publicWaves?: boolean;
  /** A public wave can be offered to search engines here. */
  readonly publicIndexing?: boolean;
}

/** What `/session` tells about a device node. */
export interface DeviceInfo {
  /** The device's one account. */
  readonly account: string;
  /** This device's name among its person's devices ("" if unnamed). */
  readonly name: string;
  /** This device's key (52 characters), if it federates. */
  readonly key: string | null;
  /** Whether other machines may sign in (with a password). */
  readonly allowRemote: boolean;
}

/** The result of a sign-in. */
export interface SignInResult {
  readonly address: string;
  readonly domain: string;
}

/** The result of a registration. */
export interface RegisterResult {
  readonly address: string;
  /** The server's confirmation text. */
  readonly message: string;
}

/** What `GET /fetch/<waveref>` returns, by the kind of reference. */
export type FetchResult =
  /** A wave reference: a view holding the root conversation wavelet. */
  | { readonly kind: "wave"; readonly snapshot: WaveViewSnapshot }
  | { readonly kind: "wavelet"; readonly snapshot: WaveletSnapshot }
  | { readonly kind: "document"; readonly snapshot: DocumentSnapshot };

export interface WaveHttpApiOptions {
  /**
   * The server's origin, such as `https://wave.example.com`, without a
   * trailing slash; empty for the page's own origin.
   */
  readonly baseUrl: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /**
   * A personal access token, sent as `Authorization: Bearer`. Without one
   * the session cookie authenticates (`credentials: "include"`).
   */
  readonly bearerToken?: string;
}

/** The signed-in user's own profile (`/profile/me`). */
export interface MyProfile {
  readonly address: string;
  readonly name: string;
  /** Whether the name was set (not derived from the address). */
  readonly customName: boolean;
  /** Absolute URL of the avatar (the initials without a picture). */
  readonly imageUrl: string;
  readonly hasAvatar: boolean;
}

/** A refused profile change, with the server's reason. */
export class ProfileError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProfileError";
  }
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "PUT" | "HEAD" | "DELETE";
  readonly json?: unknown;
  readonly form?: FormData;
  /** Whole percent of the request body sent. The response may still fail. */
  readonly onUploadProgress?: (percent: number) => void;
  /** Sent as it is, with its own content type (an image). */
  readonly blob?: Blob;
}

interface RawResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly url: string;
}

type FailureContext = "signin" | "register" | "data";

const CROSS_SITE_MESSAGE = "Cross-site request rejected";
const REGISTRATION_DISABLED_MESSAGE = "Registration disabled by administrator";
const ACCOUNT_EXISTS_MESSAGE = "Account already exists";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The `message` of a `{"status":"FAILED","message":...}` body, else "". */
function failureMessage(text: string): string {
  const body = tryParse(text);
  return isObject(body) && typeof body["message"] === "string" ? body["message"] : "";
}

function retryAfterSecs(headers: Headers): number | null {
  const value = headers.get("retry-after");
  return value !== null && /^[0-9]+$/.test(value.trim()) ? Number(value.trim()) : null;
}

/** The error for a response that is not the success the request expects. */
function failure(response: RawResponse, context: FailureContext): Error {
  const message = failureMessage(response.text);
  switch (response.status) {
    case 429:
      return new AuthError({
        kind: "rateLimited",
        retryAfterSecs: retryAfterSecs(response.headers),
        message,
      });
    case 401:
      return new AuthError({ kind: "unauthorized", message });
    case 400:
      if (context !== "data") {
        return new AuthError({ kind: "badRequest", message });
      }
      break;
    case 403:
      if (message === CROSS_SITE_MESSAGE) {
        return new AuthError({ kind: "crossSite", message });
      }
      if (context === "signin") {
        return new AuthError({ kind: "invalidCredentials", message });
      }
      if (context === "register") {
        if (message === REGISTRATION_DISABLED_MESSAGE) {
          return new AuthError({ kind: "registrationDisabled", message });
        }
        if (message === ACCOUNT_EXISTS_MESSAGE) {
          return new AuthError({ kind: "accountExists", message });
        }
        return new AuthError({ kind: "failed", message });
      }
      return new AuthError({ kind: "forbidden", message });
    default:
      break;
  }
  return new HttpError(response.status, response.text, response.url);
}

// Browser fetch does not expose upload progress. Keep the same response
// shape so HTTP errors, including attachment size limits, are handled once.
function uploadForm(
  url: string,
  headers: Record<string, string>,
  form: FormData,
  report: (percent: number) => void,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.withCredentials = true;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) report(Math.min(100, Math.floor((loaded / total) * 100)));
    };
    xhr.upload.onload = () => report(100);
    xhr.onload = () => {
      const headers = new Headers();
      const retry = xhr.getResponseHeader("Retry-After");
      if (retry !== null) headers.set("Retry-After", retry);
      resolve({ status: xhr.status, headers, text: xhr.responseText, url });
    };
    xhr.onerror = xhr.onabort = xhr.ontimeout = () => reject(new Error("Upload interrupted"));
    xhr.send(form);
  });
}

/**
 * Requests against one server: adds the base URL, credentials and the
 * bearer token, and turns transport failures into {@link NetworkError}.
 */
export class HttpTransport {
  readonly baseUrl: string;
  private readonly useBrowserUpload: boolean;
  private readonly fetchFunction: typeof fetch;
  private readonly bearerToken: string | undefined;

  constructor(options: WaveHttpApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    const given = options.fetch;
    this.useBrowserUpload = given === undefined && typeof XMLHttpRequest !== "undefined";
    if (given !== undefined) {
      this.fetchFunction = given;
    } else if (typeof globalThis.fetch === "function") {
      // The browser's fetch must be called on the global object.
      this.fetchFunction = (input, init) => globalThis.fetch(input, init);
    } else {
      throw new TypeError("no fetch implementation: pass one in the options");
    }
    this.bearerToken = options.bearerToken;
  }

  /** The absolute URL of a server path that starts with `/`. */
  url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  async request(path: string, options: RequestOptions = {}): Promise<RawResponse> {
    const url = this.url(path);
    const headers: Record<string, string> = { Accept: "application/json" };
    let body: string | FormData | Blob | undefined;
    if (options.blob !== undefined) {
      if (options.blob.type !== "") {
        headers["Content-Type"] = options.blob.type;
      }
      body = options.blob;
    } else if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    } else if (options.form !== undefined) {
      // The multipart content type, with its boundary, is set by the browser.
      body = options.form;
    }
    if (this.bearerToken !== undefined) {
      headers["Authorization"] = `Bearer ${this.bearerToken}`;
    }
    try {
      if (this.useBrowserUpload && options.method === "POST" && options.form && options.onUploadProgress) {
        return await uploadForm(url, headers, options.form, options.onUploadProgress);
      }
      const response = await this.fetchFunction(url, {
        method: options.method ?? "GET",
        credentials: "include",
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, text, url };
    } catch (error) {
      throw new NetworkError(
        `request to ${url} failed${error instanceof Error ? `: ${error.message}` : ""}`,
        error,
      );
    }
  }

  /** A request that must be answered with 200 (or `created`, 201). */
  async expectOk(
    path: string,
    options: RequestOptions = {},
    context: FailureContext = "data",
  ): Promise<RawResponse> {
    const response = await this.request(path, options);
    if (response.status !== 200 && response.status !== 201) {
      throw failure(response, context);
    }
    return response;
  }

  /** A GET answered with a protocol message in its JSON form. */
  async getMessage<T>(path: string, codec: MessageCodec<T>): Promise<T> {
    const response = await this.expectOk(path);
    try {
      return codec.decode(parseJson(response.text));
    } catch (error) {
      throw new InvalidResponseError(response.url, response.text, error);
    }
  }
}

/** A JSON object body, or {@link InvalidResponseError}. */
/** An account listed by the server's directory. */
/** What `GET /federation/probe` found out about a remote address. */
export interface ProbeResult {
  /** Its server answered. */
  readonly reachable: boolean;
  /** This server and that one may federate. */
  readonly allowed: boolean;
  /** Whether the address exists there; null if it did not say. */
  readonly exists: boolean | null;
  readonly message: string | null;
}

export interface DirectoryEntry {
  readonly address: string;
  readonly name: string;
  /** `agent`: a built-in AI agent; `robot`: a registered robot. */
  readonly kind: "human" | "agent" | "robot";
}

function jsonObject(response: RawResponse): Record<string, unknown> {
  const body = tryParse(response.text);
  if (!isObject(body)) {
    throw new InvalidResponseError(response.url, response.text);
  }
  return body;
}

function stringField(
  body: Record<string, unknown>,
  name: string,
  response: RawResponse,
): string {
  const value = body[name];
  if (typeof value !== "string") {
    throw new InvalidResponseError(
      response.url,
      response.text,
      new TypeError(`missing string field "${name}"`),
    );
  }
  return value;
}

/**
 * A search response with why the query found nothing, if the server said
 * (SQL mode errors such as `no such column: x`).
 */
export type SearchAnswer = SearchResponse & { readonly error?: string; readonly generation?: string };

/** The header carrying a search error, percent-encoded UTF-8. */
export const SEARCH_ERROR_HEADER = "x-resonator-search-error";

/** Searches the signed-in user's waves. */
export interface SearchService {
  /** All pages, one total per query. Invalid queries give null. */
  unreadCounts(queries: readonly string[]): Promise<readonly (number | null)[]>;
  /**
   * The digests `index .. index + numResults` of the waves matching
   * `query` (such as `in:inbox`).
   */
  search(query: string, index: number, numResults: number, exclude?: string): Promise<SearchAnswer>;
}

/**
 * {@link SearchService} over `GET /search/?query=&index=&numResults=`, the
 * endpoint of the original `SearchServlet`.
 * The optional exclude query removes its matches before paging.
 */
export class HttpSearchService implements SearchService {
  constructor(private readonly transport: HttpTransport) {}

  async unreadCounts(queries: readonly string[]): Promise<readonly (number | null)[]> {
    const totals: (number | null)[] = [];
    for (let i = 0; i < queries.length; i += 32) {
      const batch = queries.slice(i, i + 32);
      const response = await this.transport.expectOk("/search/unread", { method: "POST", json: { queries: batch } });
      const { counts } = jsonObject(response);
      if (!Array.isArray(counts) || counts.length !== batch.length ||
          counts.some((n) => n !== null && (!Number.isSafeInteger(n) || n < 0))) {
        throw new InvalidResponseError(response.url, response.text, new TypeError("invalid unread counts"));
      }
      totals.push(...counts);
    }
    return totals;
  }

  /** The path and query of a search request. */
  static path(query: string, index: number, numResults: number, exclude?: string): string {
    const path = `/search/?query=${encodeURIComponent(query)}&index=${index}&numResults=${numResults}`;
    return exclude ? `${path}&exclude=${encodeURIComponent(exclude)}` : path;
  }

  async search(query: string, index: number, numResults: number, exclude?: string): Promise<SearchAnswer> {
    const response = await this.transport.expectOk(HttpSearchService.path(query, index, numResults, exclude));
    let message: SearchResponse;
    try {
      message = SearchResponse.decode(parseJson(response.text));
    } catch (error) {
      throw new InvalidResponseError(response.url, response.text, error);
    }
    const generation = response.headers.get("x-resonator-search-generation");
    const answer = generation === null ? message : { ...message, generation };
    const header = response.headers.get(SEARCH_ERROR_HEADER);
    if (header === null) {
      return answer;
    }
    let error = header;
    try {
      error = decodeURIComponent(header);
    } catch {
      // Shown as it came.
    }
    return { ...answer, error };
  }
}

/** Attachment upload, download addresses and metadata. */
export interface AttachmentService {
  /**
   * The address the attachment's content is served at. `waveRef` names the
   * wave it is on (the reference in its URI path form); the server needs it
   * to fetch an attachment of another server.
   */
  attachmentUrl(attachmentId: string, waveRef?: string): string;
  /** The address the attachment's thumbnail is served at. */
  thumbnailUrl(attachmentId: string, waveRef?: string): string;
  /** The metadata of the attachments the user may see. */
  getAttachmentsInfo(attachmentIds: readonly string[], waveRef?: string): Promise<AttachmentsResponse>;
  /**
   * The HTTP status of the attachment's thumbnail: 503 while the server
   * the attachment was uploaded to cannot be reached.
   */
  status(attachmentId: string, waveRef?: string): Promise<number>;
  /**
   * Uploads the content of a new attachment of the wavelet `waveRef`
   * refers to (the reference in its URI path form).
   */
  upload(
    attachmentId: string,
    waveRef: string,
    file: Blob,
    fileName: string,
    onUploadProgress?: (percent: number) => void,
  ): Promise<void>;
}

function waveRefQuery(separator: "?" | "&", waveRef: string | undefined): string {
  return waveRef === undefined ? "" : `${separator}waveRef=${encodeURIComponent(waveRef)}`;
}

/**
 * {@link AttachmentService} over the endpoints of the original
 * `AttachmentServlet` and `AttachmentInfoServlet`: `GET /attachment/<id>`,
 * `GET /thumbnail/<id>`, `GET /attachmentsInfo?attachmentIds=a,b` and a
 * multipart `POST /attachment/<id>` with the form fields `attachmentId` and
 * `waveRef` and the file.
 */
export class HttpAttachmentService implements AttachmentService {
  constructor(private readonly transport: HttpTransport) {}

  attachmentUrl(attachmentId: string, waveRef?: string): string {
    return this.transport.url(`/attachment/${encodeURIComponent(attachmentId)}${waveRefQuery("?", waveRef)}`);
  }

  thumbnailUrl(attachmentId: string, waveRef?: string): string {
    return this.transport.url(`/thumbnail/${encodeURIComponent(attachmentId)}${waveRefQuery("?", waveRef)}`);
  }

  getAttachmentsInfo(attachmentIds: readonly string[], waveRef?: string): Promise<AttachmentsResponse> {
    const ids = attachmentIds.map(encodeURIComponent).join(",");
    return this.transport.getMessage(
      `/attachmentsInfo?attachmentIds=${ids}${waveRefQuery("&", waveRef)}`,
      AttachmentsResponse,
    );
  }

  async status(attachmentId: string, waveRef?: string): Promise<number> {
    const path = `/thumbnail/${encodeURIComponent(attachmentId)}${waveRefQuery("?", waveRef)}`;
    const response = await this.transport.request(path, { method: "HEAD" });
    return response.status;
  }

  async upload(
    attachmentId: string,
    waveRef: string,
    file: Blob,
    fileName: string,
    onUploadProgress?: (percent: number) => void,
  ): Promise<void> {
    const form = new FormData();
    form.append("attachmentId", attachmentId);
    form.append("waveRef", waveRef);
    form.append("uploadFormElement", file, fileName);
    await this.transport.expectOk(`/attachment/${encodeURIComponent(attachmentId)}`, {
      method: "POST",
      form,
      ...(onUploadProgress && { onUploadProgress }),
    });
  }
}

/** A file of a wave: an attachment one of its blips shows. */
export interface WaveFile {
  /** The attachment id. */
  readonly id: string;
  /** The name shown: the caption in the wave, or the name it was uploaded with. */
  readonly name: string;
  readonly mimeType: string;
  /** Bytes. */
  readonly size: number;
  /** When it was uploaded, ms. */
  readonly created: number;
  /** It is a picture with a thumbnail. */
  readonly image: boolean;
}

/** A wave that has files. */
export interface WaveFiles {
  readonly waveId: string;
  readonly title: string;
  /** ms, or -1. */
  readonly lastModified: number;
  readonly files: readonly WaveFile[];
}

/** A page of {@link FilesService.list}. */
export interface FilesPage {
  readonly waves: readonly WaveFiles[];
  /** The index to go on from; null at the end. */
  readonly next: number | null;
}

/** The files of waves; only on servers whose session says `files`. */
export interface FilesService {
  /** The waves a search finds that have files, from the `index`-th wave of the search on. */
  list(query: string, index?: number, numResults?: number): Promise<FilesPage>;
  /** The files of one wave. */
  of(waveId: string): Promise<readonly WaveFile[]>;
  /**
   * Removes an attachment for good. The wave must not show it any more.
   * Resolves also when it was gone already.
   */
  remove(attachmentId: string): Promise<void>;
  /**
   * Makes an access token that may only read, for mounting the folders,
   * and returns it. It is told this once.
   */
  mountToken(): Promise<string>;
}

function waveFile(value: unknown): WaveFile | null {
  if (!isObject(value) || typeof value["id"] !== "string") {
    return null;
  }
  const number = (name: string): number => (typeof value[name] === "number" ? value[name] : 0);
  return {
    id: value["id"],
    name: typeof value["name"] === "string" ? value["name"] : "",
    mimeType: typeof value["mimeType"] === "string" ? value["mimeType"] : "",
    size: number("size"),
    created: number("created"),
    image: value["image"] === true,
  };
}

function waveFileList(value: unknown): WaveFile[] {
  return Array.isArray(value) ? value.map(waveFile).filter((file): file is WaveFile => file !== null) : [];
}

/** {@link FilesService} over `GET /files/list`, `GET /files/of` and `DELETE /attachment/<id>`. */
export class HttpFilesService implements FilesService {
  constructor(private readonly transport: HttpTransport) {}

  async list(query: string, index = 0, numResults = 50): Promise<FilesPage> {
    const response = await this.transport.expectOk(
      `/files/list?query=${encodeURIComponent(query)}&index=${index}&numResults=${numResults}`,
    );
    const body = jsonObject(response);
    const list: unknown[] = Array.isArray(body["waves"]) ? body["waves"] : [];
    const waves: WaveFiles[] = [];
    for (const wave of list) {
      if (isObject(wave) && typeof wave["waveId"] === "string") {
        waves.push({
          waveId: wave["waveId"],
          title: typeof wave["title"] === "string" ? wave["title"] : "",
          lastModified: typeof wave["lastModified"] === "number" ? wave["lastModified"] : -1,
          files: waveFileList(wave["files"]),
        });
      }
    }
    return { waves, next: typeof body["next"] === "number" ? body["next"] : null };
  }

  async of(waveId: string): Promise<readonly WaveFile[]> {
    const response = await this.transport.expectOk(`/files/of?waveId=${encodeURIComponent(waveId)}`);
    return waveFileList(jsonObject(response)["files"]);
  }

  async mountToken(): Promise<string> {
    const response = await this.transport.expectOk("/auth/tokens", {
      method: "POST",
      json: { name: "Files mount", scopes: ["read"] },
    });
    return stringField(jsonObject(response), "token", response);
  }

  async remove(attachmentId: string): Promise<void> {
    const response = await this.transport.request(`/attachment/${encodeURIComponent(attachmentId)}`, {
      method: "DELETE",
    });
    if (response.status !== 204 && response.status !== 404) {
      throw failure(response, "data");
    }
  }
}

/** An access token of the account. Its value is told only when it is made. */
export interface AccessToken {
  readonly id: number;
  readonly name: string;
  /** `read`, `write`, `sql`. */
  readonly scopes: readonly string[];
  /** ms. */
  readonly createdAt: number;
  /** ms; null if it does not expire. */
  readonly expiresAt: number | null;
  /** ms; null if it was never used. */
  readonly lastUsedAt: number | null;
}

/** The access tokens of the signed-in account. */
export interface TokensService {
  list(): Promise<readonly AccessToken[]>;
  /** Ends a token; whatever signs in with it is kept out from then on. */
  revoke(id: number): Promise<void>;
}

/** {@link TokensService} over `GET /auth/tokens` and `DELETE /auth/tokens/<id>`. */
export class HttpTokensService implements TokensService {
  constructor(private readonly transport: HttpTransport) {}

  async list(): Promise<readonly AccessToken[]> {
    const body = jsonObject(await this.transport.expectOk("/auth/tokens"));
    const list: unknown[] = Array.isArray(body["tokens"]) ? body["tokens"] : [];
    const out: AccessToken[] = [];
    const time = (value: unknown): number | null => (typeof value === "number" ? value : null);
    for (const token of list) {
      if (isObject(token) && typeof token["id"] === "number") {
        const scopes: unknown[] = Array.isArray(token["scopes"]) ? token["scopes"] : [];
        out.push({
          id: token["id"],
          name: typeof token["name"] === "string" ? token["name"] : "",
          scopes: scopes.filter((scope): scope is string => typeof scope === "string"),
          createdAt: time(token["created_at"]) ?? 0,
          expiresAt: time(token["expires_at"]),
          lastUsedAt: time(token["last_used_at"]),
        });
      }
    }
    return out;
  }

  async revoke(id: number): Promise<void> {
    const response = await this.transport.request(`/auth/tokens/${id}`, { method: "DELETE" });
    if (response.status >= 300 && response.status !== 404) {
      throw failure(response, "data");
    }
  }
}

export interface MoveRequest {
  source: { wave: string; wavelet: string };
  destination: { wave: string; wavelet: string };
  blip: string;
  action: "up" | "down" | "atEnd" | "replyTo";
  parent?: string;
}

/**
 * The HTTP API of the wave server.
 *
 * Every method rejects with {@link NetworkError} if the request got no
 * response, {@link AuthError} for a refusal the server explains, and
 * {@link HttpError} for any other unexpected status.
 */
export class WaveHttpApi {
  readonly transport: HttpTransport;
  /** Untested against a server; see {@link HttpSearchService}. */
  readonly search: SearchService;
  /** Untested against a server; see {@link HttpAttachmentService}. */
  readonly attachments: AttachmentService;
  /** The files of waves (docs/files.md); only where the session says `files`. */
  readonly files: FilesService;
  readonly tokens: TokensService;
  /** Person mode: devices, pairing, recovery, contacts (device nodes). */
  readonly person: PersonApi;

  constructor(options: WaveHttpApiOptions) {
    this.transport = new HttpTransport(options);
    this.search = new HttpSearchService(this.transport);
    this.attachments = new HttpAttachmentService(this.transport);
    this.files = new HttpFilesService(this.transport);
    this.tokens = new HttpTokensService(this.transport);
    this.person = new PersonApi(this.transport);
  }

  get baseUrl(): string {
    return this.transport.baseUrl;
  }

  /** `GET /session`. Succeeds whether or not somebody is signed in. */
  async getSession(): Promise<SessionInfo> {
    const response = await this.transport.expectOk("/session");
    const body = jsonObject(response);
    const address = body["address"];
    const socketToken = body["socket_token"];
    return {
      domain: stringField(body, "domain", response),
      address: typeof address === "string" ? address : null,
      idSeed: stringField(body, "id", response),
      websocketAddress: stringField(body, "websocket_address", response),
      registrationEnabled: body["registration_enabled"] === true,
      ...otherServers(body["other_servers"]),
      ...(body["federation"] === true ? { federation: true } : {}),
      ...(body["reactions"] === true ? { reactions: true } : {}),
      ...origins("imageHosts", body["image_hosts"]),
      ...origins("placeSearchHosts", body["place_search_hosts"]),
      socketToken: typeof socketToken === "string" ? socketToken : null,
      ...deviceInfo(body),
      ...(body["ledger"] === true ? { ledger: true } : {}),
      ...(body["web_push"] === true ? { webPush: true } : {}),
      ...(body["calendar"] === true ? { calendar: true } : {}),
      ...(body["inbox"] === true ? { inbox: true } : {}),
      ...(body["files"] === true ? { files: true } : {}),
      ...(body["webdav"] === true ? { webdav: true } : {}),
      ...attachmentMaxSize(body["attachment_max_size"]),
      ...(body["public_waves"] === true ? { publicWaves: true } : {}),
      ...(body["public_waves"] === true && body["public_indexing"] === true ? { publicIndexing: true } : {}),
    };
  }

  /**
   * `POST /auth/signin`. On success the response sets the session cookie.
   * Rejects with {@link AuthError}: `invalidCredentials`, `rateLimited`,
   * `badRequest`, `crossSite`.
   */
  async signIn(address: string, password: string): Promise<SignInResult> {
    const response = await this.transport.expectOk(
      "/auth/signin",
      { method: "POST", json: { address, password } },
      "signin",
    );
    const body = jsonObject(response);
    return {
      address: stringField(body, "address", response),
      domain: stringField(body, "domain", response),
    };
  }

  /**
   * `POST /auth/register`. Does not sign in. Rejects with
   * {@link AuthError}: `registrationDisabled`, `accountExists`, `failed`
   * (invalid address or password, with the server's text), `rateLimited`,
   * `badRequest`, `crossSite`.
   */
  async register(address: string, password: string): Promise<RegisterResult> {
    const response = await this.transport.expectOk(
      "/auth/register",
      { method: "POST", json: { address, password } },
      "register",
    );
    const body = jsonObject(response);
    return {
      address: stringField(body, "address", response),
      message: typeof body["message"] === "string" ? body["message"] : "",
    };
  }

  /**
   * `POST /auth/password`: changes the password of the signed-in account,
   * which gives its current one. The account's other sessions end; this
   * one stays. Resolves to how many ended. Rejects with {@link AuthError}:
   * `invalidCredentials` (the current password is wrong, with the server's
   * text), `badRequest` (the new one is not accepted, with the server's
   * text), `rateLimited`, `unauthorized`, `crossSite`.
   */
  async changePassword(current: string, next: string): Promise<number> {
    const response = await this.transport.expectOk(
      "/auth/password",
      { method: "POST", json: { current_password: current, new_password: next } },
      "signin",
    );
    const ended = jsonObject(response)["sessions_ended"];
    return typeof ended === "number" && ended >= 0 ? ended : 0;
  }

  /**
   * `POST /auth/delete`: deletes the signed-in account for good, which
   * gives its password. Its waves go as "Delete forever" does, then the
   * account with every session of it, this one too. Rejects with
   * {@link AuthError}: `invalidCredentials` (the password is wrong, or
   * the account may not be deleted, with the server's text),
   * `rateLimited`, `unauthorized`, `crossSite`.
   */
  async deleteAccount(password: string): Promise<void> {
    await this.transport.expectOk("/auth/delete", { method: "POST", json: { password } }, "signin");
  }

  /**
   * `POST /auth/signout`: ends the session and every connection using it.
   * Succeeds if nobody was signed in.
   */
  async signOut(): Promise<void> {
    await this.transport.expectOk("/auth/signout", { method: "POST" });
  }

  /**
   * `GET /fetch/<waveref>`: a snapshot of a wave's root conversation
   * wavelet (as a view), of a wavelet or of a document, by what the
   * reference names. Rejects with {@link AuthError} `forbidden` for
   * anything the user may not see, including what does not exist, and
   * {@link HttpError} 404 for a reference the server cannot read.
   */
  async fetchWave(ref: WaveRef): Promise<FetchResult> {
    const path = `/fetch/${ref.encodeToUriPathSegment()}`;
    if (ref.documentId !== null) {
      return { kind: "document", snapshot: await this.transport.getMessage(path, DocumentSnapshot) };
    }
    if (ref.waveletId !== null) {
      return { kind: "wavelet", snapshot: await this.transport.getMessage(path, WaveletSnapshot) };
    }
    return { kind: "wave", snapshot: await this.transport.getMessage(path, WaveViewSnapshot) };
  }

  /** {@link WaveHttpApi.fetchWave} for a wave: its root conversation wavelet. */
  fetchWaveView(waveId: WaveId): Promise<WaveViewSnapshot> {
    return this.transport.getMessage(
      `/fetch/${WaveRef.of(waveId).encodeToUriPathSegment()}`,
      WaveViewSnapshot,
    );
  }

  /** {@link WaveHttpApi.fetchWave} for a wavelet. */
  fetchWavelet(waveId: WaveId, waveletId: WaveletId): Promise<WaveletSnapshot> {
    return this.transport.getMessage(
      `/fetch/${WaveRef.ofWavelet(waveId, waveletId).encodeToUriPathSegment()}`,
      WaveletSnapshot,
    );
  }

  /** {@link WaveHttpApi.fetchWave} for a document. */
  fetchDocument(
    waveId: WaveId,
    waveletId: WaveletId,
    documentId: string,
  ): Promise<DocumentSnapshot> {
    return this.transport.getMessage(
      `/fetch/${WaveRef.ofDocument(waveId, waveletId, documentId).encodeToUriPathSegment()}`,
      DocumentSnapshot,
    );
  }

  /**
   * `GET /profile/?addresses=a,b`: display names and avatar addresses. The
   * `imageUrl`s are server paths; see {@link WaveHttpApi.resolve}.
   */
  fetchProfiles(addresses: readonly string[]): Promise<ProfileResponse> {
    const list = addresses.map(encodeURIComponent).join(",");
    return this.transport.getMessage(`/profile/?addresses=${list}`, ProfileResponse);
  }

  /** `GET /profile/me`: the signed-in user's name and avatar. */
  async myProfile(): Promise<MyProfile> {
    return this.myProfileCall("/profile/me");
  }

  /** `POST /profile/me`: sets the name ("" goes back to the derived one). */
  async setMyName(name: string): Promise<MyProfile> {
    return this.myProfileCall("/profile/me", { method: "POST", json: { name } });
  }

  /** `PUT /profile/me/avatar`: a picture, cropped to a square by the server. */
  async setMyAvatar(image: Blob): Promise<MyProfile> {
    return this.myProfileCall("/profile/me/avatar", { method: "PUT", blob: image });
  }

  /** `DELETE /profile/me/avatar`: back to the initials. */
  async removeMyAvatar(): Promise<MyProfile> {
    return this.myProfileCall("/profile/me/avatar", { method: "DELETE" });
  }

  private async myProfileCall(path: string, options: RequestOptions = {}): Promise<MyProfile> {
    const response = await this.transport.request(path, options);
    if (response.status !== 200) {
      let message = "";
      try {
        const body = JSON.parse(response.text) as unknown;
        if (isObject(body) && typeof body["message"] === "string") {
          message = body["message"];
        }
      } catch {
        message = "";
      }
      throw new ProfileError(response.status, message !== "" ? message : `HTTP ${response.status}`);
    }
    const body = jsonObject(response);
    return {
      address: stringField(body, "address", response),
      name: stringField(body, "name", response),
      customName: body["customName"] === true,
      imageUrl: this.resolve(stringField(body, "imageUrl", response)),
      hasAvatar: body["hasAvatar"] === true,
    };
  }

  /**
   * `GET /directory`: accounts of this server whose address contains
   * `query` (all for an empty query), people first. Empty if the server
   * has its directory switched off.
   */
  async directory(query: string, limit = 20): Promise<DirectoryEntry[]> {
    return this.accountList("/directory", query, limit);
  }

  /**
   * `GET /contacts?query=&limit=` (device mode): the people added as
   * contacts and everyone the user shares a conversation with, as
   * {@link directory} lists accounts. Empty if the server has no contacts.
   */
  async contacts(query: string, limit = 20): Promise<DirectoryEntry[]> {
    return this.accountList("/contacts", query, limit);
  }

  /**
   * `POST /contacts` (device mode): adds a contact by address or by a
   * `resonator:contact/<address>` link; resolves to the address added.
   */
  async addContact(addressOrLink: string): Promise<string> {
    const text = addressOrLink.trim();
    const body = text.startsWith(CONTACT_LINK_PREFIX) ? { link: text } : { address: text };
    const response = await this.transport.request("/contacts", { method: "POST", json: body });
    if (response.status !== 200 && response.status !== 201) {
      throw failure(response, "data");
    }
    return stringField(jsonObject(response), "address", response);
  }

  private async accountList(endpoint: string, query: string, limit: number): Promise<DirectoryEntry[]> {
    const path = `${endpoint}?query=${encodeURIComponent(query)}&limit=${Math.trunc(limit)}`;
    const response = await this.transport.request(path);
    if (response.status === 404) {
      return [];
    }
    if (response.status !== 200) {
      throw failure(response, "data");
    }
    const accounts = jsonObject(response)["accounts"];
    if (!Array.isArray(accounts)) {
      throw new InvalidResponseError(response.url, response.text);
    }
    const entries: DirectoryEntry[] = [];
    for (const account of accounts) {
      if (!isObject(account) || typeof account["address"] !== "string") {
        continue;
      }
      const kind = account["kind"];
      entries.push({
        address: account["address"],
        name: typeof account["name"] === "string" ? account["name"] : account["address"],
        kind: kind === "agent" || kind === "robot" ? kind : "human",
      });
    }
    return entries;
  }

  /**
   * `GET /federation/probe?address=`: whether a participant of another
   * domain can be added from here. Rejects if the server does not federate
   * or refuses (too many probes).
   */
  async probe(address: string): Promise<ProbeResult> {
    const response = await this.transport.request(`/federation/probe?address=${encodeURIComponent(address)}`);
    if (response.status !== 200) {
      throw failure(response, "data");
    }
    const body = jsonObject(response);
    const exists = body["exists"];
    const message = body["message"];
    return {
      reachable: body["reachable"] === true,
      allowed: body["allowed"] === true,
      exists: typeof exists === "boolean" ? exists : null,
      message: typeof message === "string" ? message : null,
    };
  }

  /** The address of the generated avatar of `address`, in pixels. */
  avatarUrl(address: string, width: number, height: number): string {
    return this.transport.url(
      `/iniavatars/${Math.trunc(width)}x${Math.trunc(height)}/${encodeURIComponent(address)}`,
    );
  }

  /** The absolute form of a server path such as a profile's `imageUrl`. */
  resolve(path: string): string {
    return path.startsWith("/") ? this.transport.url(path) : path;
  }

  /** `GET /locale/`: the signed-in user's stored locale, or null. */
  async getLocale(): Promise<string | null> {
    const response = await this.transport.expectOk("/locale/");
    const locale = jsonObject(response)["locale"];
    return typeof locale === "string" ? locale : null;
  }

  /**
   * `POST /locale/?locale=`: stores the signed-in user's locale (letters,
   * digits, `_` and `-`; at most 35 characters, else {@link HttpError} 400).
   */
  async setLocale(locale: string): Promise<void> {
    await this.transport.expectOk(`/locale/?locale=${encodeURIComponent(locale)}`, {
      method: "POST",
    });
  }

  async moveMessage(request: MoveRequest): Promise<{ blipId: string; version: number }> {
    const response = await this.transport.request("/waves/move", { method: "POST", json: request });
    if (response.status !== 200) {
      const reason = failureMessage(response.text);
      if (reason) throw new Error(reason);
      throw failure(response, "data");
    }
    const data = jsonObject(response);
    if (typeof data.version !== "number") throw new InvalidResponseError(response.url, response.text);
    return { blipId: stringField(data, "blipId", response), version: data.version };
  }

  /**
   * `POST /reactions`: sets (`on`) or removes the signed-in user's emoji
   * reaction to a blip. Resolves to the status: 204 done; 400, 403, 404
   * refused for good; 409 the wave cannot have reactions here. Rejects
   * when the server could not be reached.
   */
  async setReaction(waveId: string, waveletId: string, blipId: string, emoji: string, on: boolean): Promise<number> {
    const response = await this.transport.request("/reactions", {
      method: "POST",
      json: { wave: waveId, wavelet: waveletId, blip: blipId, emoji, on },
    });
    return response.status;
  }

  /** `GET /waves/public`: whether the wave is public on this server, and where. */
  async publicState(waveId: string): Promise<PublicWaveState> {
    const response = await this.transport.expectOk(`/waves/public?wave=${encodeURIComponent(waveId)}`);
    return publicWaveState(response);
  }

  /**
   * `POST /waves/public`: makes the wave readable by anyone on this
   * server (`link`), also offered to search engines (`indexed`), or
   * private again (`off`). For a participant of the wave only.
   */
  async setPublicState(waveId: string, mode: PublicWaveState["mode"]): Promise<PublicWaveState> {
    const response = await this.transport.expectOk("/waves/public", {
      method: "POST",
      json: { wave: waveId, mode },
    });
    return publicWaveState(response);
  }

  /**
   * `POST /waves/delete`: deletes a wave for the signed-in user for good.
   * They leave it and their state of it goes; the wave itself is deleted
   * once nobody is left on it. A wave they have nothing of (404) counts as
   * deleted.
   */
  async deleteWave(waveId: string): Promise<void> {
    const response = await this.transport.request("/waves/delete", {
      method: "POST",
      json: { wave: waveId },
    });
    if (response.status !== 204 && response.status !== 404) {
      throw failure(response, "data");
    }
  }
}

/**
 * The WebSocket address of the server at an HTTP base URL: `ws:` for
 * `http:`, `wss:` for `https:`, path `/socket`. An empty base URL means the
 * page's own origin and needs `pageUrl` (default: `location.href`).
 */
export function socketUrlFromBaseUrl(baseUrl: string, pageUrl?: string): string {
  let base = baseUrl;
  if (base === "") {
    const page =
      pageUrl ?? (globalThis as { location?: { href?: string } }).location?.href ?? undefined;
    if (page === undefined) {
      throw new TypeError("an empty base URL needs the page URL");
    }
    base = new URL(page).origin;
  }
  const url = new URL(base);
  const scheme = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  return `${scheme}//${url.host}/socket`;
}

/**
 * The WebSocket address for the `host:port` of
 * {@link SessionInfo.websocketAddress}, as the original client builds it.
 */
export function socketUrlFromAddress(websocketAddress: string, secure: boolean): string {
  return `${secure ? "wss" : "ws"}://${websocketAddress}/socket`;
}

/**
 * A `getAuthToken` for an `RpcChannel` that re-reads `GET /session` before
 * every connection: the socket token of the session, or `undefined` if the
 * session has none (a bearer client then authenticates with its own token
 * if `bearerToken` is given). Rejects with {@link AuthError} `notSignedIn`
 * if nobody is signed in, which the channel takes as fatal; a
 * {@link NetworkError} makes it retry.
 */
export function sessionAuthToken(
  api: Pick<WaveHttpApi, "getSession">,
  bearerToken?: string,
): () => Promise<string | undefined> {
  return async () => {
    const session = await api.getSession();
    if (session.address === null) {
      throw new AuthError({ kind: "notSignedIn", message: "Not logged in" });
    }
    return session.socketToken ?? bearerToken;
  };
}

/** A list of `https://host[:port]` origins of `/session`, if it has any. */
function origins<K extends string>(key: K, value: unknown): Partial<Record<K, readonly string[]>> {
  if (!Array.isArray(value)) {
    return {};
  }
  const list = value.filter(
    (item): item is string => typeof item === "string" && /^https:\/\/[a-z0-9*.-]+(:\d+)?$/i.test(item),
  );
  const found: Partial<Record<K, readonly string[]>> = {};
  if (list.length > 0) {
    found[key] = list;
  }
  return found;
}

/** The `attachment_max_size` of `/session`: a whole number of bytes, at least 1. */
/** What `/waves/public` answers (`shared/wave/publicWave.ts` has the meaning). */
export interface PublicWaveState {
  readonly mode: "off" | "link" | "indexed";
  /** The path of the public page on the server. */
  readonly path: string;
  /** Whether "indexed" can be chosen on the server. */
  readonly indexing: boolean;
}

function publicWaveState(response: RawResponse): PublicWaveState {
  const body = jsonObject(response);
  const mode = body["mode"];
  if (mode !== "off" && mode !== "link" && mode !== "indexed") {
    throw new InvalidResponseError(response.url, response.text, new TypeError("unknown public mode"));
  }
  return { mode, path: stringField(body, "path", response), indexing: body["indexing"] === true };
}

function attachmentMaxSize(value: unknown): { attachmentMaxSize?: number } {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? { attachmentMaxSize: value } : {};
}

/** `other_servers` of `/session`: the plain domain names in it, if any. */
function otherServers(value: unknown): { otherServers?: readonly string[] } {
  if (!Array.isArray(value)) {
    return {};
  }
  const domains = value.filter(
    (item): item is string => typeof item === "string" && /^[a-z0-9.-]+$/i.test(item),
  );
  return domains.length > 0 ? { otherServers: domains } : {};
}
