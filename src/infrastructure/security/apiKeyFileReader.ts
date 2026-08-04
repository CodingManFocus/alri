import { open } from "node:fs/promises";

import { AlriError } from "../../domain/errors.js";

export interface ApiKeyFileReader {
  readFirstKey(filePath: string): Promise<string | undefined>;
}

const maximumApiKeyFileBytes = 64 * 1024;

export class SecureApiKeyFileReader implements ApiKeyFileReader {
  public async readFirstKey(filePath: string): Promise<string | undefined> {
    let file;
    try {
      file = await open(filePath, "r");
      const stats = await file.stat();
      if (!stats.isFile()) {
        throw invalidApiKeyFile(filePath, "is not a regular file");
      }

      const contents = await readBounded(file, filePath);
      const text = decodeUtf8(contents, filePath);
      for (const line of text.split("\n")) {
        if (line.length === 0 || line.startsWith("#")) {
          continue;
        }
        if (!/^[\x20-\x7e]+$/u.test(line)) {
          throw invalidApiKeyFile(
            filePath,
            "contains a key with control or non-ASCII characters",
          );
        }
        return line;
      }
      return undefined;
    } catch (error) {
      if (error instanceof AlriError) {
        throw error;
      }
      throw new AlriError(`Unable to read the llama.cpp API key file ${filePath}.`, {
        code: "serverStartFailed",
        cause: error,
        hint: "Ensure the file is readable and contains one API key per line.",
      });
    } finally {
      await file?.close().catch(() => undefined);
    }
  }
}

interface ReadableFile {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
}

async function readBounded(
  file: ReadableFile,
  filePath: string,
): Promise<Buffer> {
  const buffer = Buffer.alloc(maximumApiKeyFileBytes + 1);
  let bytesRead = 0;
  while (bytesRead < buffer.length) {
    const result = await file.read(
      buffer,
      bytesRead,
      buffer.length - bytesRead,
      bytesRead,
    );
    if (result.bytesRead === 0) {
      break;
    }
    bytesRead += result.bytesRead;
  }
  if (bytesRead > maximumApiKeyFileBytes) {
    throw invalidApiKeyFile(
      filePath,
      `is larger than ${maximumApiKeyFileBytes} bytes`,
    );
  }
  return buffer.subarray(0, bytesRead);
}

function decodeUtf8(contents: Buffer, filePath: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(contents);
  } catch (error) {
    throw new AlriError(`The llama.cpp API key file ${filePath} is not UTF-8.`, {
      code: "serverStartFailed",
      cause: error,
    });
  }
}

function invalidApiKeyFile(filePath: string, reason: string): AlriError {
  return new AlriError(`The llama.cpp API key file ${filePath} ${reason}.`, {
    code: "serverStartFailed",
    hint:
      "Store one printable API key per line; empty lines and lines beginning with # are ignored.",
  });
}
