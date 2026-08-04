import { isAbsolute, parse, resolve } from "node:path";

import { DiagnosticService } from "../api/diagnosticService.js";
import { ModelService } from "../api/modelService.js";
import { createOpenAiCompatibleClient } from "../api/openAiCompatibleClient.js";
import { RuntimeService } from "../api/runtimeService.js";
import { ServerService } from "../api/serverService.js";
import type { Alri, CreateAlriOptions } from "../api/alri.js";
import { AlriError } from "../domain/errors.js";
import { createCoreServices } from "./createCoreServices.js";

export function createAlri(options: CreateAlriOptions = {}): Alri {
  validateOptions(options);
  const environment: NodeJS.ProcessEnv = { ...process.env };
  if (options.rootDirectory !== undefined) {
    environment.ALRI_HOME = options.rootDirectory;
  }
  if (options.githubToken !== undefined) {
    environment.GITHUB_TOKEN = options.githubToken;
  }
  if (options.huggingFaceToken !== undefined) {
    environment.HF_TOKEN = options.huggingFaceToken;
  }
  const core = createCoreServices({
    environment,
    ...(options.workingDirectory === undefined
      ? {}
      : { workingDirectory: options.workingDirectory }),
  });
  const runtimes = new RuntimeService({
    llamaCppInstaller: core.llamaCppInstaller,
    llamaCppSourceInstaller: core.llamaCppSourceInstaller,
    llamaCppAutoBackendSelector: core.llamaCppAutoBackendSelector,
    pythonRuntimeManager: core.pythonRuntimeManager,
    installationStore: core.installationStore,
  });
  const models = new ModelService(core.modelManager);
  const servers = new ServerService({
    installationStore: core.installationStore,
    modelManager: core.modelManager,
    llamaCppForegroundServer: core.llamaCppForegroundServer,
    pythonRuntimeForegroundServer: core.pythonRuntimeForegroundServer,
  });
  const diagnostics = new DiagnosticService(core.doctorService);

  return Object.freeze({
    paths: core.paths,
    runtimes,
    models,
    servers,
    diagnostics,
    createInferenceClient: createOpenAiCompatibleClient,
  });
}

function validateOptions(options: CreateAlriOptions): void {
  if (
    typeof options !== "object" ||
    options === null ||
    Array.isArray(options)
  ) {
    throw invalidOptions("options must be an object");
  }
  const supportedKeys = new Set([
    "rootDirectory",
    "workingDirectory",
    "githubToken",
    "huggingFaceToken",
  ]);
  for (const key in options) {
    if (!Object.hasOwn(options, key)) {
      throw invalidOptions(`inherited option ${key} is not supported`);
    }
  }
  for (const key of supportedKeys) {
    if (key in options && !Object.hasOwn(options, key)) {
      throw invalidOptions(`inherited option ${key} is not supported`);
    }
  }
  const unsupportedKey = Object.keys(options).find(
    (key) => !supportedKeys.has(key),
  );
  if (unsupportedKey !== undefined) {
    throw invalidOptions(`unsupported option ${unsupportedKey}`);
  }
  if (options.rootDirectory !== undefined) {
    requireManagedRoot(options.rootDirectory);
  }
  if (options.workingDirectory !== undefined) {
    requireNormalizedAbsolutePath(
      options.workingDirectory,
      "workingDirectory",
      true,
    );
  }
  if (options.githubToken !== undefined) {
    requireToken(options.githubToken, "githubToken");
  }
  if (options.huggingFaceToken !== undefined) {
    requireToken(options.huggingFaceToken, "huggingFaceToken");
  }
}

function requireManagedRoot(value: string): void {
  requireNormalizedAbsolutePath(value, "rootDirectory", false);
}

function requireNormalizedAbsolutePath(
  value: string,
  name: string,
  allowFilesystemRoot: boolean,
): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value ||
    (!allowFilesystemRoot && parse(value).root === value)
  ) {
    throw invalidOptions(
      `${name} must be a normalized absolute path${allowFilesystemRoot ? "" : " below a filesystem root"}`,
    );
  }
}

function requireToken(value: string, name: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 16 * 1024 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw invalidOptions(
      `${name} must be a non-empty single-line value without surrounding whitespace`,
    );
  }
}

function invalidOptions(reason: string): AlriError {
  return new AlriError(`Invalid ALRI options: ${reason}.`, {
    code: "invalidArguments",
  });
}
