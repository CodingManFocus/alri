import { open, stat } from "node:fs/promises";

import { AlriError } from "../../domain/errors.js";

export interface GgufInfo {
  readonly filePath: string;
  readonly byteLength: number;
  readonly version: number;
}

const ggufHeaderByteLength = 24;
const minimumMetadataEntryByteLength = 13n;
const minimumTensorEntryByteLength = 24n;

export class GgufInspector {
  public async inspect(filePath: string): Promise<GgufInfo> {
    let file;
    try {
      file = await open(filePath, "r");
      const header = Buffer.alloc(ggufHeaderByteLength);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (header.toString("ascii", 0, 4) !== "GGUF") {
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

      if (bytesRead !== header.length) {
        throw invalidGgufStructure(filePath, "the fixed header is truncated");
      }

      const fileStats = await stat(filePath);
      assertPlausibleStructure(header, fileStats.size, filePath);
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

function assertPlausibleStructure(
  header: Buffer,
  byteLength: number,
  filePath: string,
): void {
  const tensorCount = header.readBigUInt64LE(8);
  const metadataEntryCount = header.readBigUInt64LE(16);
  const minimumByteLength =
    BigInt(ggufHeaderByteLength) +
    tensorCount * minimumTensorEntryByteLength +
    metadataEntryCount * minimumMetadataEntryByteLength;
  if (minimumByteLength > BigInt(byteLength)) {
    throw invalidGgufStructure(
      filePath,
      "its tensor or metadata counts cannot fit in the file",
    );
  }
}

function invalidGgufStructure(filePath: string, detail: string): AlriError {
  return new AlriError(`Invalid GGUF model ${filePath}: ${detail}.`, {
    code: "modelNotFound",
    hint: "Use a complete, unmodified GGUF model file.",
  });
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
