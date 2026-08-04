import { chmod, mkdir, lstat, open, symlink, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";

import { archiveInvalid } from "./archiveError.js";
import {
  normalizeArchiveEntryPath,
  normalizeArchiveSymlinkTarget,
} from "./archivePath.js";

type WriteChunk = (chunk: Uint8Array) => Promise<void>;

export class SafeArchiveFileSystem {
  readonly #rootDirectory: string;
  readonly #directoryModes = new Map<string, number>();
  readonly #createdSymlinks = new Set<string>();

  public constructor(destinationDirectory: string) {
    this.#rootDirectory = resolve(destinationDirectory);
  }

  public async initialize(): Promise<void> {
    await mkdir(this.#rootDirectory, { recursive: true, mode: 0o755 });
    const rootStats = await lstat(this.#rootDirectory);
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
      throw archiveInvalid(
        `Archive destination is not a real directory: ${this.#rootDirectory}`,
      );
    }
  }

  public async createDirectory(entryPath: string, mode: number): Promise<void> {
    const normalizedPath = normalizeArchiveEntryPath(entryPath);
    if (normalizedPath.length === 0) {
      return;
    }

    await this.#ensureDirectory(normalizedPath);
    this.#directoryModes.set(normalizedPath, sanitizeMode(mode));
  }

  public async writeFile(
    entryPath: string,
    mode: number,
    writeContents: (writeChunk: WriteChunk) => Promise<void>,
  ): Promise<void> {
    const normalizedPath = normalizeArchiveEntryPath(entryPath);
    if (normalizedPath.length === 0) {
      throw archiveInvalid("Archive contains a file with an empty path");
    }

    await this.#ensureParentDirectory(normalizedPath);
    const outputPath = this.#entryOutputPath(normalizedPath);
    let fileHandle: FileHandle;
    try {
      fileHandle = await open(outputPath, "wx", 0o600);
    } catch (error) {
      throw archiveInvalid(
        `Archive file cannot be created safely: ${normalizedPath}`,
        error,
      );
    }

    let completed = false;
    try {
      await writeContents(async (chunk) => {
        await writeAll(fileHandle, chunk);
      });
      await fileHandle.chmod(sanitizeMode(mode));
      completed = true;
    } finally {
      await fileHandle.close().catch(() => undefined);
      if (!completed) {
        await unlink(outputPath).catch(() => undefined);
      }
    }
  }

  public async createSymbolicLink(
    entryPath: string,
    target: string,
  ): Promise<void> {
    const normalizedPath = normalizeArchiveEntryPath(entryPath);
    if (normalizedPath.length === 0) {
      throw archiveInvalid("Archive contains a symbolic link with an empty path");
    }

    const safeTarget = normalizeArchiveSymlinkTarget(normalizedPath, target);
    await this.#ensureParentDirectory(normalizedPath);
    await this.#assertTargetDoesNotTraverseSymlinks(
      safeTarget.resolvedEntryPath,
    );

    const outputPath = this.#entryOutputPath(normalizedPath);
    try {
      await symlink(safeTarget.linkTarget, outputPath);
    } catch (error) {
      throw archiveInvalid(
        `Archive symbolic link cannot be created safely: ${normalizedPath}`,
        error,
      );
    }

    this.#createdSymlinks.add(normalizedPath);
  }

  public async finalize(): Promise<void> {
    const directories = [...this.#directoryModes.entries()].sort(
      ([leftPath], [rightPath]) => pathDepth(rightPath) - pathDepth(leftPath),
    );

    for (const [entryPath, mode] of directories) {
      const outputPath = this.#entryOutputPath(entryPath);
      const stats = await lstat(outputPath);
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw archiveInvalid(
          `Archive directory changed during extraction: ${entryPath}`,
        );
      }

      try {
        await chmod(outputPath, mode);
      } catch (error) {
        throw archiveInvalid(
          `Archive directory mode cannot be preserved: ${entryPath}`,
          error,
        );
      }
    }
  }

  async #ensureParentDirectory(entryPath: string): Promise<void> {
    const parentPath = entryPath.split("/").slice(0, -1).join("/");
    if (parentPath.length > 0) {
      await this.#ensureDirectory(parentPath);
    }
  }

  async #ensureDirectory(entryPath: string): Promise<void> {
    let currentPath = this.#rootDirectory;
    for (const segment of entryPath.split("/")) {
      currentPath = join(currentPath, segment);
      let stats;
      try {
        stats = await lstat(currentPath);
      } catch (error) {
        if (!isNotFoundError(error)) {
          throw error;
        }

        try {
          await mkdir(currentPath, { mode: 0o755 });
        } catch (mkdirError) {
          if (!isAlreadyExistsError(mkdirError)) {
            throw mkdirError;
          }
        }
        stats = await lstat(currentPath);
      }

      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw archiveInvalid(
          `Archive path traverses a non-directory: ${entryPath}`,
        );
      }
    }
  }

  async #assertTargetDoesNotTraverseSymlinks(
    resolvedEntryPath: string,
  ): Promise<void> {
    if (resolvedEntryPath.length === 0) {
      return;
    }

    let currentEntryPath = "";
    let currentOutputPath = this.#rootDirectory;
    const segments = resolvedEntryPath.split("/");
    for (const [index, segment] of segments.entries()) {
      currentEntryPath =
        currentEntryPath.length === 0
          ? segment
          : `${currentEntryPath}/${segment}`;
      currentOutputPath = join(currentOutputPath, segment);

      try {
        const stats = await lstat(currentOutputPath);
        if (stats.isSymbolicLink()) {
          const isFinalTarget = index === segments.length - 1;
          if (
            !isFinalTarget ||
            !this.#createdSymlinks.has(currentEntryPath)
          ) {
            throw archiveInvalid(
              `Archive symbolic link target traverses another link: ${resolvedEntryPath}`,
            );
          }
        }
      } catch (error) {
        if (isNotFoundError(error)) {
          return;
        }

        throw error;
      }
    }
  }

  #entryOutputPath(entryPath: string): string {
    return join(this.#rootDirectory, ...entryPath.split("/"));
  }
}

async function writeAll(fileHandle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const result = await fileHandle.write(
      chunk,
      offset,
      chunk.byteLength - offset,
      null,
    );
    if (result.bytesWritten === 0) {
      throw archiveInvalid("Archive extraction made no progress writing a file");
    }

    offset += result.bytesWritten;
  }
}

function sanitizeMode(mode: number): number {
  return mode & 0o777;
}

function pathDepth(entryPath: string): number {
  return entryPath.split("/").length;
}

function isNotFoundError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error) && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): error is NodeJS.ErrnoException {
  return isNodeError(error) && error.code === "EEXIST";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
