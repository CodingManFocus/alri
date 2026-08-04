import { AlriError } from "../../domain/errors.js";
import type {
  LlamaCppRelease,
  LlamaCppReleaseAsset,
} from "./llamaCppTypes.js";

const defaultApiBaseUrl = "https://api.github.com";
const releaseApiPath = "/repos/ggml-org/llama.cpp/releases";

export type LlamaCppFetch = typeof globalThis.fetch;

export interface LlamaCppReleaseClientOptions {
  readonly fetch?: LlamaCppFetch;
  readonly apiBaseUrl?: string;
  readonly token?: string;
  readonly userAgent?: string;
  readonly headers?: HeadersInit;
}

export class LlamaCppReleaseClient {
  private readonly fetchFunction: LlamaCppFetch;
  private readonly apiBaseUrl: string;
  private readonly requestHeaders: Headers;

  public constructor(options: LlamaCppReleaseClientOptions = {}) {
    this.fetchFunction = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.apiBaseUrl = normalizeApiBaseUrl(
      options.apiBaseUrl ?? defaultApiBaseUrl,
    );
    this.requestHeaders = createRequestHeaders(options);
  }

  public async getRelease(
    version = "latest",
    signal?: AbortSignal,
  ): Promise<LlamaCppRelease> {
    const releaseReference = validateReleaseReference(version);
    const referencePath =
      releaseReference === "latest"
        ? "latest"
        : `tags/${encodeURIComponent(releaseReference)}`;
    const requestUrl = `${this.apiBaseUrl}${releaseApiPath}/${referencePath}`;

    let response: Response;
    try {
      const requestInit: RequestInit = {
        method: "GET",
        headers: new Headers(this.requestHeaders),
        ...(signal === undefined ? {} : { signal }),
      };
      response = await this.fetchFunction(requestUrl, requestInit);
    } catch (error) {
      throw new AlriError(
        `Unable to query the llama.cpp GitHub release ${releaseReference}.`,
        {
          code: "downloadFailed",
          cause: error,
          hint: "Check the network connection and try again.",
        },
      );
    }

    if (!response.ok) {
      throw new AlriError(
        `GitHub returned HTTP ${response.status} while querying the llama.cpp release ${releaseReference}.`,
        {
          code: "downloadFailed",
          hint:
            response.status === 404
              ? "Check that the requested llama.cpp tag exists."
              : "Try again later or check GitHub service availability.",
        },
      );
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      throw invalidReleaseResponse("response body is not valid JSON", error);
    }

    const release = parseLlamaCppRelease(value);
    if (
      releaseReference !== "latest" &&
      release.tag !== releaseReference
    ) {
      throw invalidReleaseResponse(
        `tag_name does not match requested tag ${releaseReference}`,
      );
    }

    return release;
  }

  public async getLatestRelease(signal?: AbortSignal): Promise<LlamaCppRelease> {
    return this.getRelease("latest", signal);
  }

  public async getReleaseByTag(
    tag: string,
    signal?: AbortSignal,
  ): Promise<LlamaCppRelease> {
    return this.getRelease(tag, signal);
  }
}

export function parseLlamaCppRelease(value: unknown): LlamaCppRelease {
  if (!isRecord(value)) {
    throw invalidReleaseResponse("expected an object");
  }

  const tag = readNonEmptyString(value.tag_name, "tag_name");
  const url = readHttpsUrl(value.html_url, "html_url");
  const publishedAt = readNullableIsoDate(value.published_at, "published_at");
  const isDraft = readBoolean(value.draft, "draft");
  const isPrerelease = readBoolean(value.prerelease, "prerelease");

  if (!Array.isArray(value.assets)) {
    throw invalidReleaseResponse("assets must be an array");
  }

  const assetNames = new Set<string>();
  const assets = value.assets.map((asset, index) => {
    const parsedAsset = parseReleaseAsset(asset, index);
    if (assetNames.has(parsedAsset.name)) {
      throw invalidReleaseResponse(
        `assets contains duplicate name ${parsedAsset.name}`,
      );
    }
    assetNames.add(parsedAsset.name);
    return parsedAsset;
  });

  return {
    tag,
    url,
    publishedAt,
    isDraft,
    isPrerelease,
    assets,
  };
}

function parseReleaseAsset(value: unknown, index: number): LlamaCppReleaseAsset {
  if (!isRecord(value)) {
    throw invalidReleaseResponse(`assets[${index}] must be an object`);
  }

  const name = readNonEmptyString(value.name, `assets[${index}].name`);
  if (name.includes("/") || name.includes("\\")) {
    throw invalidReleaseResponse(
      `assets[${index}].name must not contain path separators`,
    );
  }

  const url = readHttpsUrl(
    value.browser_download_url,
    `assets[${index}].browser_download_url`,
  );
  const size = value.size;
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    throw invalidReleaseResponse(
      `assets[${index}].size must be a non-negative safe integer`,
    );
  }

  const digest = value.digest;
  if (
    digest !== null &&
    (typeof digest !== "string" ||
      !/^sha256:[a-fA-F0-9]{64}$/u.test(digest))
  ) {
    throw invalidReleaseResponse(
      `assets[${index}].digest must be null or a SHA-256 digest`,
    );
  }

  return { name, url, size, digest };
}

function validateReleaseReference(value: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new AlriError("The llama.cpp release must be latest or a valid tag.", {
      code: "invalidArguments",
      hint: "Use latest or an exact llama.cpp release tag such as b9637.",
    });
  }
  return value;
}

function normalizeApiBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      throw new Error("unsupported API URL");
    }
    return url.href.replace(/\/+$/u, "");
  } catch (error) {
    throw new AlriError("The GitHub API base URL is invalid.", {
      code: "invalidArguments",
      cause: error,
    });
  }
}

function createRequestHeaders(
  options: LlamaCppReleaseClientOptions,
): Headers {
  try {
    const headers = new Headers({
      accept: "application/vnd.github+json",
      "user-agent": validateHeaderValue(
        options.userAgent ?? "alri",
        "userAgent",
      ),
      "x-github-api-version": "2022-11-28",
    });

    if (options.token !== undefined) {
      headers.set(
        "authorization",
        `Bearer ${validateHeaderValue(options.token, "token")}`,
      );
    }
    if (options.headers !== undefined) {
      for (const [name, value] of new Headers(options.headers)) {
        headers.set(name, value);
      }
    }
    return headers;
  } catch (error) {
    if (error instanceof AlriError) {
      throw error;
    }
    throw new AlriError("The GitHub request headers are invalid.", {
      code: "invalidArguments",
      cause: error,
    });
  }
}

function validateHeaderValue(value: string, name: string): string {
  if (value.length === 0 || value !== value.trim() || /[\r\n]/u.test(value)) {
    throw new AlriError(`The GitHub ${name} value is invalid.`, {
      code: "invalidArguments",
    });
  }
  return value;
}

function readNonEmptyString(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim()
  ) {
    throw invalidReleaseResponse(`${path} must be a non-empty string`);
  }
  return value;
}

function readHttpsUrl(value: unknown, path: string): string {
  if (typeof value !== "string" || value !== value.trim()) {
    throw invalidReleaseResponse(`${path} must be an HTTPS URL`);
  }

  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname.length === 0 ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.hash.length > 0
    ) {
      throw new Error("unsupported URL");
    }
  } catch (error) {
    throw invalidReleaseResponse(`${path} must be an HTTPS URL`, error);
  }

  return value;
}

function readNullableIsoDate(value: unknown, path: string): string | null {
  if (value === null) {
    return null;
  }
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value) ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== `${value.slice(0, -1)}.000Z`
  ) {
    throw invalidReleaseResponse(`${path} must be null or an ISO date string`);
  }
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") {
    throw invalidReleaseResponse(`${path} must be a boolean`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidReleaseResponse(reason: string, cause?: unknown): AlriError {
  return new AlriError(`Invalid llama.cpp GitHub release response: ${reason}.`, {
    code: "stateInvalid",
    cause,
    hint: "The GitHub response did not match the expected release schema.",
  });
}
