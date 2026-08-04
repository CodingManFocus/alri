import { AlriError } from "../../domain/errors.js";
import {
  normalizeSha256,
  type ModelReference,
} from "../../domain/model.js";
import type {
  DownloadProgressCallback,
  DownloadResult,
  HttpClient,
} from "../http/index.js";

type HuggingFaceReference = Extract<
  ModelReference,
  { readonly kind: "huggingFace" }
>;

export interface HuggingFaceFileResolution {
  readonly downloadUrl: string;
  readonly filePath: string;
  readonly expectedSha256?: string;
  readonly expectedSize?: number;
  readonly metadataAvailable: boolean;
}

export interface HuggingFaceDownloadOptions {
  readonly expectedSha256?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: DownloadProgressCallback;
}

export interface HuggingFaceModelClientOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly endpoint?: string;
}

type ModelHttpClient = Pick<HttpClient, "getJson" | "downloadFile">;

export class HuggingFaceModelClient {
  private readonly environment: NodeJS.ProcessEnv;
  private readonly endpoint: URL;

  public constructor(
    private readonly httpClient: ModelHttpClient,
    options: HuggingFaceModelClientOptions = {},
  ) {
    this.environment = options.environment ?? process.env;
    this.endpoint = parseEndpoint(options.endpoint ?? "https://huggingface.co");
  }

  public async resolveFile(
    reference: HuggingFaceReference,
    signal?: AbortSignal,
  ): Promise<HuggingFaceFileResolution> {
    const headers = this.createHeaders();
    const metadataUrl = this.createMetadataUrl(reference);
    let response: unknown;

    try {
      response = await this.httpClient.getJson<unknown>(metadataUrl, {
        headers,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (
        signal?.aborted === true ||
        !(error instanceof AlriError) ||
        error.code !== "downloadFailed"
      ) {
        throw error;
      }

      if ("selector" in reference) {
        throw new AlriError(
          `Could not resolve Hugging Face quantization ${reference.selector} because repository metadata is unavailable.`,
          {
            code: "downloadFailed",
            cause: error,
            hint: "Retry later or use an explicit hf://owner/repository/model.gguf reference.",
          },
        );
      }
      return {
        downloadUrl: this.createDownloadUrl(reference, reference.filePath),
        filePath: reference.filePath,
        metadataAvailable: false,
      };
    }

    const siblings = readSiblings(response);
    if (siblings === undefined) {
      if ("selector" in reference) {
        throw new AlriError(
          `Could not resolve Hugging Face quantization ${reference.selector} because repository metadata has no file list.`,
          {
            code: "downloadFailed",
            hint: "Use an explicit hf://owner/repository/model.gguf reference.",
          },
        );
      }
      return {
        downloadUrl: this.createDownloadUrl(reference, reference.filePath),
        filePath: reference.filePath,
        metadataAvailable: false,
      };
    }

    const filePath = resolveFilePath(reference, siblings);
    const file = siblings.find(
      (candidate) => readString(candidate, "rfilename") === filePath,
    );
    if (file === undefined) {
      throw new AlriError(
        `Hugging Face file was not found in ${reference.repository}@${reference.revision}: ${filePath}`,
        { code: "modelNotFound" },
      );
    }

    const lfs = readObject(file, "lfs");
    const expectedSha256 = readLfsSha256(lfs);
    const expectedSize = readNonNegativeInteger(lfs, "size");
    return {
      downloadUrl: this.createDownloadUrl(reference, filePath),
      filePath,
      ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
      ...(expectedSize === undefined ? {} : { expectedSize }),
      metadataAvailable: true,
    };
  }

  public async downloadFile(
    resolution: HuggingFaceFileResolution,
    filePath: string,
    options: HuggingFaceDownloadOptions = {},
  ): Promise<DownloadResult> {
    const userSha256 =
      options.expectedSha256 === undefined
        ? undefined
        : normalizeSha256(options.expectedSha256);
    if (
      userSha256 !== undefined &&
      resolution.expectedSha256 !== undefined &&
      userSha256 !== resolution.expectedSha256
    ) {
      throw new AlriError(
        `User-provided SHA-256 does not match Hugging Face LFS metadata for ${resolution.downloadUrl}.`,
        { code: "integrityMismatch" },
      );
    }

    const expectedSha256 = userSha256 ?? resolution.expectedSha256;
    return await this.httpClient.downloadFile(
      resolution.downloadUrl,
      filePath,
      {
        headers: this.createHeaders(),
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
        ...(resolution.expectedSize === undefined
          ? {}
          : { expectedSize: resolution.expectedSize }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined
          ? {}
          : { onProgress: options.onProgress }),
      },
    );
  }

  private createMetadataUrl(reference: HuggingFaceReference): string {
    const [owner, repository] = reference.repository.split("/");
    if (owner === undefined || repository === undefined) {
      throw new AlriError("Invalid Hugging Face repository.", {
        code: "invalidArguments",
      });
    }

    const url = new URL(
      `api/models/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/revision/${encodeURIComponent(reference.revision)}`,
      withTrailingSlash(this.endpoint),
    );
    url.searchParams.set("blobs", "true");
    return url.href;
  }

  private createDownloadUrl(
    reference: HuggingFaceReference,
    resolvedFilePath: string,
  ): string {
    const repository = reference.repository
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const filePath = resolvedFilePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return new URL(
      `${repository}/resolve/${encodeURIComponent(reference.revision)}/${filePath}`,
      withTrailingSlash(this.endpoint),
    ).href;
  }

  private createHeaders(): Headers {
    const headers = new Headers();
    const token = this.environment.HF_TOKEN?.trim();
    if (token === undefined || token.length === 0) {
      return headers;
    }
    if (/[\r\n]/u.test(token)) {
      throw new AlriError("HF_TOKEN must be a single-line value.", {
        code: "invalidArguments",
      });
    }

    headers.set("authorization", `Bearer ${token}`);
    return headers;
  }
}

function resolveFilePath(
  reference: HuggingFaceReference,
  siblings: readonly Record<string, unknown>[],
): string {
  if ("filePath" in reference) {
    return reference.filePath;
  }

  const matches = [
    ...new Set(
      siblings
        .map((candidate) => readString(candidate, "rfilename"))
        .filter((candidate): candidate is string =>
          candidate !== undefined &&
          matchesQuantization(candidate, reference.selector)
        ),
    ),
  ];
  if (matches.length === 0) {
    throw new AlriError(
      `Hugging Face quantization ${reference.selector} was not found in ${reference.repository}@${reference.revision}.`,
      {
        code: "modelNotFound",
        hint: "Check the repository file list or use an explicit hf:// reference.",
      },
    );
  }
  if (matches.length > 1) {
    throw new AlriError(
      `Hugging Face quantization ${reference.selector} is ambiguous in ${reference.repository}@${reference.revision}: ${matches.join(", ")}`,
      {
        code: "invalidArguments",
        exitCode: 2,
        hint: "Use an explicit hf:// reference to select one GGUF file.",
      },
    );
  }
  return matches[0] as string;
}

function matchesQuantization(filePath: string, selector: string): boolean {
  if (!filePath.toLowerCase().endsWith(".gguf")) {
    return false;
  }
  const fileName = filePath.split("/").at(-1);
  if (fileName === undefined) {
    return false;
  }
  const stem = fileName.slice(0, -".gguf".length).toLowerCase();
  const normalizedSelector = selector.toLowerCase();
  return (
    stem === normalizedSelector ||
    stem.endsWith(`-${normalizedSelector}`) ||
    stem.endsWith(`_${normalizedSelector}`) ||
    stem.endsWith(`.${normalizedSelector}`)
  );
}

function parseEndpoint(value: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch (error) {
    throw new AlriError("The Hugging Face endpoint is invalid.", {
      code: "invalidArguments",
      cause: error,
    });
  }

  if (
    (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") ||
    endpoint.username.length > 0 ||
    endpoint.password.length > 0 ||
    endpoint.search.length > 0 ||
    endpoint.hash.length > 0
  ) {
    throw new AlriError("The Hugging Face endpoint must be a plain HTTP(S) URL.", {
      code: "invalidArguments",
    });
  }
  return endpoint;
}

function withTrailingSlash(value: URL): URL {
  const url = new URL(value);
  url.pathname = `${url.pathname.replace(/\/$/u, "")}/`;
  return url;
}

function readSiblings(value: unknown): readonly Record<string, unknown>[] | undefined {
  if (typeof value !== "object" || value === null || !("siblings" in value)) {
    return undefined;
  }

  const siblings = value.siblings;
  if (!Array.isArray(siblings)) {
    return undefined;
  }

  return siblings.filter(
    (candidate): candidate is Record<string, unknown> =>
      typeof candidate === "object" && candidate !== null && !Array.isArray(candidate),
  );
}

function readObject(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const candidate = value[key];
  return typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : undefined;
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function readLfsSha256(
  value: Record<string, unknown> | undefined,
): string | undefined {
  const candidate = value?.sha256;
  if (typeof candidate !== "string") {
    return undefined;
  }

  try {
    return normalizeSha256(candidate);
  } catch {
    return undefined;
  }
}

function readNonNegativeInteger(
  value: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const candidate = value?.[key];
  return typeof candidate === "number" &&
    Number.isSafeInteger(candidate) &&
    candidate >= 0
    ? candidate
    : undefined;
}
