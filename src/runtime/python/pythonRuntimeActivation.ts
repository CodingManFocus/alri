import {
  basename,
  dirname,
  isAbsolute,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { PythonRuntimeFileSystem } from "./pythonRuntimeTypes.js";

export type PythonVirtualEnvironmentAliasState =
  | { readonly kind: "missing" }
  | {
      readonly kind: "managedLink";
      readonly linkTarget: string;
      readonly environmentDirectory: string;
      readonly realEnvironmentDirectory: string;
    }
  | {
      readonly kind: "legacyDirectory";
      readonly realEnvironmentDirectory: string;
    };

export interface PythonRuntimeActivationRequest<Result> {
  readonly fileSystem: PythonRuntimeFileSystem;
  readonly aliasPath: string;
  readonly environmentsDirectory: string;
  readonly candidateDirectory: string;
  readonly nextLinkPath: string;
  readonly backupPath: string;
  readonly expectedPreviousState: PythonVirtualEnvironmentAliasState;
  readonly validateActivated: () => Promise<Result>;
}

export async function inspectPythonVirtualEnvironmentAlias(
  fileSystem: PythonRuntimeFileSystem,
  aliasPath: string,
  environmentsDirectory: string,
): Promise<PythonVirtualEnvironmentAliasState> {
  const pathKind = await fileSystem.getPathKind(aliasPath);
  if (pathKind === "missing") {
    return { kind: "missing" };
  }
  if (pathKind === "directory") {
    return {
      kind: "legacyDirectory",
      realEnvironmentDirectory: await fileSystem.realPath(aliasPath),
    };
  }
  if (pathKind !== "symbolicLink") {
    throw invalidAlias(
      aliasPath,
      `expected a managed relative symbolic link or legacy directory, found ${pathKind}`,
    );
  }

  const linkTarget = await fileSystem.readSymbolicLink(aliasPath);
  const environmentDirectory = requireManagedRelativeTarget(
    aliasPath,
    environmentsDirectory,
    linkTarget,
  );
  const realEnvironmentDirectory = await assertManagedPythonEnvironmentDirectory(
    fileSystem,
    environmentsDirectory,
    environmentDirectory,
  );
  return {
    kind: "managedLink",
    linkTarget,
    environmentDirectory,
    realEnvironmentDirectory,
  };
}

export async function assertNoPendingPythonRuntimeTransaction(
  fileSystem: PythonRuntimeFileSystem,
  nextLinkPath: string,
  backupPath: string,
): Promise<void> {
  await requireUnusedTransactionPath(fileSystem, nextLinkPath);
  await requireUnusedTransactionPath(fileSystem, backupPath);
}

export async function assertManagedPythonEnvironmentsRoot(
  fileSystem: PythonRuntimeFileSystem,
  environmentsDirectory: string,
): Promise<string> {
  if ((await fileSystem.getPathKind(environmentsDirectory)) !== "directory") {
    throw invalidAlias(
      environmentsDirectory,
      "managed environments root must be a real directory",
    );
  }
  const rootRealPath = await fileSystem.realPath(environmentsDirectory);
  if (normalize(rootRealPath) !== normalize(environmentsDirectory)) {
    throw invalidAlias(
      environmentsDirectory,
      "managed environments root must use its canonical path without symbolic-link ancestors",
    );
  }
  return rootRealPath;
}

export async function assertManagedPythonEnvironmentDirectory(
  fileSystem: PythonRuntimeFileSystem,
  environmentsDirectory: string,
  environmentDirectory: string,
): Promise<string> {
  const rootRealPath = await assertManagedPythonEnvironmentsRoot(
    fileSystem,
    environmentsDirectory,
  );
  if ((await fileSystem.getPathKind(environmentDirectory)) !== "directory") {
    throw invalidAlias(
      environmentDirectory,
      "managed environment target must be a real directory",
    );
  }

  const environmentRealPath = await fileSystem.realPath(environmentDirectory);
  const relativeRealPath = relative(rootRealPath, environmentRealPath);
  if (
    relativeRealPath.length === 0 ||
    relativeRealPath === ".." ||
    relativeRealPath.startsWith(`..${sep}`) ||
    isAbsolute(relativeRealPath)
  ) {
    throw invalidAlias(
      environmentDirectory,
      "managed environment target escapes its environments root",
    );
  }
  return environmentRealPath;
}

export async function activatePythonVirtualEnvironment<Result>(
  request: PythonRuntimeActivationRequest<Result>,
): Promise<Result> {
  requireSafeTransactionPaths(
    request.aliasPath,
    request.nextLinkPath,
    request.backupPath,
  );
  const candidateRealPath = await assertManagedPythonEnvironmentDirectory(
    request.fileSystem,
    request.environmentsDirectory,
    request.candidateDirectory,
  );
  const relativeTarget = relative(
    dirname(request.aliasPath),
    request.candidateDirectory,
  );
  const resolvedTarget = requireManagedRelativeTarget(
    request.aliasPath,
    request.environmentsDirectory,
    relativeTarget,
  );
  if (resolvedTarget !== normalize(request.candidateDirectory)) {
    throw invalidAlias(
      request.aliasPath,
      "candidate target does not resolve to the planned environment",
    );
  }

  const previousState = await inspectPythonVirtualEnvironmentAlias(
    request.fileSystem,
    request.aliasPath,
    request.environmentsDirectory,
  );
  if (!sameAliasState(previousState, request.expectedPreviousState)) {
    throw invalidAlias(
      request.aliasPath,
      "alias changed after the installation transaction began",
    );
  }
  if (previousState.kind === "legacyDirectory") {
    throw invalidAlias(
      request.aliasPath,
      "legacy directories require explicit manual migration and are never overwritten automatically",
    );
  }
  await assertNoPendingPythonRuntimeTransaction(
    request.fileSystem,
    request.nextLinkPath,
    request.backupPath,
  );

  let nextLinkCreated = false;
  let backupLinkCreated = false;
  let aliasActivated = false;
  let result: Result;
  try {
    await request.fileSystem.createDirectorySymbolicLink(
      relativeTarget,
      request.nextLinkPath,
    );
    nextLinkCreated = true;

    if (previousState.kind === "managedLink") {
      await request.fileSystem.createDirectorySymbolicLink(
        previousState.linkTarget,
        request.backupPath,
      );
      backupLinkCreated = true;
    }
    await request.fileSystem.renamePath(
      request.nextLinkPath,
      request.aliasPath,
    );
    nextLinkCreated = false;
    aliasActivated = true;

    const activatedState = await inspectPythonVirtualEnvironmentAlias(
      request.fileSystem,
      request.aliasPath,
      request.environmentsDirectory,
    );
    if (
      activatedState.kind !== "managedLink" ||
      activatedState.realEnvironmentDirectory !== candidateRealPath
    ) {
      throw invalidAlias(
        request.aliasPath,
        "activated link does not resolve to the planned environment",
      );
    }
    result = await request.validateActivated();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    if (backupLinkCreated) {
      await captureFailure(
        () => request.fileSystem.renamePath(
          request.backupPath,
          request.aliasPath,
        ),
        rollbackErrors,
      );
      backupLinkCreated = false;
    } else if (aliasActivated) {
      await captureFailure(
        () => request.fileSystem.removePath(request.aliasPath),
        rollbackErrors,
      );
      aliasActivated = false;
    }
    if (nextLinkCreated) {
      await captureFailure(
        () => request.fileSystem.removePath(request.nextLinkPath),
        rollbackErrors,
      );
    }
    if (rollbackErrors.length > 0) {
      throw new AlriError(
        `Unable to activate the Python runtime and fully restore ${request.aliasPath}.`,
        {
          code: "stateInvalid",
          cause: new AggregateError(
            [error, ...rollbackErrors],
            "Python runtime activation and rollback failed",
          ),
          hint: `Inspect ${request.aliasPath} and ${request.backupPath}; do not remove the backup until the previous environment is restored.`,
        },
      );
    }
    throw new AlriError(
      `Unable to activate the Python runtime at ${request.aliasPath}.`,
      {
        code: "runtimeInstallFailed",
        cause: error,
        hint:
          previousState.kind === "missing"
            ? "The candidate environment was not activated. Inspect filesystem permissions and retry."
            : "The previous virtual environment was restored. Inspect filesystem permissions and retry.",
      },
    );
  }

  try {
    await cleanupPreviousEnvironment(request, previousState);
  } catch (error) {
    throw new AlriError(
      `Activated the Python runtime at ${request.aliasPath}, but could not clean its previous environment.`,
      {
        code: "stateInvalid",
        cause: error,
        hint: `The new environment is active. Inspect ${request.backupPath} before removing any previous managed environment.`,
      },
    );
  }
  return result;
}

async function cleanupPreviousEnvironment<Result>(
  request: PythonRuntimeActivationRequest<Result>,
  previousState: PythonVirtualEnvironmentAliasState,
): Promise<void> {
  if (previousState.kind === "managedLink") {
    await request.fileSystem.removePath(request.backupPath);
  }
}

function requireManagedRelativeTarget(
  aliasPath: string,
  environmentsDirectory: string,
  linkTarget: string,
): string {
  const normalizedTarget = normalize(linkTarget);
  const targetSegments = normalizedTarget.split(sep);
  if (
    linkTarget !== normalizedTarget ||
    isAbsolute(linkTarget) ||
    targetSegments.length !== 2 ||
    targetSegments[0] !== "environments" ||
    !isSafeId(targetSegments[1])
  ) {
    throw invalidAlias(
      aliasPath,
      "symbolic link target must be environments/<safe-id>",
    );
  }
  const resolvedTarget = resolve(dirname(aliasPath), linkTarget);
  if (dirname(resolvedTarget) !== normalize(environmentsDirectory)) {
    throw invalidAlias(aliasPath, "symbolic link target escapes ALRI storage");
  }
  return resolvedTarget;
}

async function requireUnusedTransactionPath(
  fileSystem: PythonRuntimeFileSystem,
  path: string,
): Promise<void> {
  if ((await fileSystem.getPathKind(path)) !== "missing") {
    throw new AlriError(`Python runtime transaction path already exists: ${path}.`, {
      code: "stateInvalid",
      hint: "Inspect the path and remove it only after confirming no installation or recovery is active.",
    });
  }
}

async function captureFailure(
  operation: () => Promise<void>,
  failures: unknown[],
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    failures.push(error);
  }
}

function isSafeId(value: string | undefined): value is string {
  return value !== undefined && /^[a-zA-Z0-9_-]{1,128}$/u.test(value);
}

function sameAliasState(
  first: PythonVirtualEnvironmentAliasState,
  second: PythonVirtualEnvironmentAliasState,
): boolean {
  if (first.kind !== second.kind) {
    return false;
  }
  if (first.kind === "missing" && second.kind === "missing") {
    return true;
  }
  if (
    first.kind === "legacyDirectory" &&
    second.kind === "legacyDirectory"
  ) {
    return first.realEnvironmentDirectory === second.realEnvironmentDirectory;
  }
  return (
    first.kind === "managedLink" &&
    second.kind === "managedLink" &&
    first.linkTarget === second.linkTarget &&
    first.realEnvironmentDirectory === second.realEnvironmentDirectory
  );
}

function requireSafeTransactionPaths(
  aliasPath: string,
  nextLinkPath: string,
  backupPath: string,
): void {
  if (
    dirname(nextLinkPath) !== dirname(aliasPath) ||
    dirname(backupPath) !== dirname(aliasPath) ||
    basename(nextLinkPath) !== ".venv.next" ||
    basename(backupPath) !== ".venv.backup"
  ) {
    throw invalidAlias(
      aliasPath,
      "transaction links must be safe siblings with one matching operation ID",
    );
  }
}

function invalidAlias(path: string, reason: string): AlriError {
  return new AlriError(`Invalid Python runtime alias at ${path}: ${reason}.`, {
    code: "stateInvalid",
    hint: "Do not follow or remove unrecognized links. Inspect the installation directory before retrying.",
  });
}
