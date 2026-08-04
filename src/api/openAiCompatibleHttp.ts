import { AlriError } from "../domain/errors.js";
import type {
  AlriAbortSignal,
  AlriUrlLike,
  OpenAiCompatibleFetch,
  OpenAiCompatibleFetchInit,
} from "./platformTypes.js";

export interface OpenAiCompatibleTransportOptions {
  readonly baseUrl: string | AlriUrlLike;
  readonly apiKey?: string;
  readonly defaultTimeoutMilliseconds?: number;
  readonly fetch?: OpenAiCompatibleFetch;
}

export interface OpenAiCompatibleRequestOptions {
  readonly signal?: AlriAbortSignal;
  readonly timeoutMilliseconds?: number;
}

export interface OpenAiCompatibleJsonTransport {
  getJson(
    path: "/v1/models",
    options?: OpenAiCompatibleRequestOptions,
  ): Promise<unknown>;
  postJson(
    path: "/v1/chat/completions",
    body: unknown,
    options?: OpenAiCompatibleRequestOptions,
  ): Promise<unknown>;
}

type OperationOutcome<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "aborted"; readonly reason: unknown };

const defaultTimeoutMilliseconds = 30_000;
const maximumTimerMilliseconds = 2_147_483_647;
const maximumResponseBytes = 8 * 1024 * 1024;
const maximumRequestBytes = 8 * 1024 * 1024;
const maximumDiagnosticBytes = 4 * 1024;

export function createOpenAiCompatibleJsonTransport(
  options: OpenAiCompatibleTransportOptions,
): OpenAiCompatibleJsonTransport {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const apiKey = normalizeApiKey(options.apiKey);
  const configuredTimeout = requireTimeout(
    "defaultTimeoutMilliseconds",
    options.defaultTimeoutMilliseconds === undefined
      ? defaultTimeoutMilliseconds
      : options.defaultTimeoutMilliseconds,
  );
  const fetchFunction: OpenAiCompatibleFetch =
    options.fetch === undefined
      ? async (input, init) =>
          await globalThis.fetch(input, {
            method: init.method,
            headers: init.headers,
            redirect: init.redirect,
            credentials: init.credentials,
            signal: init.signal as unknown as AbortSignal,
            ...(init.body === undefined ? {} : { body: init.body }),
          })
      : options.fetch;
  if (typeof fetchFunction !== "function") {
    throw new AlriError("A native fetch implementation is required.", {
      code: "invalidArguments",
    });
  }

  const requestJson = async (
    path: "/v1/models" | "/v1/chat/completions",
    method: "GET" | "POST",
    body: unknown,
    requestOptions: OpenAiCompatibleRequestOptions = {},
  ): Promise<unknown> => {
    const signal = requireAbortSignal(requestOptions.signal);
    const timeoutMilliseconds = requireTimeout(
      "timeoutMilliseconds",
      requestOptions.timeoutMilliseconds === undefined
        ? configuredTimeout
        : requestOptions.timeoutMilliseconds,
    );
    const endpoint = createEndpoint(baseUrl, path);
    const headers = createRequestHeaders(apiKey, method === "POST");
    const serializedBody =
      method === "POST" ? serializeRequestBody(body) : undefined;
    const lifetime = new RequestLifetime(signal, timeoutMilliseconds);
    let response: Response | undefined;

    try {
      throwIfAborted(lifetime.signal);
      const fetchInit: OpenAiCompatibleFetchInit = {
        method,
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: lifetime.signal,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
      };
      response = requireResponse(
        await lifetime.waitFor(fetchFunction(endpoint.href, fetchInit)),
      );
      assertResponseWasNotRedirected(response, endpoint);
      assertHttpStatus(response);
      if (response.status < 200 || response.status > 299) {
        throw await createHttpStatusError(response, endpoint, lifetime);
      }
      assertJsonContentType(response);
      const bytes = await readBoundedResponse(response, lifetime);
      return parseJson(bytes, endpoint);
    } catch (error) {
      if (response !== undefined && lifetime.signal.aborted) {
        cancelResponseBody(response, lifetime.signal.reason);
      }
      if (lifetime.didTimeOut) {
        throw lifetime.timeoutReason;
      }
      if (signal?.aborted) {
        throw abortReason(signal);
      }
      if (error instanceof AlriError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new AlriError(
        `OpenAI-compatible request failed for ${endpoint.href}: ${detail}`,
        { code: "downloadFailed", cause: error },
      );
    } finally {
      lifetime.dispose();
    }
  };

  return {
    getJson: async (path, requestOptions = {}) =>
      requestJson(path, "GET", undefined, requestOptions),
    postJson: async (path, body, requestOptions = {}) =>
      requestJson(path, "POST", body, requestOptions),
  };
}

class RequestLifetime {
  private readonly controller = new AbortController();
  private readonly externalSignal: AlriAbortSignal | undefined;
  private readonly abortPromise: Promise<OperationOutcome<never>>;
  private readonly handleExternalAbort: () => void;
  private readonly handleInternalAbort: () => void;
  private readonly timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  private didTimeOutValue = false;
  public readonly timeoutReason: AlriError;

  public constructor(
    externalSignal: AlriAbortSignal | undefined,
    timeoutMilliseconds: number,
  ) {
    this.externalSignal = externalSignal;
    this.timeoutReason = new AlriError(
      `OpenAI-compatible request timed out after ${timeoutMilliseconds} ms.`,
      { code: "downloadFailed" },
    );
    this.handleExternalAbort = () => {
      if (!this.controller.signal.aborted && this.externalSignal !== undefined) {
        this.controller.abort(abortReason(this.externalSignal));
      }
    };
    if (externalSignal?.aborted) {
      this.controller.abort(abortReason(externalSignal));
    } else {
      externalSignal?.addEventListener("abort", this.handleExternalAbort, {
        once: true,
      });
    }

    let resolveAbort: (
      outcome: OperationOutcome<never>,
    ) => void = () => undefined;
    this.abortPromise = new Promise<OperationOutcome<never>>(
      (resolvePromise) => {
        resolveAbort = resolvePromise;
      },
    );
    this.handleInternalAbort = () => {
      resolveAbort({
        kind: "aborted",
        reason: abortReason(this.controller.signal),
      });
    };
    if (this.controller.signal.aborted) {
      this.handleInternalAbort();
    } else {
      this.controller.signal.addEventListener(
        "abort",
        this.handleInternalAbort,
        { once: true },
      );
    }

    this.timeoutHandle = this.controller.signal.aborted
      ? undefined
      : setTimeout(() => {
          if (this.controller.signal.aborted) {
            return;
          }
          this.didTimeOutValue = true;
          this.controller.abort(this.timeoutReason);
        }, timeoutMilliseconds);
  }

  public get signal(): AbortSignal {
    return this.controller.signal;
  }

  public get didTimeOut(): boolean {
    return this.didTimeOutValue;
  }

  public async waitFor<T>(operation: Promise<T>): Promise<T> {
    if (this.controller.signal.aborted) {
      throw abortReason(this.controller.signal);
    }
    const outcome = await Promise.race<OperationOutcome<T>>([
      operation.then(
        (value) => ({ kind: "value", value }),
        (error: unknown) => ({ kind: "error", error }),
      ),
      this.abortPromise,
    ]);
    if (outcome.kind === "aborted") {
      throw outcome.reason;
    }
    if (outcome.kind === "error") {
      throw outcome.error;
    }
    return outcome.value;
  }

  public dispose(): void {
    if (this.timeoutHandle !== undefined) {
      clearTimeout(this.timeoutHandle);
    }
    this.externalSignal?.removeEventListener(
      "abort",
      this.handleExternalAbort,
    );
    this.controller.signal.removeEventListener(
      "abort",
      this.handleInternalAbort,
    );
  }
}

function normalizeBaseUrl(input: string | AlriUrlLike): URL {
  if (
    typeof input === "string" &&
    (input.length === 0 ||
      input !== input.trim() ||
      /[\u0000-\u001f\u007f-\u009f]/u.test(input))
  ) {
    throw invalidArgument("baseUrl must be a non-empty, normalized URL.");
  }

  let url: URL;
  try {
    url = new URL(typeof input === "string" ? input : input.href);
  } catch (error) {
    throw new AlriError("baseUrl must be a valid absolute HTTP or HTTPS URL.", {
      code: "invalidArguments",
      cause: error,
    });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw invalidArgument("baseUrl must use HTTP or HTTPS.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw invalidArgument("baseUrl must not contain embedded credentials.");
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw invalidArgument("baseUrl must not contain a query string or fragment.");
  }

  const normalizedPath = url.pathname.replace(/\/+$/u, "") || "/";
  if (normalizedPath !== "/" && normalizedPath !== "/v1") {
    throw invalidArgument("baseUrl path must be / or /v1.");
  }
  url.pathname = "/";
  return url;
}

function createEndpoint(baseUrl: URL, path: string): URL {
  const endpoint = new URL(baseUrl.href);
  endpoint.pathname = path;
  return endpoint;
}

function normalizeApiKey(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 4_096 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw invalidArgument(
      "apiKey must be a non-empty, single-line value without surrounding whitespace.",
    );
  }
  return value;
}

function createRequestHeaders(
  apiKey: string | undefined,
  hasJsonBody: boolean,
): Readonly<Record<string, string>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (hasJsonBody) {
    headers["content-type"] = "application/json";
  }
  if (apiKey !== undefined) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return Object.freeze(headers);
}

function serializeRequestBody(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new AlriError("The chat request could not be serialized as JSON.", {
      code: "invalidArguments",
      cause: error,
    });
  }
  if (new TextEncoder().encode(serialized).byteLength > maximumRequestBytes) {
    throw invalidArgument(
      `The chat request exceeds the ${maximumRequestBytes}-byte limit.`,
    );
  }
  return serialized;
}

function requireTimeout(name: string, value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > maximumTimerMilliseconds
  ) {
    throw invalidArgument(
      `${name} must be a positive integer no greater than ${maximumTimerMilliseconds}.`,
    );
  }
  return value as number;
}

function requireAbortSignal(
  value: unknown,
): AlriAbortSignal | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    throw invalidArgument("signal must be an AbortSignal.");
  }
  const signal = value as Partial<AlriAbortSignal>;
  if (
    typeof signal.aborted !== "boolean" ||
    typeof signal.addEventListener !== "function" ||
    typeof signal.removeEventListener !== "function"
  ) {
    throw invalidArgument("signal must be an AbortSignal.");
  }
  return value as AlriAbortSignal;
}

function requireResponse(value: unknown): Response {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as Response).status !== "number" ||
    typeof (value as Response).headers?.get !== "function" ||
    !("body" in value)
  ) {
    throw invalidResponse("fetch did not return a valid Response");
  }
  return value as Response;
}

function assertResponseWasNotRedirected(
  response: Response,
  endpoint: URL,
): void {
  const responseUrl = response.url;
  const redirected =
    response.type === "opaqueredirect" ||
    response.status === 301 ||
    response.status === 302 ||
    response.status === 303 ||
    response.status === 307 ||
    response.status === 308 ||
    response.redirected === true ||
    (responseUrl.length > 0 && responseUrl !== endpoint.href);
  if (!redirected) {
    return;
  }
  cancelResponseBody(response);
  throw new AlriError(
    `Refused redirect for authenticated OpenAI-compatible request: ${endpoint.href}`,
    { code: "downloadFailed" },
  );
}

function assertHttpStatus(response: Response): void {
  if (
    !Number.isSafeInteger(response.status) ||
    response.status < 100 ||
    response.status > 599
  ) {
    cancelResponseBody(response);
    throw invalidResponse("HTTP status is invalid");
  }
}

function assertJsonContentType(response: Response): void {
  const contentType = response.headers.get("content-type");
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (
    mediaType !== "application/json" &&
    !(mediaType?.startsWith("application/") && mediaType.endsWith("+json"))
  ) {
    cancelResponseBody(response);
    throw invalidResponse(
      "response Content-Type must be application/json or application/*+json",
    );
  }
}

async function createHttpStatusError(
  response: Response,
  endpoint: URL,
  lifetime: RequestLifetime,
): Promise<AlriError> {
  let diagnostic = "";
  try {
    diagnostic = await readBoundedDiagnostic(response, lifetime);
  } catch (error) {
    if (lifetime.signal.aborted) {
      throw abortReason(lifetime.signal);
    }
  }
  const statusText = sanitizeDiagnostic(response.statusText).slice(0, 200);
  const status = `${response.status}${statusText.length === 0 ? "" : ` ${statusText}`}`;
  return new AlriError(
    `OpenAI-compatible request failed with HTTP ${status}: ${endpoint.href}${diagnostic.length === 0 ? "" : ` — ${diagnostic}`}`,
    { code: "downloadFailed" },
  );
}

async function readBoundedResponse(
  response: Response,
  lifetime: RequestLifetime,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^\d+$/u.test(contentLength)) {
      cancelResponseBody(response);
      throw invalidResponse("Content-Length is invalid");
    }
    const parsedLength = Number(contentLength);
    if (!Number.isSafeInteger(parsedLength)) {
      cancelResponseBody(response);
      throw invalidResponse("Content-Length is not a safe integer");
    }
    if (parsedLength > maximumResponseBytes) {
      cancelResponseBody(response);
      throw responseTooLarge();
    }
  }

  if (response.body === null) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const result = await lifetime.waitFor(reader.read());
      if (result.done) {
        break;
      }
      if (!(result.value instanceof Uint8Array)) {
        throw invalidResponse("response body contained a non-byte chunk");
      }
      if (result.value.byteLength > maximumResponseBytes - totalBytes) {
        cancelReader(reader, responseTooLarge());
        throw responseTooLarge();
      }
      totalBytes += result.value.byteLength;
      chunks.push(result.value.slice());
    }
  } catch (error) {
    cancelReader(reader, error);
    throw error;
  } finally {
    releaseReader(reader);
  }
  return concatenateBytes(chunks, totalBytes);
}

async function readBoundedDiagnostic(
  response: Response,
  lifetime: RequestLifetime,
): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const retainedLimit = maximumDiagnosticBytes + 1;
  let retainedBytes = 0;
  let truncated = false;
  try {
    for (;;) {
      const result = await lifetime.waitFor(reader.read());
      if (result.done) {
        break;
      }
      if (!(result.value instanceof Uint8Array)) {
        cancelReader(reader);
        break;
      }
      const bytesToRetain = Math.min(
        result.value.byteLength,
        retainedLimit - retainedBytes,
      );
      if (bytesToRetain > 0) {
        chunks.push(result.value.slice(0, bytesToRetain));
        retainedBytes += bytesToRetain;
      }
      if (
        bytesToRetain < result.value.byteLength ||
        retainedBytes >= retainedLimit
      ) {
        truncated = true;
        cancelReader(reader);
        break;
      }
    }
  } catch (error) {
    cancelReader(reader, error);
    throw error;
  } finally {
    releaseReader(reader);
  }
  const retained = concatenateBytes(
    chunks,
    Math.min(retainedBytes, maximumDiagnosticBytes),
  );
  const text = sanitizeDiagnostic(new TextDecoder().decode(retained));
  return truncated && text.length > 0 ? `${text}…` : text;
}

function concatenateBytes(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): Uint8Array {
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    const remaining = totalBytes - offset;
    if (remaining <= 0) {
      break;
    }
    const retained = chunk.subarray(0, remaining);
    result.set(retained, offset);
    offset += retained.byteLength;
  }
  return result;
}

function parseJson(bytes: Uint8Array, endpoint: URL): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new AlriError(
      `OpenAI-compatible response was not valid UTF-8: ${endpoint.href}`,
      { code: "downloadFailed", cause: error },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new AlriError(
      `OpenAI-compatible response was not valid JSON: ${endpoint.href}`,
      { code: "downloadFailed", cause: error },
    );
  }
}

function responseTooLarge(): AlriError {
  return new AlriError(
    `OpenAI-compatible response exceeds the ${maximumResponseBytes}-byte limit.`,
    { code: "downloadFailed" },
  );
}

function cancelResponseBody(response: Response, reason?: unknown): void {
  try {
    const cancellation = response.body?.cancel(reason);
    void cancellation?.catch(() => undefined);
  } catch {
    // The response may already be locked, consumed, or cancelled.
  }
}

function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
): void {
  try {
    void reader.cancel(reason).catch(() => undefined);
  } catch {
    // The reader may already be closed or cancelled.
  }
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // A pending read can keep the lock until its source observes cancellation.
  }
}

function sanitizeDiagnostic(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function abortReason(signal: AlriAbortSignal): unknown {
  return (
    signal.reason ??
    new AlriError("OpenAI-compatible request was cancelled.", {
      code: "cancelled",
    })
  );
}

function throwIfAborted(signal: AlriAbortSignal): void {
  if (signal.aborted) {
    throw abortReason(signal);
  }
}

function invalidArgument(message: string): AlriError {
  return new AlriError(message, { code: "invalidArguments" });
}

function invalidResponse(detail: string): AlriError {
  return new AlriError(`Invalid OpenAI-compatible response: ${detail}.`, {
    code: "downloadFailed",
  });
}
