import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { AlriError } from "../domain/errors.js";

export class JsonFileStore<T> {
  public constructor(private readonly filePath: string) {}

  public async read(defaultValue: T): Promise<T> {
    try {
      const contents = await readFile(this.filePath, "utf8");
      return JSON.parse(contents) as T;
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return defaultValue;
      }

      if (error instanceof SyntaxError) {
        throw new AlriError(`State file is not valid JSON: ${this.filePath}`, {
          code: "stateInvalid",
          cause: error,
          hint: "Move the invalid file aside and run the command again.",
        });
      }

      throw error;
    }
  }

  public async write(value: T): Promise<void> {
    const parentDirectory = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(parentDirectory, { recursive: true });

    try {
      await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      await rename(temporaryPath, this.filePath);
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

