import {
  access,
  lstat,
  mkdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";

import type {
  PythonRuntimeFileSystem,
  PythonRuntimePathKind,
} from "./pythonRuntimeTypes.js";

export class NodePythonRuntimeFileSystem implements PythonRuntimeFileSystem {
  public async pathExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  public async getPathKind(path: string): Promise<PythonRuntimePathKind> {
    try {
      const status = await lstat(path);
      if (status.isSymbolicLink()) {
        return "symbolicLink";
      }
      if (status.isDirectory()) {
        return "directory";
      }
      if (status.isFile()) {
        return "file";
      }
      return "other";
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return "missing";
      }
      throw error;
    }
  }

  public async isExecutableFile(path: string): Promise<boolean> {
    try {
      const status = await stat(path);
      return status.isFile() && (status.mode & 0o111) !== 0;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  public async realPath(path: string): Promise<string> {
    return realpath(path);
  }

  public async readSymbolicLink(path: string): Promise<string> {
    return readlink(path);
  }

  public async ensureDirectory(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
  }

  public async removeDirectory(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  public async removePath(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  public async createDirectorySymbolicLink(
    target: string,
    path: string,
  ): Promise<void> {
    await symlink(target, path, "dir");
  }

  public async renamePath(
    sourcePath: string,
    destinationPath: string,
  ): Promise<void> {
    await rename(sourcePath, destinationPath);
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
