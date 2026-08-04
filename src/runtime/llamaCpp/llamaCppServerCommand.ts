import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { isIP } from "node:net";

import { AlriError } from "../../domain/errors.js";
import type { RuntimeInstallManifest } from "../../domain/installation.js";
import type { CommandSpec } from "../../domain/process.js";
import { assertManagedLlamaCppServeVersion } from "./llamaCppManagedServeCompatibility.js";

export type LlamaCppGpuLayers = number | "auto" | "all";
export type LlamaCppFlashAttention = boolean | "auto";
export type LlamaCppSplitMode = "none" | "layer" | "row" | "tensor";

export interface LlamaCppServerCommandRequest {
  readonly manifest: RuntimeInstallManifest;
  readonly installationDirectory: string;
  readonly modelPath: string;
  readonly host?: string;
  readonly port?: number;
  readonly allowNetwork?: boolean;
  readonly alias?: string;
  readonly ctxSize?: number;
  readonly gpuLayers?: LlamaCppGpuLayers;
  readonly threads?: number;
  readonly threadsBatch?: number;
  readonly parallel?: number;
  readonly batchSize?: number;
  readonly ubatchSize?: number;
  readonly threadsHttp?: number;
  readonly timeoutSeconds?: number;
  readonly flashAttention?: LlamaCppFlashAttention;
  readonly splitMode?: LlamaCppSplitMode;
  readonly mainGpu?: number;
  readonly tensorSplit?: readonly number[];
  readonly device?: string | readonly string[];
  readonly mmap?: boolean;
  readonly mlock?: boolean;
  readonly continuousBatching?: boolean;
  readonly contextShift?: boolean;
  readonly warmup?: boolean;
  readonly cachePrompt?: boolean;
  readonly metrics?: boolean;
  readonly slots?: boolean;
  readonly apiKeyFile?: string;
  readonly offline?: boolean;
  readonly passthroughArguments?: readonly string[];
}

export interface LlamaCppServerLaunch {
  readonly command: CommandSpec;
  readonly host: string;
  readonly port: number;
  readonly alias: string;
  readonly modelPath: string;
  readonly apiKeyFile?: string;
}

const protectedPassthroughOptions = new Set([
  "-m",
  "--model",
  "--host",
  "--port",
  "-a",
  "--alias",
  "--api-prefix",
  "--ui",
  "--no-ui",
  "--webui",
  "--no-webui",
]);

const knownStandaloneMOptions = new Set([
  "-md",
  "-mdr",
  "-mg",
  "-mla",
  "-mm",
  "-mro",
]);

export function createLlamaCppServerCommand(
  request: LlamaCppServerCommandRequest,
): CommandSpec {
  return createLlamaCppServerLaunch(request).command;
}

export function createLlamaCppServerLaunch(
  request: LlamaCppServerCommandRequest,
): LlamaCppServerLaunch {
  validateManifest(request.manifest);
  assertManagedLlamaCppServeVersion(request.manifest.version);
  const installationDirectory = resolve(request.installationDirectory);
  const executable = selectServerExecutable(
    request.manifest,
    installationDirectory,
  );
  const modelPath = validateAbsoluteFilePath(request.modelPath, "modelPath");
  if (extname(modelPath).toLowerCase() !== ".gguf") {
    throw invalidArguments("modelPath must point to a local GGUF file.");
  }

  const host = validateHost(request.host ?? "127.0.0.1");
  if (!isLoopbackHost(host) && request.allowNetwork !== true) {
    throw invalidArguments(
      `Binding llama.cpp to non-loopback host ${host} requires allowNetwork: true.`,
      "Use the default loopback host, or explicitly allow network access.",
    );
  }

  const port = validateInteger("port", request.port ?? 8080, 1, 65_535);
  const alias = resolveAlias(request.alias, modelPath);
  const apiKeyFile =
    request.apiKeyFile === undefined
      ? undefined
      : validateAbsoluteFilePath(request.apiKeyFile, "apiKeyFile");
  const passthroughArguments = validatePassthroughArguments(
    request.passthroughArguments ?? [],
  );
  const serverArguments = [
    "--model",
    modelPath,
    "--host",
    host,
    "--port",
    String(port),
    "--alias",
    alias,
    "--no-ui",
    ...createStableOptionArguments(request, apiKeyFile),
    ...passthroughArguments,
  ];

  return {
    command: {
      executablePath: executable.path,
      arguments: executable.unified
        ? ["serve", ...serverArguments]
        : serverArguments,
      workingDirectory: installationDirectory,
    },
    host,
    port,
    alias,
    modelPath,
    ...(apiKeyFile === undefined ? {} : { apiKeyFile }),
  };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = stripIpv6Brackets(host).toLowerCase();
  if (normalized === "localhost" || normalized === "localhost.") {
    return true;
  }
  if (isIP(normalized) === 4) {
    return normalized.split(".")[0] === "127";
  }

  return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

function createStableOptionArguments(
  request: LlamaCppServerCommandRequest,
  apiKeyFile: string | undefined,
): readonly string[] {
  const arguments_: string[] = [];
  appendInteger(arguments_, "--ctx-size", "ctxSize", request.ctxSize, 0);
  appendGpuLayers(
    arguments_,
    request.gpuLayers ?? defaultGpuLayers(request.manifest),
  );
  appendInteger(arguments_, "--threads", "threads", request.threads, 1);
  appendInteger(
    arguments_,
    "--threads-batch",
    "threadsBatch",
    request.threadsBatch,
    1,
  );
  appendInteger(arguments_, "--parallel", "parallel", request.parallel, 1);
  appendInteger(arguments_, "--batch-size", "batchSize", request.batchSize, 1);
  appendInteger(
    arguments_,
    "--ubatch-size",
    "ubatchSize",
    request.ubatchSize,
    1,
  );
  appendInteger(
    arguments_,
    "--threads-http",
    "threadsHttp",
    request.threadsHttp,
    1,
  );
  appendInteger(
    arguments_,
    "--timeout",
    "timeoutSeconds",
    request.timeoutSeconds,
    1,
  );
  appendFlashAttention(arguments_, request.flashAttention);
  appendValue(arguments_, "--split-mode", request.splitMode);
  appendInteger(arguments_, "--main-gpu", "mainGpu", request.mainGpu, 0);
  appendTensorSplit(arguments_, request.tensorSplit);
  appendDevice(arguments_, request.device);
  appendBooleanPair(arguments_, request.mmap, "--mmap", "--no-mmap");
  if (request.mlock === true) {
    arguments_.push("--mlock");
  }
  appendBooleanPair(
    arguments_,
    request.continuousBatching,
    "--cont-batching",
    "--no-cont-batching",
  );
  appendBooleanPair(
    arguments_,
    request.contextShift,
    "--context-shift",
    "--no-context-shift",
  );
  appendBooleanPair(arguments_, request.warmup, "--warmup", "--no-warmup");
  appendBooleanPair(
    arguments_,
    request.cachePrompt,
    "--cache-prompt",
    "--no-cache-prompt",
  );
  if (request.metrics === true) {
    arguments_.push("--metrics");
  }
  appendBooleanPair(arguments_, request.slots, "--slots", "--no-slots");
  if (apiKeyFile !== undefined) {
    arguments_.push("--api-key-file", apiKeyFile);
  }
  if (request.offline === true) {
    arguments_.push("--offline");
  }

  return arguments_;
}

function defaultGpuLayers(
  manifest: RuntimeInstallManifest,
): LlamaCppGpuLayers | undefined {
  return manifest.platform === "darwin" && manifest.backend === "cpu"
    ? 0
    : undefined;
}

function selectServerExecutable(
  manifest: RuntimeInstallManifest,
  installationDirectory: string,
): { readonly path: string; readonly unified: boolean } {
  const unified = manifest.executables.llama;
  if (unified !== undefined) {
    return {
      path: resolveManagedExecutable(installationDirectory, unified),
      unified: true,
    };
  }

  const standalone = manifest.executables.server;
  if (standalone !== undefined) {
    return {
      path: resolveManagedExecutable(installationDirectory, standalone),
      unified: false,
    };
  }

  throw new AlriError(
    "The selected llama.cpp installation has neither llama nor llama-server.",
    {
      code: "serverNotFound",
      hint: "Reinstall a current llama.cpp release artifact.",
    },
  );
}

function resolveManagedExecutable(
  installationDirectory: string,
  executable: string,
): string {
  const executablePath = resolve(
    installationDirectory,
    ...executable.split("/"),
  );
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

  return executablePath;
}

function validateManifest(manifest: RuntimeInstallManifest): void {
  if (manifest.runtime !== "llama.cpp") {
    throw new AlriError(
      `Cannot create a llama.cpp server command from ${manifest.runtime}.`,
      { code: "unsupportedRuntime" },
    );
  }
}

function validateAbsoluteFilePath(value: string, name: string): string {
  if (!isAbsolute(value)) {
    throw invalidArguments(`${name} must be an absolute path.`);
  }
  if (value.includes("\0")) {
    throw invalidArguments(`${name} cannot contain a null byte.`);
  }

  return resolve(value);
}

function validateHost(value: string): string {
  const host = value.trim();
  if (
    host.length === 0 ||
    /[\s/?#]/u.test(host) ||
    host.includes("://") ||
    (host.includes(":") && isIP(stripIpv6Brackets(host)) !== 6)
  ) {
    throw invalidArguments(`Invalid server host: ${value}`);
  }

  return stripIpv6Brackets(host);
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function resolveAlias(alias: string | undefined, modelPath: string): string {
  const resolved =
    alias === undefined ? basename(modelPath, extname(modelPath)) : alias.trim();
  if (
    resolved.length === 0 ||
    resolved.includes(",") ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(resolved)
  ) {
    throw invalidArguments(
      "alias must be non-empty and cannot contain commas or control characters.",
    );
  }

  return resolved;
}

function validatePassthroughArguments(
  values: readonly string[],
): readonly string[] {
  const result = [...values];
  for (const value of result) {
    if (value.includes("\0")) {
      throw invalidArguments("Passthrough arguments cannot contain a null byte.");
    }
    const option = value.split("=", 1)[0];
    if (option !== undefined && isProtectedPassthroughOption(option)) {
      throw invalidArguments(
        `${option} is managed by ALRI and cannot be overridden after --.`,
      );
    }
  }

  return result;
}

function isProtectedPassthroughOption(option: string): boolean {
  if (protectedPassthroughOptions.has(option)) {
    return true;
  }
  if (option.startsWith("-a") && option.length > 2) {
    return true;
  }

  return (
    option.startsWith("-m") &&
    option.length > 2 &&
    !knownStandaloneMOptions.has(option)
  );
}

function appendInteger(
  target: string[],
  option: string,
  name: string,
  value: number | undefined,
  minimum: number,
): void {
  if (value === undefined) {
    return;
  }
  target.push(option, String(validateInteger(name, value, minimum)));
}

function appendGpuLayers(
  target: string[],
  value: LlamaCppGpuLayers | undefined,
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value === "number") {
    target.push(
      "--n-gpu-layers",
      String(validateInteger("gpuLayers", value, 0)),
    );
    return;
  }
  target.push("--n-gpu-layers", value);
}

function appendFlashAttention(
  target: string[],
  value: LlamaCppFlashAttention | undefined,
): void {
  if (value === undefined) {
    return;
  }
  target.push(
    "--flash-attn",
    value === "auto" ? "auto" : value ? "on" : "off",
  );
}

function appendValue(
  target: string[],
  option: string,
  value: string | undefined,
): void {
  if (value !== undefined) {
    target.push(option, value);
  }
}

function appendTensorSplit(
  target: string[],
  value: readonly number[] | undefined,
): void {
  if (value === undefined) {
    return;
  }
  if (
    value.length === 0 ||
    value.some((item) => !Number.isFinite(item) || item < 0)
  ) {
    throw invalidArguments(
      "tensorSplit must contain one or more non-negative finite numbers.",
    );
  }
  target.push("--tensor-split", value.join(","));
}

function appendDevice(
  target: string[],
  value: string | readonly string[] | undefined,
): void {
  if (value === undefined) {
    return;
  }
  const device = (typeof value === "string" ? value : value.join(",")).trim();
  if (device.length === 0 || device.includes("\0")) {
    throw invalidArguments("device must be a non-empty device list.");
  }
  target.push("--device", device);
}

function appendBooleanPair(
  target: string[],
  value: boolean | undefined,
  enabledOption: string,
  disabledOption: string,
): void {
  if (value !== undefined) {
    target.push(value ? enabledOption : disabledOption);
  }
}

function validateInteger(
  name: string,
  value: number,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw invalidArguments(
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }

  return value;
}

function invalidArguments(message: string, hint?: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    ...(hint === undefined ? {} : { hint }),
  });
}
