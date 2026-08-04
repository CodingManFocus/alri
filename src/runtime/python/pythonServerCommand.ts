import { isIP } from "node:net";
import { isAbsolute, resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { ShellFreeCommandSpec } from "./pythonRuntimeTypes.js";

export type PythonServerDataType =
  | "auto"
  | "bfloat16"
  | "float"
  | "float16"
  | "float32"
  | "half";

export interface PythonServerCommonOptions {
  readonly model: string;
  readonly host?: string;
  readonly port?: number;
  readonly allowNetwork?: boolean;
  readonly tensorParallelSize?: number;
  readonly servedModelName?: string;
  readonly trustRemoteCode?: boolean;
  readonly dataType?: PythonServerDataType;
  readonly extraArgs?: readonly string[];
  readonly workingDirectory?: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export function appendPythonServerCommonArguments(
  arguments_: string[],
  options: PythonServerCommonOptions,
): void {
  const host = requireHost(options.host ?? "127.0.0.1");
  if (!isLoopbackHost(host) && options.allowNetwork !== true) {
    throw invalidServerOption(
      `binding to non-loopback host ${host} requires allowNetwork: true`,
    );
  }
  arguments_.push("--host", host);
  if (options.port !== undefined) {
    arguments_.push(
      "--port",
      String(requireIntegerInRange(options.port, 1, 65_535, "port")),
    );
  }
  if (options.tensorParallelSize !== undefined) {
    arguments_.push(
      "--tensor-parallel-size",
      String(
        requireIntegerInRange(
          options.tensorParallelSize,
          1,
          Number.MAX_SAFE_INTEGER,
          "tensorParallelSize",
        ),
      ),
    );
  }
  if (options.servedModelName !== undefined) {
    arguments_.push(
      "--served-model-name",
      requireText(options.servedModelName, "servedModelName"),
    );
  }
  if (options.trustRemoteCode === true) {
    arguments_.push("--trust-remote-code");
  }
  if (options.dataType !== undefined) {
    arguments_.push("--dtype", options.dataType);
  }
}

export function appendExtraArguments(
  arguments_: string[],
  extraArguments: readonly string[] | undefined,
  protectedOptions: ReadonlySet<string> = commonProtectedOptions,
): void {
  if (extraArguments === undefined) {
    return;
  }

  for (const argument of extraArguments) {
    if (argument.includes("\0")) {
      throw invalidServerOption("extraArgs must not contain NUL characters");
    }
    const optionName = argument.split("=", 1)[0];
    if (optionName !== undefined && protectedOptions.has(optionName)) {
      throw invalidServerOption(
        `extraArgs cannot override managed option ${optionName}`,
      );
    }
    arguments_.push(argument);
  }
}

export function createShellFreeServerCommand(
  executablePath: string,
  arguments_: readonly string[],
  options: Pick<PythonServerCommonOptions, "workingDirectory" | "environment">,
): ShellFreeCommandSpec {
  const normalizedExecutablePath = requireAbsolutePath(
    executablePath,
    "server executable path",
  );
  const environment = validateEnvironment(options.environment);
  return {
    executablePath: normalizedExecutablePath,
    arguments: arguments_,
    ...(options.workingDirectory === undefined
      ? {}
      : {
          workingDirectory: requireAbsolutePath(
            options.workingDirectory,
            "workingDirectory",
          ),
        }),
    ...(environment === undefined ? {} : { environment }),
    shell: false,
  };
}

export function requireModel(value: string): string {
  return requireText(value, "model");
}

export function requireFraction(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw invalidServerOption(`${name} must be greater than 0 and at most 1`);
  }
  return value;
}

export function requirePositiveInteger(value: number, name: string): number {
  return requireIntegerInRange(value, 1, Number.MAX_SAFE_INTEGER, name);
}

export function requireText(value: string, name: string): string {
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(normalized)
  ) {
    throw invalidServerOption(
      `${name} must be non-empty and contain no control characters`,
    );
  }
  return normalized;
}

export function combineProtectedOptions(
  additionalOptions: readonly string[],
): ReadonlySet<string> {
  return new Set([...commonProtectedOptions, ...additionalOptions]);
}

const commonProtectedOptions = new Set([
  "--host",
  "--port",
  "--tensor-parallel-size",
  "--tp-size",
  "--tp",
  "-tp",
  "--served-model-name",
  "--trust-remote-code",
  "--dtype",
]);

function requireHost(value: string): string {
  const host = requireText(value, "host");
  if (/[\s/?#]/u.test(host) || host.includes("://")) {
    throw invalidServerOption(`invalid host ${value}`);
  }

  const hasOpeningBracket = host.startsWith("[");
  const hasClosingBracket = host.endsWith("]");
  if (hasOpeningBracket || hasClosingBracket) {
    const normalized = stripIpv6Brackets(host);
    if (
      !hasOpeningBracket ||
      !hasClosingBracket ||
      isIP(normalized) !== 6
    ) {
      throw invalidServerOption(`invalid host ${value}`);
    }
    return normalized;
  }
  if (
    host.includes("[") ||
    host.includes("]") ||
    (host.includes(":") && isIP(host) !== 6)
  ) {
    throw invalidServerOption(`invalid host ${value}`);
  }
  return host;
}

function isLoopbackHost(host: string): boolean {
  const normalized = stripIpv6Brackets(host).toLowerCase();
  if (normalized === "localhost" || normalized === "localhost.") {
    return true;
  }
  if (isIP(normalized) === 4) {
    return normalized.split(".")[0] === "127";
  }
  return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function requireIntegerInRange(
  value: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw invalidServerOption(
      `${name} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value;
}

function requireAbsolutePath(value: string, name: string): string {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value
  ) {
    throw invalidServerOption(
      `${name} must be a normalized absolute path with no surrounding whitespace or control characters`,
    );
  }
  return value;
}

function validateEnvironment(
  environment: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (environment === undefined) {
    return undefined;
  }

  const validated: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(name) ||
      unsafeEnvironmentNames.has(name) ||
      typeof value !== "string" ||
      value.includes("\0")
    ) {
      throw invalidServerOption(`invalid environment entry: ${name}`);
    }
    validated[name] = value;
  }
  return validated;
}

const unsafeEnvironmentNames = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function invalidServerOption(reason: string): AlriError {
  return new AlriError(`Invalid server option: ${reason}.`, {
    code: "invalidArguments",
  });
}
