/**
 * A small HTTP client for the Mattermost REST API (v4).
 *
 * It sends the bearer token, applies a per-request timeout, retries rate
 * limited requests (and, for reads, gateway errors and dropped connections),
 * turns Mattermost's error bodies into {@link MattermostApiError}, and pages
 * through list endpoints.
 *
 * @module
 */

/** HTTP verbs the client sends. */
export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

/** Options for {@link MattermostClient}. */
export interface ClientOptions {
  /** Server address, e.g. `https://chat.example.com`. A trailing `/api/v4` is accepted. */
  baseUrl: string;
  /** Personal access token or bot token. */
  token: string;
  /** Per-attempt timeout in milliseconds. */
  timeoutMs?: number;
  /** How many times a retryable failure is retried. */
  maxRetries?: number;
  /** Aborts every request when the run is cancelled. */
  signal?: AbortSignal;
  /** Replaces the delay between retries; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
}

/** One request's options. */
export interface RequestOptions {
  /** Query string parameters; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined>;
  /** JSON request body. */
  body?: unknown;
}

/** A successful response. */
export interface ApiResponse<T> {
  /** HTTP status code. */
  status: number;
  /** Parsed JSON body (`null` for an empty body). */
  body: T;
  /** Response headers. */
  headers: Headers;
}

/** An error response from Mattermost, or a request that never got one. */
export class MattermostApiError extends Error {
  /** HTTP status, or 0 when no response arrived. */
  readonly status: number;
  /** Mattermost's error id, e.g. `app.user.get_by_username.app_error`. */
  readonly errorId: string | null;
  /** Mattermost's request id, for matching the server log. */
  readonly requestId: string | null;

  /** Builds the error from a failed request. */
  constructor(
    method: HttpMethod,
    path: string,
    status: number,
    detail: string,
    errorId: string | null = null,
    requestId: string | null = null,
  ) {
    const where = `${method} ${path}`;
    const code = status === 0 ? "no response" : `HTTP ${status}`;
    const ids = [errorId, requestId ? `request ${requestId}` : null]
      .filter(Boolean).join(", ");
    super(`Mattermost ${where} failed (${code}): ${detail}${ids ? ` [${ids}]` : ""}`);
    this.name = "MattermostApiError";
    this.status = status;
    this.errorId = errorId;
    this.requestId = requestId;
  }
}

/** True when `err` is a {@link MattermostApiError} with the given status. */
export function isApiStatus(err: unknown, status: number): boolean {
  return err instanceof MattermostApiError && err.status === status;
}

/** Mattermost's page size ceiling for list endpoints. */
export const MAX_PER_PAGE = 200;

const RETRYABLE_READ_STATUSES = new Set([502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

/** Normalises a server address to its `/api/v4` root. */
export function apiRoot(baseUrl: string): string {
  let root = baseUrl.trim().replace(/\/+$/, "");
  root = root.replace(/\/api\/v4$/, "");
  return `${root}/api/v4`;
}

/** Sends requests to one Mattermost server. */
export class MattermostClient {
  readonly #root: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #signal?: AbortSignal;
  readonly #sleep: (ms: number) => Promise<void>;

  /** Creates a client for the server and token in `opts`. */
  constructor(opts: ClientOptions) {
    if (!TOKEN_PATTERN.test(opts.token)) {
      // Never echo the value: it is a credential.
      throw new Error(
        "The Mattermost token contains spaces, line breaks or other characters a token cannot have; re-store it in the vault without them",
      );
    }
    this.#root = apiRoot(opts.baseUrl);
    this.#token = opts.token;
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#signal = opts.signal;
    this.#sleep = opts.sleep ?? ((ms) => abortableSleep(ms, opts.signal));
  }

  /** Removes the token from text that may end up in errors, logs or records. */
  #redact(text: string): string {
    // Real tokens are 26 characters; a very short test token would mangle text.
    return this.#token.length >= 8 ? text.split(this.#token).join("[token]") : text;
  }

  /** Sends a GET and returns the parsed body. */
  async get<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return (await this.request<T>("GET", path, { query })).body;
  }

  /** Sends a POST and returns the parsed body. */
  async post<T>(path: string, body?: unknown, query?: RequestOptions["query"]): Promise<T> {
    return (await this.request<T>("POST", path, { body, query })).body;
  }

  /** Sends a PUT and returns the parsed body. */
  async put<T>(path: string, body?: unknown): Promise<T> {
    return (await this.request<T>("PUT", path, { body })).body;
  }

  /** Sends a DELETE and returns the parsed body. */
  async delete<T>(path: string, query?: RequestOptions["query"]): Promise<T> {
    return (await this.request<T>("DELETE", path, { query })).body;
  }

  /**
   * Sends one request. 429 is retried for every verb, since the server did
   * not act on it; 502/503/504 and dropped connections are retried only for
   * GET, where a repeat cannot act twice.
   */
  async request<T>(
    method: HttpMethod,
    path: string,
    opts: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    const url = new URL(this.#root + path);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${this.#token}`,
      "Accept": "application/json",
      "X-Requested-With": "XMLHttpRequest",
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";

    for (let attempt = 0;; attempt++) {
      this.#signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const signal = this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout;

      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
          signal,
        });
      } catch (err) {
        if (this.#signal?.aborted) throw err;
        const detail = timeout.aborted
          ? `timed out after ${this.#timeoutMs} ms`
          : `request failed: ${this.#redact(err instanceof Error ? err.message : String(err))}`;
        if (method === "GET" && attempt < this.#maxRetries) {
          await this.#sleep(backoff(attempt));
          continue;
        }
        throw new MattermostApiError(method, path, 0, detail);
      }

      const retryable = res.status === 429 ||
        (method === "GET" && RETRYABLE_READ_STATUSES.has(res.status));
      if (retryable && attempt < this.#maxRetries) {
        await res.body?.cancel();
        await this.#sleep(retryDelay(res.headers, attempt));
        continue;
      }

      let text: string;
      try {
        text = this.#redact(await res.text());
      } catch (err) {
        if (this.#signal?.aborted) throw err;
        const detail = timeout.aborted
          ? `timed out after ${this.#timeoutMs} ms reading the response`
          : `reading the response failed: ${this.#redact(err instanceof Error ? err.message : String(err))}`;
        throw new MattermostApiError(method, path, res.status, detail);
      }
      if (!res.ok) throw errorFromBody(method, path, res, text);
      let body: unknown = null;
      if (text.length > 0) {
        try {
          body = JSON.parse(text);
        } catch {
          throw new MattermostApiError(
            method,
            path,
            res.status,
            `response is not JSON: ${text.slice(0, 200)}`,
          );
        }
      }
      return { status: res.status, body: body as T, headers: res.headers };
    }
  }

  /**
   * Reads a paged list endpoint until a short page or `limit` items.
   * `truncated` is true when the limit stopped the read with more pages left.
   */
  async paginate<T>(
    path: string,
    query: RequestOptions["query"],
    limit: number,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const items: T[] = [];
    for (let page = 0;; page++) {
      const batch = await this.get<T[] | null>(path, {
        ...query,
        page,
        per_page: MAX_PER_PAGE,
      });
      if (!Array.isArray(batch)) {
        throw new MattermostApiError(
          "GET",
          path,
          200,
          "expected a JSON array of results",
        );
      }
      items.push(...batch);
      const lastPage = batch.length < MAX_PER_PAGE;
      if (items.length > limit) return { items: items.slice(0, limit), truncated: true };
      if (lastPage) return { items, truncated: false };
      if (items.length === limit) {
        // Exactly at the limit on a full page: look one page ahead to tell.
        const next = await this.get<T[] | null>(path, { ...query, page: page + 1, per_page: MAX_PER_PAGE });
        return { items, truncated: Array.isArray(next) && next.length > 0 };
      }
    }
  }
}

/** Tokens are printable ASCII without spaces. */
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function backoff(attempt: number): number {
  return Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/** Mattermost sends `X-Ratelimit-Reset` (seconds); proxies may send `Retry-After`. */
function retryDelay(headers: Headers, attempt: number): number {
  for (const name of ["Retry-After", "X-Ratelimit-Reset"]) {
    const seconds = Number(headers.get(name));
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
  }
  return backoff(attempt);
}

function errorFromBody(
  method: HttpMethod,
  path: string,
  res: Response,
  text: string,
): MattermostApiError {
  let detail = text.trim().slice(0, 500) || res.statusText || "empty response";
  let errorId: string | null = null;
  let requestId: string | null = res.headers.get("X-Request-Id");
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (typeof parsed.message === "string") {
      detail = parsed.message;
      if (typeof parsed.detailed_error === "string" && parsed.detailed_error) {
        detail += ` (${parsed.detailed_error})`;
      }
    }
    if (typeof parsed.id === "string") errorId = parsed.id;
    if (typeof parsed.request_id === "string" && parsed.request_id) {
      requestId = parsed.request_id;
    }
  } catch {
    // Not JSON (a proxy's HTML error page, say): keep the raw text.
  }
  if (res.status === 401) {
    detail += " — check the token, and that personal access tokens are enabled";
  }
  return new MattermostApiError(method, path, res.status, detail, errorId, requestId);
}
