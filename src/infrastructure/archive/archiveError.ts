import { AlriError } from "../../domain/errors.js";

export function archiveInvalid(message: string, cause?: unknown): AlriError {
  if (cause === undefined) {
    return new AlriError(message, { code: "archiveInvalid" });
  }

  return new AlriError(message, {
    code: "archiveInvalid",
    cause,
  });
}

export function normalizeArchiveError(
  error: unknown,
  archivePath: string,
): AlriError {
  if (error instanceof AlriError && error.code === "archiveInvalid") {
    return error;
  }

  return archiveInvalid(`Archive is invalid: ${archivePath}`, error);
}
