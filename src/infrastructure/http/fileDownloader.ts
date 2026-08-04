import { createHash } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

import { AlriError } from "../../domain/errors.js";

import type {
  DownloadProgressCallback,
  DownloadResult,
} from "./types.js";

export interface FileDownloadRequest {
  readonly expectedSha256: string | undefined;
  readonly expectedSize: number | undefined;
  readonly filePath: string;
  readonly finalUrl: URL;
  readonly onProgress: DownloadProgressCallback | undefined;
  readonly response: Response;
}

export async function downloadResponseToFile(
  request: FileDownloadRequest,
): Promise<DownloadResult> {
  const partialPath = `${request.filePath}.part`;
  const hash = createHash("sha256");
  const totalBytes =
    request.expectedSize ?? parseContentLength(request.response);
  let downloadedBytes = 0;
  let completed = false;
  let fileHandle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    await rm(partialPath, { force: true });
    fileHandle = await open(partialPath, "wx", 0o600);
    reportProgress(request.onProgress, downloadedBytes, totalBytes);

    if (request.response.body !== null) {
      const reader = request.response.body.getReader();

      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) {
            break;
          }

          hash.update(result.value);
          await writeAll(fileHandle, result.value);
          downloadedBytes += result.value.byteLength;
          reportProgress(request.onProgress, downloadedBytes, totalBytes);
        }
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {
          // Preserve the original stream or file error.
        }

        throw error;
      } finally {
        reader.releaseLock();
      }
    }

    await fileHandle.close();
    fileHandle = undefined;

    const sha256 = hash.digest("hex");
    verifySize(downloadedBytes, request.expectedSize, request.finalUrl);
    verifySha256(sha256, request.expectedSha256, request.finalUrl);

    await rename(partialPath, request.filePath);
    completed = true;

    return {
      filePath: request.filePath,
      finalUrl: request.finalUrl.href,
      sha256,
      size: downloadedBytes,
    };
  } finally {
    if (fileHandle !== undefined) {
      try {
        await fileHandle.close();
      } catch {
        // Preserve the error that interrupted the download.
      }
    }

    if (!completed) {
      await rm(partialPath, { force: true });
    }
  }
}

async function writeAll(
  fileHandle: Awaited<ReturnType<typeof open>>,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;

  while (offset < bytes.byteLength) {
    const { bytesWritten } = await fileHandle.write(
      bytes,
      offset,
      bytes.byteLength - offset,
    );

    if (bytesWritten === 0) {
      throw new Error("Could not make progress while writing the download.");
    }

    offset += bytesWritten;
  }
}

function verifySize(
  actualSize: number,
  expectedSize: number | undefined,
  url: URL,
): void {
  if (expectedSize !== undefined && actualSize !== expectedSize) {
    throw new AlriError(
      `Downloaded size mismatch for ${url.href}: expected ${expectedSize} bytes, received ${actualSize} bytes.`,
      { code: "integrityMismatch" },
    );
  }
}

function verifySha256(
  actualSha256: string,
  expectedSha256: string | undefined,
  url: URL,
): void {
  if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
    throw new AlriError(
      `Downloaded SHA-256 mismatch for ${url.href}: expected ${expectedSha256}, received ${actualSha256}.`,
      { code: "integrityMismatch" },
    );
  }
}

function parseContentLength(response: Response): number | undefined {
  const header = response.headers.get("content-length");
  if (header === null || !/^\d+$/.test(header)) {
    return undefined;
  }

  const size = Number(header);
  return Number.isSafeInteger(size) ? size : undefined;
}

function reportProgress(
  onProgress: DownloadProgressCallback | undefined,
  downloadedBytes: number,
  totalBytes: number | undefined,
): void {
  onProgress?.({ downloadedBytes, totalBytes });
}
