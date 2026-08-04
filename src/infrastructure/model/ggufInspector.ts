import { open, stat } from "node:fs/promises";

import { AlriError } from "../../domain/errors.js";

export interface GgufInfo {
  readonly filePath: string;
  readonly byteLength: number;
  readonly version: number;
}

export class GgufInspector {
  public async inspect(filePath: string): Promise<GgufInfo> {
    let file;
    try {
      file = await open(filePath, "r");
      const header = Buffer.alloc(8);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || header.toString("ascii", 0, 4) !== "GGUF") {
        throw new AlriError(`File is not a GGUF model: ${filePath}`, {
          code: "modelNotFound",
          hint: "Use an unmodified GGUF model file.",
        });
      }

      const version = header.readUInt32LE(4);
      if (version < 1 || version > 3) {
        throw new AlriError(`Unsupported GGUF version ${version}: ${filePath}`, {
          code: "modelNotFound",
          hint: "Update ALRI or use a GGUF v1-v3 model.",
        });
      }

      const fileStats = await stat(filePath);
      return { filePath, byteLength: fileStats.size, version };
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        throw new AlriError(`Model file does not exist: ${filePath}`, {
          code: "modelNotFound",
          cause: error,
        });
      }
      throw error;
    } finally {
      await file?.close();
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

