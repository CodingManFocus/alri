import { AlriError } from "../../domain/errors.js";

export interface InstalledPythonPackage {
  readonly distributionVersion: string;
  readonly moduleAvailable: boolean;
  readonly implementation: string;
  readonly pythonVersion: string;
  readonly versionInfo: readonly [number, number, number];
  readonly prefix: string;
  readonly basePrefix: string;
}

export function parseInstalledPythonPackage(
  stdout: string,
): InstalledPythonPackage {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch (error) {
    throw new AlriError(
      `The package verification command returned invalid JSON: ${errorMessage(error)}`,
      { code: "runtimeInstallFailed", cause: error },
    );
  }

  if (!isObject(value)) {
    throw invalidPackageProbe();
  }
  const versionInfo = value.versionInfo;
  if (
    !isNonEmptyString(value.distributionVersion) ||
    typeof value.moduleAvailable !== "boolean" ||
    !isNonEmptyString(value.implementation) ||
    !isNonEmptyString(value.pythonVersion) ||
    !Array.isArray(versionInfo) ||
    versionInfo.length !== 3 ||
    !versionInfo.every(isNonNegativeInteger) ||
    !isNonEmptyString(value.prefix) ||
    !isNonEmptyString(value.basePrefix)
  ) {
    throw invalidPackageProbe();
  }

  const major = versionInfo[0];
  const minor = versionInfo[1];
  const patch = versionInfo[2];
  if (major === undefined || minor === undefined || patch === undefined) {
    throw invalidPackageProbe();
  }

  return {
    distributionVersion: value.distributionVersion,
    moduleAvailable: value.moduleAvailable,
    implementation: value.implementation,
    pythonVersion: value.pythonVersion,
    versionInfo: [major, minor, patch],
    prefix: value.prefix,
    basePrefix: value.basePrefix,
  };
}

function invalidPackageProbe(): AlriError {
  return new AlriError(
    "The package verification command returned invalid fields.",
    { code: "runtimeInstallFailed" },
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
