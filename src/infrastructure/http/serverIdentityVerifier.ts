import { isAbsolute, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import {
  SecureApiKeyFileReader,
  type ApiKeyFileReader,
} from "../security/apiKeyFileReader.js";

export interface IdentityResponse {
  readonly status: number;
  readonly body?:
    | {
        cancel(): Promise<void> | void;
      }
    | null;
  json(): Promise<unknown>;
}

export interface IdentityFetchOptions {
  readonly method: "GET";
  readonly redirect: "manual";
  readonly signal: AbortSignal;
  readonly headers: Readonly<Record<string, string>>;
}

export type IdentityFetch = (
  endpoint: string,
  options: IdentityFetchOptions,
) => Promise<IdentityResponse>;

export interface IdentityVerificationOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
}

export interface LlamaCppServerIdentityRequest
  extends IdentityVerificationOptions {
  readonly healthEndpoint: string;
  readonly expectedModelPath: string;
  readonly expectedAlias: string;
  readonly apiKeyFile?: string;
}

export interface PythonServerIdentityRequest
  extends IdentityVerificationOptions {
  readonly healthEndpoint: string;
  readonly expectedModelId: string;
  readonly expectedModel: string;
  readonly runtime: "sglang" | "vllm";
}

export interface ServerIdentityVerifierDependencies {
  readonly fetch?: IdentityFetch;
  readonly apiKeyFileReader?: ApiKeyFileReader;
}

const defaultIdentityTimeoutMilliseconds = 5_000;
const maximumTimerMilliseconds = 2_147_483_647;

export class LlamaCppServerIdentityVerifier {
  private readonly jsonClient: IdentityJsonClient;
  private readonly apiKeyFileReader: ApiKeyFileReader;

  public constructor(dependencies: ServerIdentityVerifierDependencies = {}) {
    this.jsonClient = new IdentityJsonClient(dependencies.fetch);
    this.apiKeyFileReader =
      dependencies.apiKeyFileReader ?? new SecureApiKeyFileReader();
  }

  public async verify(request: LlamaCppServerIdentityRequest): Promise<void> {
    throwIfAborted(request.signal);
    const expectedModelPath = requireAbsoluteModelPath(
      request.expectedModelPath,
    );
    const models = await this.jsonClient.get(
      createIdentityEndpoint(request.healthEndpoint, "/v1/models"),
      request,
    );
    if (!containsLlamaCppModel(models, request.expectedAlias)) {
      throw identityMismatch(
        "llama.cpp",
        `expected model id ${request.expectedAlias}`,
      );
    }
    const apiKey =
      request.apiKeyFile === undefined
        ? undefined
        : await this.apiKeyFileReader.readFirstKey(request.apiKeyFile);
    throwIfAborted(request.signal);
    const authorization =
      apiKey === undefined ? undefined : `Bearer ${apiKey}`;
    const body = await this.jsonClient.get(
      createIdentityEndpoint(request.healthEndpoint, "/props"),
      {
        ...request,
        allowNotFound: true,
        ...(authorization === undefined
          ? {}
          : { headers: { authorization } }),
      },
    );
    if (body === undefined) {
      return;
    }
    if (!isObject(body)) {
      throw identityMismatch("llama.cpp", "expected an object from /props");
    }
    if (!("model_path" in body)) {
      return;
    }
    if (body.model_path !== expectedModelPath) {
      throw identityMismatch(
        "llama.cpp",
        `expected model_path ${expectedModelPath}`,
      );
    }
  }
}

export class PythonServerIdentityVerifier {
  private readonly jsonClient: IdentityJsonClient;

  public constructor(dependencies: ServerIdentityVerifierDependencies = {}) {
    this.jsonClient = new IdentityJsonClient(dependencies.fetch);
  }

  public async verify(request: PythonServerIdentityRequest): Promise<void> {
    const body = await this.jsonClient.get(
      createIdentityEndpoint(request.healthEndpoint, "/v1/models"),
      request,
    );
    if (!containsExpectedPythonModel(body, request)) {
      throw identityMismatch(
        displayRuntime(request.runtime),
        `expected model id ${request.expectedModelId}`,
      );
    }
    if (request.runtime === "sglang") {
      const modelInfo = await this.jsonClient.get(
        createIdentityEndpoint(request.healthEndpoint, "/model_info"),
        request,
      );
      if (!isObject(modelInfo) || modelInfo.model_path !== request.expectedModel) {
        throw identityMismatch(
          "SGLang",
          `expected model_path ${request.expectedModel}`,
        );
      }
    }
  }
}

interface IdentityJsonRequestOptions extends IdentityVerificationOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly allowNotFound?: boolean;
}

class IdentityJsonClient {
  private readonly fetch: IdentityFetch;

  public constructor(fetchImplementation: IdentityFetch = defaultIdentityFetch) {
    this.fetch = fetchImplementation;
  }

  public async get(
    endpoint: string,
    options: IdentityJsonRequestOptions,
  ): Promise<unknown> {
    const timeoutMilliseconds = requireTimeout(
      options.timeoutMilliseconds ?? defaultIdentityTimeoutMilliseconds,
    );
    throwIfAborted(options.signal);
    const requestController = new AbortController();
    const removeAbortForwarding = forwardAbort(
      options.signal,
      requestController,
    );
    const timeoutError = new AlriError(
      `Timed out while verifying the managed server identity at ${endpoint}.`,
      {
        code: "serverStartFailed",
        hint: "Inspect the foreground server output and retry.",
      },
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutOutcome = new Promise<never>((_resolvePromise, rejectPromise) => {
      timeout = setTimeout(() => {
        requestController.abort(timeoutError);
        rejectPromise(timeoutError);
      }, timeoutMilliseconds);
    });
    const abortOutcome = createAbortOutcome(options.signal);

    try {
      return await Promise.race([
        this.fetchJson(
          endpoint,
          options.headers,
          options.allowNotFound === true,
          requestController.signal,
        ),
        timeoutOutcome,
        ...(abortOutcome === undefined ? [] : [abortOutcome.promise]),
      ]);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      abortOutcome?.dispose();
      removeAbortForwarding();
      requestController.abort();
    }
  }

  private async fetchJson(
    endpoint: string,
    headers: Readonly<Record<string, string>> | undefined,
    allowNotFound: boolean,
    signal: AbortSignal,
  ): Promise<unknown> {
    try {
      const response = await this.fetch(endpoint, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: {
          accept: "application/json",
          ...(headers ?? {}),
        },
      });
      throwIfAborted(signal);
      if (response.status === 404 && allowNotFound) {
        await discardResponse(response);
        return undefined;
      }
      if (response.status !== 200) {
        await discardResponse(response);
        throw new AlriError(
          `Managed server identity endpoint ${endpoint} returned HTTP ${response.status}.`,
          {
            code: "serverStartFailed",
            hint:
              response.status >= 300 && response.status < 400
                ? "Identity endpoint redirects are refused; inspect the process bound to this port."
                : "Inspect the process bound to this port and its authentication settings.",
          },
        );
      }

      try {
        const body = await response.json();
        throwIfAborted(signal);
        return body;
      } catch (error) {
        if (signal.aborted) {
          throw signal.reason ?? error;
        }
        throw new AlriError(
          `Managed server identity endpoint ${endpoint} returned invalid JSON.`,
          { code: "serverStartFailed", cause: error },
        );
      }
    } catch (error) {
      if (error instanceof AlriError) {
        throw error;
      }
      if (signal.aborted) {
        throw signal.reason ?? error;
      }
      throw new AlriError(
        `Unable to verify the managed server identity at ${endpoint}.`,
        {
          code: "serverStartFailed",
          cause: error,
          hint: "Inspect the process bound to this port and retry.",
        },
      );
    }
  }
}

interface AbortOutcome {
  readonly promise: Promise<never>;
  readonly dispose: () => void;
}

function createAbortOutcome(signal: AbortSignal | undefined): AbortOutcome | undefined {
  if (signal === undefined) {
    return undefined;
  }
  if (signal.aborted) {
    return {
      promise: Promise.reject(
        signal.reason ?? new Error("Identity verification was cancelled."),
      ),
      dispose: () => undefined,
    };
  }
  let listener: (() => void) | undefined;
  return {
    promise: new Promise<never>((_resolvePromise, rejectPromise) => {
      listener = (): void => {
        rejectPromise(signal.reason ?? new Error("Identity verification was cancelled."));
      };
      signal.addEventListener("abort", listener, { once: true });
    }),
    dispose: () => {
      if (listener !== undefined) {
        signal.removeEventListener("abort", listener);
        listener = undefined;
      }
    },
  };
}

function forwardAbort(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (source === undefined) {
    return () => undefined;
  }
  const abort = (): void => {
    target.abort(source.reason);
  };
  source.addEventListener("abort", abort, { once: true });
  if (source.aborted) {
    abort();
  }
  return () => {
    source.removeEventListener("abort", abort);
  };
}

function createIdentityEndpoint(healthEndpoint: string, path: string): string {
  let endpoint: URL;
  try {
    endpoint = new URL(healthEndpoint);
  } catch (error) {
    throw new AlriError(`Invalid server health endpoint: ${healthEndpoint}`, {
      code: "invalidArguments",
      exitCode: 2,
      cause: error,
    });
  }
  if (
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") ||
    endpoint.username.length > 0 ||
    endpoint.password.length > 0
  ) {
    throw new AlriError(
      "Server identity endpoints must use credential-free HTTP or HTTPS URLs.",
      { code: "invalidArguments", exitCode: 2 },
    );
  }
  endpoint.pathname = path;
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint.toString();
}

function requireAbsoluteModelPath(modelPath: string): string {
  if (!isAbsolute(modelPath) || modelPath.includes("\0")) {
    throw new AlriError("Expected llama.cpp model paths must be absolute.", {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
  return resolve(modelPath);
}

function containsExpectedPythonModel(
  body: unknown,
  request: PythonServerIdentityRequest,
): boolean {
  if (!isObject(body) || body.object !== "list" || !Array.isArray(body.data)) {
    return false;
  }
  return body.data.some(
    (entry) =>
      isObject(entry) &&
      entry.id === request.expectedModelId &&
      entry.object === "model" &&
      entry.owned_by === request.runtime &&
      entry.parent === null &&
      entry.root ===
        (request.runtime === "vllm"
          ? request.expectedModel
          : request.expectedModelId),
  );
}

function containsLlamaCppModel(body: unknown, expectedAlias: string): boolean {
  if (!isObject(body) || body.object !== "list" || !Array.isArray(body.data)) {
    return false;
  }
  return body.data.some(
    (entry) =>
      isObject(entry) &&
      entry.id === expectedAlias &&
      entry.object === "model" &&
      entry.owned_by === "llamacpp",
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayRuntime(runtime: "sglang" | "vllm"): string {
  return runtime === "sglang" ? "SGLang" : "vLLM";
}

function identityMismatch(runtime: string, expectation: string): AlriError {
  return new AlriError(
    `${runtime} identity verification failed: ${expectation}.`,
    {
      code: "serverStartFailed",
      hint:
        "ALRI will not announce readiness because another or misconfigured server may own this endpoint.",
    },
  );
}

function requireTimeout(timeoutMilliseconds: number): number {
  if (
    !Number.isSafeInteger(timeoutMilliseconds) ||
    timeoutMilliseconds <= 0 ||
    timeoutMilliseconds > maximumTimerMilliseconds
  ) {
    throw new AlriError(
      `Identity verification timeout must be from 1 through ${maximumTimerMilliseconds} milliseconds.`,
      { code: "invalidArguments", exitCode: 2 },
    );
  }
  return timeoutMilliseconds;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Identity verification was cancelled.");
  }
}

async function discardResponse(response: IdentityResponse): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A failed best-effort discard must not hide the identity failure.
  }
}

async function defaultIdentityFetch(
  endpoint: string,
  options: IdentityFetchOptions,
): Promise<IdentityResponse> {
  return fetch(endpoint, options);
}
