import { AlriError } from "../../domain/errors.js";

import { downloadResponseToFile } from "./fileDownloader.js";
import {
  cancelBody,
  RedirectingFetcher,
  type RedirectedResponse,
} from "./redirectingFetcher.js";
import { RequestLifetime } from "./requestLifetime.js";
import type {
  DownloadFileOptions,
  DownloadResult,
  HttpClientOptions,
  HttpRequestOptions,
} from "./types.js";

const defaultMaxRedirects = 5;
const defaultTimeoutMs = 30_000;
const defaultUserAgent = "alri";

export class HttpClient {
  private readonly defaultMaxRedirects: number;
  private readonly defaultTimeoutMs: number;
  private readonly redirectingFetcher: RedirectingFetcher;

  public constructor(options: HttpClientOptions = {}) {
    const fetchFunction = options.fetch ?? globalThis.fetch;
    if (typeof fetchFunction !== "function") {
      throw new AlriError("A fetch implementation is required.", {
        code: "invalidArguments",
      });
    }

    const userAgent = options.userAgent ?? defaultUserAgent;
    validateUserAgent(userAgent);
    this.defaultMaxRedirects = validateMaxRedirects(
      options.maxRedirects ?? defaultMaxRedirects,
    );
    this.defaultTimeoutMs = validateTimeout(
      options.timeoutMs ?? defaultTimeoutMs,
    );
    this.redirectingFetcher = new RedirectingFetcher(
      fetchFunction,
      userAgent,
    );
  }

  public async getJson<T>(
    input: string | URL,
    options: HttpRequestOptions = {},
  ): Promise<T> {
    const headers = createHeaders(options.headers);
    if (!headers.has("accept")) {
      headers.set("accept", "application/json");
    }

    return await this.runRequest(
      input,
      options,
      async (redirected) => {
        await requireSuccessfulStatus(redirected);

        try {
          return (await redirected.response.json()) as T;
        } catch (error) {
          throw new AlriError(
            `HTTP response was not valid JSON: ${redirected.finalUrl.href}`,
            { code: "downloadFailed", cause: error },
          );
        }
      },
      headers,
    );
  }

  public async downloadFile(
    input: string | URL,
    filePath: string,
    options: DownloadFileOptions = {},
  ): Promise<DownloadResult> {
    validateFilePath(filePath);
    const expectedSha256 = normalizeExpectedSha256(options.expectedSha256);
    const expectedSize = validateExpectedSize(options.expectedSize);
    const headers = createHeaders(options.headers);

    return await this.runRequest(
      input,
      options,
      async (redirected) => {
        await requireSuccessfulStatus(redirected);

        return await downloadResponseToFile({
          expectedSha256,
          expectedSize,
          filePath,
          finalUrl: redirected.finalUrl,
          onProgress: options.onProgress,
          response: redirected.response,
        });
      },
      headers,
    );
  }

  private async runRequest<T>(
    input: string | URL,
    options: HttpRequestOptions,
    consumeResponse: (redirected: RedirectedResponse) => Promise<T>,
    preparedHeaders: Headers,
  ): Promise<T> {
    const maxRedirects = validateMaxRedirects(
      options.maxRedirects ?? this.defaultMaxRedirects,
    );
    const timeoutMs = validateTimeout(
      options.timeoutMs ?? this.defaultTimeoutMs,
    );
    const lifetime = new RequestLifetime(options.signal, timeoutMs);

    try {
      const redirected = await this.redirectingFetcher.get(
        input,
        preparedHeaders,
        lifetime.signal,
        maxRedirects,
      );
      return await consumeResponse(redirected);
    } catch (error) {
      throw createHttpError(error, input, lifetime);
    } finally {
      lifetime.dispose();
    }
  }
}

function createHeaders(value: HeadersInit | undefined): Headers {
  try {
    return new Headers(value);
  } catch (error) {
    throw new AlriError("HTTP headers are invalid.", {
      code: "invalidArguments",
      cause: error,
    });
  }
}

async function requireSuccessfulStatus(
  redirected: RedirectedResponse,
): Promise<void> {
  if (redirected.response.ok) {
    return;
  }

  await cancelBody(redirected.response);
  throw new AlriError(
    `HTTP ${redirected.response.status} ${redirected.response.statusText || "request failed"}: ${redirected.finalUrl.href}`,
    { code: "downloadFailed" },
  );
}

function createHttpError(
  error: unknown,
  input: string | URL,
  lifetime: RequestLifetime,
): AlriError {
  if (error instanceof AlriError && error.code !== "downloadFailed") {
    return error;
  }

  const target = input instanceof URL ? input.href : input;
  if (lifetime.didTimeOut) {
    return new AlriError(
      `HTTP operation timed out after ${lifetime.timeoutMs} ms: ${target}`,
      { code: "downloadFailed", cause: error },
    );
  }

  if (lifetime.signal.aborted) {
    return new AlriError(`HTTP operation was cancelled: ${target}`, {
      code: "downloadFailed",
      cause: lifetime.signal.reason ?? error,
    });
  }

  if (error instanceof AlriError) {
    return error;
  }

  const detail = error instanceof Error ? error.message : String(error);
  return new AlriError(`HTTP operation failed for ${target}: ${detail}`, {
    code: "downloadFailed",
    cause: error,
  });
}

function validateMaxRedirects(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new AlriError("maxRedirects must be a non-negative integer.", {
      code: "invalidArguments",
    });
  }

  return value;
}

function validateTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AlriError("timeoutMs must be a non-negative integer.", {
      code: "invalidArguments",
    });
  }

  return value;
}

function validateUserAgent(value: string): void {
  if (value.trim().length === 0 || /[\r\n]/.test(value)) {
    throw new AlriError("userAgent must be a non-empty single-line value.", {
      code: "invalidArguments",
    });
  }
}

function validateFilePath(value: string): void {
  if (value.trim().length === 0) {
    throw new AlriError("The download file path must not be empty.", {
      code: "invalidArguments",
    });
  }
}

function validateExpectedSize(value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new AlriError("expectedSize must be a non-negative integer.", {
      code: "invalidArguments",
    });
  }

  return value;
}

function normalizeExpectedSha256(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new AlriError(
      "expectedSha256 must be a 64-character hexadecimal SHA-256 digest.",
      { code: "invalidArguments" },
    );
  }

  return normalized;
}
