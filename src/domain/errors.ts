export type AlriErrorCode =
  | "invalidArguments"
  | "unsupportedPlatform"
  | "unsupportedRuntime"
  | "runtimeNotInstalled"
  | "runtimeInstallFailed"
  | "modelNotFound"
  | "downloadFailed"
  | "integrityMismatch"
  | "archiveInvalid"
  | "serverStartFailed"
  | "serverNotFound"
  | "cancelled"
  | "stateInvalid"
  | "unexpected";

export interface AlriErrorOptions {
  readonly code: AlriErrorCode;
  readonly exitCode?: number;
  readonly cause?: unknown;
  readonly hint?: string;
}

export class AlriError extends Error {
  public readonly code: AlriErrorCode;
  public readonly exitCode: number;
  public readonly hint: string | undefined;

  public constructor(message: string, options: AlriErrorOptions) {
    super(message, { cause: options.cause });
    this.name = "AlriError";
    this.code = options.code;
    this.exitCode = options.exitCode ?? 1;
    this.hint = options.hint;
  }
}

export function toAlriError(error: unknown): AlriError {
  if (error instanceof AlriError) {
    return error;
  }

  if (error instanceof Error) {
    return new AlriError(error.message, {
      code: "unexpected",
      cause: error,
    });
  }

  return new AlriError(String(error), {
    code: "unexpected",
    cause: error,
  });
}
