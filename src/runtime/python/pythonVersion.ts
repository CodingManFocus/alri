import type { PythonVersion, PythonVersionRange } from "./pythonRuntimeTypes.js";

export function compareVersionParts(
  left: Readonly<Pick<PythonVersion, "major" | "minor">>,
  right: Readonly<Pick<PythonVersion, "major" | "minor">>,
): number {
  if (left.major !== right.major) {
    return left.major - right.major;
  }

  return left.minor - right.minor;
}

export function isPythonVersionInRange(
  version: PythonVersion,
  range: PythonVersionRange,
): boolean {
  if (compareVersionParts(version, range.minimumInclusive) < 0) {
    return false;
  }

  return (
    range.maximumExclusive === undefined ||
    compareVersionParts(version, range.maximumExclusive) < 0
  );
}

export function compareDottedVersions(left: string, right: string): number {
  const leftParts = parseDottedVersion(left);
  const rightParts = parseDottedVersion(right);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }

  return 0;
}

function parseDottedVersion(value: string): readonly number[] {
  if (!/^\d+(?:\.\d+)*$/u.test(value)) {
    throw new Error(`Invalid dotted version: ${value}`);
  }

  return value.split(".").map((part) => Number.parseInt(part, 10));
}
