import { isAbsolute, relative, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { RuntimeInstallManifest } from "../../domain/installation.js";
import type { CommandSpec } from "../../domain/process.js";

export interface LlamaCppToolCommandRequest {
  readonly manifest: RuntimeInstallManifest;
  readonly installationDirectory: string;
  readonly tool: string;
  readonly arguments?: readonly string[];
}

export function listLlamaCppTools(
  manifest: RuntimeInstallManifest,
): readonly string[] {
  assertLlamaCppManifest(manifest);
  return Object.keys(manifest.executables).sort((left, right) =>
    left.localeCompare(right, "en"),
  );
}

export function createLlamaCppToolCommand(
  request: LlamaCppToolCommandRequest,
): CommandSpec {
  assertLlamaCppManifest(request.manifest);
  const tool = request.tool.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(tool)) {
    throw invalidArguments(`Invalid llama.cpp tool name: ${request.tool}`);
  }

  const relativeExecutable = request.manifest.executables[tool];
  if (relativeExecutable === undefined) {
    const tools = listLlamaCppTools(request.manifest);
    throw new AlriError(`llama.cpp tool is not installed: ${tool}`, {
      code: "runtimeNotInstalled",
      hint:
        tools.length === 0
          ? "Reinstall llama.cpp from an official release artifact."
          : `Installed tools: ${tools.join(", ")}`,
    });
  }

  const installationDirectory = resolve(request.installationDirectory);
  const executablePath = resolve(
    installationDirectory,
    ...relativeExecutable.split("/"),
  );
  assertContainedPath(installationDirectory, executablePath);
  const arguments_ = [...(request.arguments ?? [])];
  if (arguments_.some((argument) => argument.includes("\u0000"))) {
    throw invalidArguments("Tool arguments cannot contain a null byte.");
  }

  return {
    executablePath,
    arguments: arguments_,
    workingDirectory: installationDirectory,
  };
}

function assertLlamaCppManifest(manifest: RuntimeInstallManifest): void {
  if (manifest.runtime !== "llama.cpp") {
    throw new AlriError(
      `Cannot run llama.cpp tools from a ${manifest.runtime} installation.`,
      { code: "unsupportedRuntime" },
    );
  }
}

function assertContainedPath(
  installationDirectory: string,
  executablePath: string,
): void {
  const relativePath = relative(installationDirectory, executablePath);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(relativePath)
  ) {
    throw new AlriError(
      "The selected llama.cpp executable is outside its installation directory.",
      { code: "stateInvalid" },
    );
  }
}

function invalidArguments(message: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
  });
}
