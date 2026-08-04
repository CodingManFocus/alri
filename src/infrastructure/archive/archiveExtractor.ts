import { archiveInvalid, normalizeArchiveError } from "./archiveError.js";
import { SafeArchiveFileSystem } from "./safeArchiveFileSystem.js";
import { extractTarGzip } from "./tarExtractor.js";
import { extractZip } from "./zipExtractor.js";

export type SupportedArchiveFormat = "tarGzip" | "zip";

export async function extractArchive(
  archivePath: string,
  destinationDirectory: string,
): Promise<void> {
  try {
    const format = detectArchiveFormat(archivePath);
    const destination = new SafeArchiveFileSystem(destinationDirectory);
    await destination.initialize();

    switch (format) {
      case "tarGzip":
        await extractTarGzip(archivePath, destination);
        break;
      case "zip":
        await extractZip(archivePath, destination);
        break;
    }

    await destination.finalize();
  } catch (error) {
    throw normalizeArchiveError(error, archivePath);
  }
}

export function detectArchiveFormat(archivePath: string): SupportedArchiveFormat {
  const lowerPath = archivePath.toLowerCase();
  if (lowerPath.endsWith(".tar.gz") || lowerPath.endsWith(".tgz")) {
    return "tarGzip";
  }
  if (lowerPath.endsWith(".zip")) {
    return "zip";
  }
  throw archiveInvalid(`Unsupported archive format: ${archivePath}`);
}
