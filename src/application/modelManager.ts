import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { AlriError } from "../domain/errors.js";
import {
  assertModelName,
  formatHuggingFaceReference,
  normalizeSha256,
  parseModelReference,
  type ModelRecord,
  type ModelReference,
  type ResolvedModel,
} from "../domain/model.js";
import type { AppPaths } from "../infrastructure/appPaths.js";
import { FileLock } from "../infrastructure/fileLock.js";
import {
  HttpClient,
  type DownloadProgressCallback,
  type DownloadResult,
} from "../infrastructure/http/index.js";
import { GgufInspector } from "../infrastructure/model/ggufInspector.js";
import {
  HuggingFaceModelClient,
  type HuggingFaceFileResolution,
} from "../infrastructure/model/huggingFaceModelClient.js";
import { ModelBlobStore } from "../infrastructure/model/modelBlobStore.js";
import { calculateFileSha256 } from "../infrastructure/model/modelFileHasher.js";
import {
  ModelRegistry,
  modelNameConflict,
} from "../infrastructure/model/modelRegistry.js";

export interface RegisterModelRequest {
  readonly name: string;
  readonly reference: string;
  readonly copy?: boolean;
  readonly force?: boolean;
  readonly expectedSha256?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: DownloadProgressCallback;
}

export interface ResolveModelOptions {
  readonly expectedSha256?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: DownloadProgressCallback;
}

type ModelHttpClient = Pick<HttpClient, "getJson" | "downloadFile">;

export interface ModelManagerDependencies {
  readonly paths: Pick<AppPaths, "modelsDirectory">;
  readonly httpClient?: ModelHttpClient;
  readonly registry?: ModelRegistry;
  readonly blobStore?: ModelBlobStore;
  readonly ggufInspector?: GgufInspector;
  readonly huggingFaceClient?: HuggingFaceModelClient;
  readonly environment?: NodeJS.ProcessEnv;
  readonly workingDirectory?: string;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export class ModelManager {
  private readonly httpClient: ModelHttpClient;
  private readonly registry: ModelRegistry;
  private readonly blobStore: ModelBlobStore;
  private readonly ggufInspector: GgufInspector;
  private readonly huggingFaceClient: HuggingFaceModelClient;
  private readonly workingDirectory: string;
  private readonly now: () => Date;
  private readonly createId: () => string;

  public constructor(dependencies: ModelManagerDependencies) {
    this.httpClient = dependencies.httpClient ?? new HttpClient();
    this.registry =
      dependencies.registry ??
      new ModelRegistry(dependencies.paths.modelsDirectory);
    this.blobStore =
      dependencies.blobStore ??
      new ModelBlobStore(dependencies.paths.modelsDirectory);
    this.ggufInspector = dependencies.ggufInspector ?? new GgufInspector();
    this.huggingFaceClient =
      dependencies.huggingFaceClient ??
      new HuggingFaceModelClient(this.httpClient, {
        ...(dependencies.environment === undefined
          ? {}
          : { environment: dependencies.environment }),
      });
    this.workingDirectory = dependencies.workingDirectory ?? process.cwd();
    this.now = dependencies.now ?? (() => new Date());
    this.createId = dependencies.createId ?? randomUUID;
  }

  public async register(request: RegisterModelRequest): Promise<ModelRecord> {
    assertModelName(request.name);
    throwIfAborted(request.signal);
    const existing = await this.registry.get(request.name);
    if (existing !== undefined && request.force !== true) {
      throw modelNameConflict(request.name);
    }

    const reference = parseModelReference(
      request.reference,
      this.workingDirectory,
    );
    if (reference.kind === "registered") {
      throw new AlriError(
        `Cannot register ${request.reference} because it is another registered model name.`,
        {
          code: "invalidArguments",
          exitCode: 2,
          hint:
            "Use a local GGUF path, an HTTP(S) URL, owner/repository@quantization, or an explicit hf:// reference.",
        },
      );
    }
    if (reference.kind !== "local" && request.copy === true) {
      throw new AlriError("--copy is only valid for local model files.", {
        code: "invalidArguments",
        exitCode: 2,
      });
    }

    const resolved =
      reference.kind === "local"
        ? await this.resolveLocal(reference, {
            copy: request.copy === true,
            ...(request.expectedSha256 === undefined
              ? {}
              : { expectedSha256: request.expectedSha256 }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          })
        : await this.resolveRemote(reference, {
            ...(request.expectedSha256 === undefined
              ? {}
              : { expectedSha256: request.expectedSha256 }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
            ...(request.onProgress === undefined
              ? {}
              : { onProgress: request.onProgress }),
          });

    const record: ModelRecord = {
      schemaVersion: 1,
      name: request.name,
      sourceKind: resolved.sourceKind,
      source: resolved.source,
      localPath: resolved.localPath,
      managed: resolved.managed,
      sha256: resolved.sha256,
      byteLength: resolved.byteLength,
      ggufVersion: resolved.ggufVersion,
      registeredAt: this.now().toISOString(),
    };
    await this.registry.storeModel(record, { force: request.force === true });
    return record;
  }

  public async resolve(
    referenceValue: string,
    options: ResolveModelOptions = {},
  ): Promise<ResolvedModel> {
    throwIfAborted(options.signal);
    const reference = parseModelReference(
      referenceValue,
      this.workingDirectory,
    );

    if (reference.kind === "registered") {
      return await this.resolveRegistered(reference, options);
    }
    if (reference.kind === "local") {
      return await this.resolveLocal(reference, {
        copy: false,
        ...(options.expectedSha256 === undefined
          ? {}
          : { expectedSha256: options.expectedSha256 }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    }

    return await this.resolveRemote(reference, options);
  }

  public async list(): Promise<readonly ModelRecord[]> {
    return await this.registry.list();
  }

  private async resolveRegistered(
    reference: Extract<ModelReference, { readonly kind: "registered" }>,
    options: ResolveModelOptions,
  ): Promise<ResolvedModel> {
    throwIfAborted(options.signal);
    const record = await this.registry.get(reference.name);
    if (record === undefined) {
      throw new AlriError(`Registered model was not found: ${reference.name}`, {
        code: "modelNotFound",
        hint: "Register the model first or provide a local/remote reference.",
      });
    }

    if (record.managed) {
      const expectedPath = resolve(this.blobStore.getBlobPath(record.sha256));
      if (resolve(record.localPath) !== expectedPath) {
        throw new AlriError(
          `Managed model path is not content-addressed: ${record.localPath}`,
          { code: "stateInvalid" },
        );
      }
      if (!(await this.blobStore.hasBlob(record.sha256))) {
        throw new AlriError(`Managed model blob is missing: ${record.localPath}`, {
          code: "modelNotFound",
          hint: "Resolve the remote source again or register the model again.",
        });
      }
    }

    const info = await this.ggufInspector.inspect(record.localPath);
    if (info.byteLength !== record.byteLength || info.version !== record.ggufVersion) {
      throw new AlriError(
        `Registered model changed after registration: ${reference.name}`,
        {
          code: "integrityMismatch",
          hint: record.managed
            ? "Move the invalid managed blob aside and download it again."
            : "Register the local model again after confirming the file is trusted.",
        },
      );
    }

    const expectedSha256 = normalizeOptionalSha256(options.expectedSha256);
    if (
      expectedSha256 !== undefined &&
      expectedSha256 !== record.sha256
    ) {
      throw new AlriError(
        `Requested SHA-256 does not match the registered model ${reference.name}.`,
        { code: "integrityMismatch" },
      );
    }
    const actualSha256 = await calculateFileSha256(
      record.localPath,
      options.signal,
    );
    requireMatchingSha256(actualSha256, record.sha256, record.localPath);

    return {
      schemaVersion: 1,
      reference: reference.original,
      name: record.name,
      sourceKind: record.sourceKind,
      source: record.source,
      localPath: record.localPath,
      managed: record.managed,
      sha256: actualSha256,
      byteLength: info.byteLength,
      ggufVersion: info.version,
    };
  }

  private async resolveLocal(
    reference: Extract<ModelReference, { readonly kind: "local" }>,
    options: {
      readonly copy: boolean;
      readonly expectedSha256?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<ResolvedModel> {
    throwIfAborted(options.signal);
    const expectedSha256 = normalizeOptionalSha256(options.expectedSha256);
    const info = await this.ggufInspector.inspect(reference.path);

    if (!options.copy) {
      const sha256 = await calculateFileSha256(reference.path, options.signal);
      if (expectedSha256 !== undefined) {
        requireMatchingSha256(sha256, expectedSha256, reference.path);
      }

      return {
        schemaVersion: 1,
        reference: reference.original,
        sourceKind: "local",
        source: reference.path,
        localPath: reference.path,
        managed: false,
        sha256,
        byteLength: info.byteLength,
        ggufVersion: info.version,
      };
    }

    await this.blobStore.ensureDirectories();
    const temporaryPath = this.blobStore.getTemporaryPath(this.createId());
    try {
      await this.blobStore.copyToTemporary(
        reference.path,
        temporaryPath,
        options.signal,
      );
      throwIfAborted(options.signal);
      const copiedInfo = await this.ggufInspector.inspect(temporaryPath);
      const sha256 = await calculateFileSha256(temporaryPath, options.signal);
      if (expectedSha256 !== undefined) {
        requireMatchingSha256(sha256, expectedSha256, reference.path);
      }
      const localPath = await this.blobStore.adoptTemporary(
        temporaryPath,
        sha256,
      );
      return {
        schemaVersion: 1,
        reference: reference.original,
        sourceKind: "local",
        source: reference.path,
        localPath,
        managed: true,
        sha256,
        byteLength: copiedInfo.byteLength,
        ggufVersion: copiedInfo.version,
      };
    } finally {
      await this.blobStore.removeTemporary(temporaryPath);
    }
  }

  private async resolveRemote(
    reference: Extract<
      ModelReference,
      { readonly kind: "http" | "huggingFace" }
    >,
    options: ResolveModelOptions,
  ): Promise<ResolvedModel> {
    const source =
      reference.kind === "http"
        ? reference.url
        : formatHuggingFaceReference(reference);
    const userSha256 = normalizeOptionalSha256(options.expectedSha256);
    await this.blobStore.ensureDirectories();
    const sourceKey = createHash("sha256").update(source).digest("hex");
    const lock = await FileLock.acquire(
      this.blobStore.getDownloadLockPath(sourceKey),
    );

    try {
      throwIfAborted(options.signal);
      let huggingFaceResolution: HuggingFaceFileResolution | undefined;
      let expectedSha256 = userSha256;
      if (reference.kind === "huggingFace") {
        huggingFaceResolution = await this.huggingFaceClient.resolveFile(
          reference,
          options.signal,
        );
        if (
          userSha256 !== undefined &&
          huggingFaceResolution.expectedSha256 !== undefined &&
          userSha256 !== huggingFaceResolution.expectedSha256
        ) {
          throw new AlriError(
            `User-provided SHA-256 does not match Hugging Face LFS metadata for ${source}.`,
            { code: "integrityMismatch" },
          );
        }
        expectedSha256 ??= huggingFaceResolution.expectedSha256;
      }

      if (
        expectedSha256 !== undefined &&
        (await this.blobStore.hasBlob(expectedSha256))
      ) {
        const blobPath = this.blobStore.getBlobPath(expectedSha256);
        await this.blobStore.verifyExistingBlob(
          blobPath,
          expectedSha256,
          options.signal,
        );
        const info = await this.ggufInspector.inspect(blobPath);
        if (
          huggingFaceResolution?.expectedSize !== undefined &&
          info.byteLength !== huggingFaceResolution.expectedSize
        ) {
          throw new AlriError(
            `Managed model size does not match Hugging Face LFS metadata: ${blobPath}`,
            { code: "integrityMismatch" },
          );
        }
        return createRemoteResolution(
          reference,
          source,
          blobPath,
          expectedSha256,
          info.byteLength,
          info.version,
        );
      }

      const temporaryPath = this.blobStore.getTemporaryPath(this.createId());
      try {
        const result = await this.downloadRemote(
          reference,
          huggingFaceResolution,
          temporaryPath,
          options,
          userSha256,
        );
        const info = await this.ggufInspector.inspect(temporaryPath);
        const localPath = await this.blobStore.adoptTemporary(
          temporaryPath,
          result.sha256,
        );
        return createRemoteResolution(
          reference,
          source,
          localPath,
          result.sha256,
          info.byteLength,
          info.version,
        );
      } finally {
        await this.blobStore.removeTemporary(temporaryPath);
      }
    } finally {
      await lock.release();
    }
  }

  private async downloadRemote(
    reference: Extract<
      ModelReference,
      { readonly kind: "http" | "huggingFace" }
    >,
    huggingFaceResolution: HuggingFaceFileResolution | undefined,
    temporaryPath: string,
    options: ResolveModelOptions,
    userSha256: string | undefined,
  ): Promise<DownloadResult> {
    if (reference.kind === "huggingFace") {
      if (huggingFaceResolution === undefined) {
        throw new AlriError("Hugging Face resolution is missing.", {
          code: "unexpected",
        });
      }
      return await this.huggingFaceClient.downloadFile(
        huggingFaceResolution,
        temporaryPath,
        {
          ...(userSha256 === undefined
            ? {}
            : { expectedSha256: userSha256 }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.onProgress === undefined
            ? {}
            : { onProgress: options.onProgress }),
        },
      );
    }

    return await this.httpClient.downloadFile(reference.url, temporaryPath, {
      ...(userSha256 === undefined ? {} : { expectedSha256: userSha256 }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onProgress === undefined
        ? {}
        : { onProgress: options.onProgress }),
    });
  }
}

function createRemoteResolution(
  reference: Extract<
    ModelReference,
    { readonly kind: "http" | "huggingFace" }
  >,
  source: string,
  localPath: string,
  sha256: string,
  byteLength: number,
  ggufVersion: number,
): ResolvedModel {
  return {
    schemaVersion: 1,
    reference: reference.original,
    sourceKind: reference.kind,
    source,
    localPath,
    managed: true,
    sha256,
    byteLength,
    ggufVersion,
  };
}

function normalizeOptionalSha256(value: string | undefined): string | undefined {
  return value === undefined ? undefined : normalizeSha256(value);
}

function requireMatchingSha256(
  actualSha256: string,
  expectedSha256: string,
  filePath: string,
): void {
  if (actualSha256 !== expectedSha256) {
    throw new AlriError(
      `Model SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, received ${actualSha256}.`,
      { code: "integrityMismatch" },
    );
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new AlriError("Model operation was cancelled.", {
          code: "downloadFailed",
        });
  }
}
