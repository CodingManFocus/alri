import { posix } from "node:path";

import { archiveInvalid } from "./archiveError.js";

const windowsDrivePattern = /^[a-zA-Z]:/u;

export interface SafeSymlinkTarget {
  readonly linkTarget: string;
  readonly resolvedEntryPath: string;
}

export function normalizeArchiveEntryPath(entryPath: string): string {
  rejectNul(entryPath, "entry path");

  const portablePath = entryPath.replaceAll("\\", "/");
  if (portablePath.startsWith("/") || windowsDrivePattern.test(portablePath)) {
    throw archiveInvalid(`Archive entry has an absolute path: ${entryPath}`);
  }

  const segments: string[] = [];
  for (const segment of portablePath.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      throw archiveInvalid(`Archive entry escapes its destination: ${entryPath}`);
    }

    if (windowsDrivePattern.test(segment)) {
      throw archiveInvalid(`Archive entry contains a drive path: ${entryPath}`);
    }

    segments.push(segment);
  }

  return segments.join("/");
}

export function normalizeArchiveSymlinkTarget(
  entryPath: string,
  target: string,
): SafeSymlinkTarget {
  rejectNul(target, "symbolic link target");

  const portableTarget = target.replaceAll("\\", "/");
  if (
    portableTarget.startsWith("/") ||
    windowsDrivePattern.test(portableTarget)
  ) {
    throw archiveInvalid(
      `Archive symbolic link has an absolute target: ${entryPath} -> ${target}`,
    );
  }

  if (portableTarget.length === 0) {
    throw archiveInvalid(`Archive symbolic link has an empty target: ${entryPath}`);
  }

  const resolvedSegments = entryPath.split("/").slice(0, -1);
  for (const segment of portableTarget.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }

    if (segment === "..") {
      if (resolvedSegments.length === 0) {
        throw archiveInvalid(
          `Archive symbolic link escapes its destination: ${entryPath} -> ${target}`,
        );
      }

      resolvedSegments.pop();
      continue;
    }

    if (windowsDrivePattern.test(segment)) {
      throw archiveInvalid(
        `Archive symbolic link contains a drive target: ${entryPath} -> ${target}`,
      );
    }

    resolvedSegments.push(segment);
  }

  return {
    linkTarget: posix.normalize(portableTarget),
    resolvedEntryPath: resolvedSegments.join("/"),
  };
}

function rejectNul(value: string, label: string): void {
  if (value.includes("\0")) {
    throw archiveInvalid(`Archive ${label} contains a NUL byte`);
  }
}
