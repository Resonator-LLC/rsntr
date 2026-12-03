// How the code in `platform/` and the settings talk to the server: one
// function that sends a request and gives back the status and the text.
// `HttpTransport.request` of the library fits it, and so does a plain
// `fetch` in the service worker.

export interface RequestInitLike {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE";
  readonly json?: unknown;
}

export interface Answer {
  readonly status: number;
  readonly text: string;
}

export type Requester = (path: string, options?: RequestInitLike) => Promise<Answer>;

/** A requester over `fetch`, with the session cookie. For the service worker. */
export function fetchRequester(fetchFunction: typeof fetch): Requester {
  return async (path, options = {}) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    let body: string | undefined;
    if (options.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.json);
    }
    const response = await fetchFunction(path, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    return { status: response.status, text: await response.text() };
  };
}

/** The JSON object of an answer, or an empty object. */
export function answerObject(answer: Answer): Record<string, unknown> {
  try {
    const body = JSON.parse(answer.text) as unknown;
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A request the server refused. */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

/** Throws `RequestError` unless the status is 2xx. */
export function expectOk(answer: Answer): Answer {
  if (answer.status < 200 || answer.status >= 300) {
    const message = answerObject(answer)["message"];
    throw new RequestError(answer.status, typeof message === "string" && message !== "" ? message : `HTTP ${answer.status}`);
  }
  return answer;
}
