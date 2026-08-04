import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  rm,
} from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { AlriError } from "../../domain/errors.js";
import { normalizeSha256 } from "../../domain/model.js";
import { calculateFileSha256 } from "./modelFileHasher.js";

export class ModelBlobStore {
  private readonly blobDirectory: string;
  private readonly temporaryDirectory: string;
  private readonly lockDirectory: string;

  public constructor(modelsDirectory: string) {
    this.blobDirectory = join(modelsDirectory, "blobs", "sha256");
    this.temporaryDirectory = join(modelsDirectory, "downloads");
    this.lockDirectory = join(modelsDirectory, "locks");
  }

  public async ensureDirectories(): Promise<void> {
    await Promise.all([
      mkdir(this.blobDirectory, { recursive: true }),
      mkdir(this.temporaryDirectory, { recursive: true }),
      mkdir(this.lockDirectory, { recursive: true }),
    ]);
  }

  public getBlobPath(sha256: string): string {
    return join(this.blobDirectory, `${normalizeSha256(sha256)}.gguf`);
  }

  public getDownloadLockPath(sourceKey: string): string {
    return join(this.lockDirectory, `${normalizeSha256(sourceKey)}.lock`);
  }

  public getTemporaryPath(operationId: string): string {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(operationId)) {
      throw new AlriError("The model operation ID is invalid.", {
        code: "invalidArguments",
      });
    }
    return join(this.temporaryDirectory, `${operationId}.gguf`);
  }

  public async copyToTemporary(
    sourcePath: string,
    temporaryPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    await this.ensureDirectories();
    signal?.throwIfAborted();
    try {
      await pipeline(
        createReadStream(sourcePath, {
          ...(signal === undefined ? {} : { signal }),
        }),
        createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
        signal === undefined ? {} : { signal },
      );
      signal?.throwIfAborted();
      await chmod(temporaryPath, 0o600);
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  }

  public async hasBlob(sha256: string): Promise<boolean> {
    const blobPath = this.getBlobPath(sha256);
    try {
      const fileStats = await lstat(blobPath);
      if (!fileStats.isFile()) {
        throw invalidBlob(blobPath, "is not a regular file");
      }
      return true;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  public async adoptTemporary(
    temporaryPath: string,
    sha256: string,
  ): Promise<string> {
    const normalizedSha256 = normalizeSha256(sha256);
    const blobPath = this.getBlobPath(normalizedSha256);
    await this.ensureDirectories();

    try {
      await link(temporaryPath, blobPath);
      await chmod(blobPath, 0o600);
      await rm(temporaryPath, { force: true });
      return blobPath;
    } catch (error) {
      if (!isNodeError(error) || error.code !== "EEXIST") {
        throw error;
      }
    }

    await this.verifyExistingBlob(blobPath, normalizedSha256);
    await rm(temporaryPath, { force: true });
    return blobPath;
  }

  public async removeTemporary(temporaryPath: string): Promise<void> {
    await rm(temporaryPath, { force: true });
    await rm(`${temporaryPath}.part`, { force: true });
  }

  public async verifyExistingBlob(
    blobPath: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const fileStats = await lstat(blobPath);
    if (!fileStats.isFile()) {
      throw invalidBlob(blobPath, "is not a regular file");
    }

    const actualSha256 = await calculateFileSha256(blobPath, signal);
    if (actualSha256 !== normalizeSha256(expectedSha256)) {
      throw invalidBlob(blobPath, "does not match its content-addressed name");
    }
  }
}

function invalidBlob(filePath: string, detail: string): AlriError {
  return new AlriError(`Managed model blob ${detail}: ${filePath}`, {
    code: "stateInvalid",
    hint: "Move the invalid blob aside and resolve the model again.",
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
