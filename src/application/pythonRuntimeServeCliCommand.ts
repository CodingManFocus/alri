import type { CliArguments } from "../cli/argumentParser.js";
import type { CliOutput } from "../cli/output.js";
import { AlriError } from "../domain/errors.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { withProcessCancellation } from "../infrastructure/process/processCancellation.js";
import type { PythonServerDataType } from "../runtime/python/pythonServerCommand.js";
import type { PythonRuntimeName } from "../runtime/python/pythonRuntimeTypes.js";
import type {
  PythonRuntimeForegroundServer,
  PythonRuntimeForegroundServerRequest,
} from "./pythonRuntimeForegroundServer.js";

type InstallationSelector = Pick<RuntimeInstallationStore, "getSelected">;
type ForegroundServer = Pick<PythonRuntimeForegroundServer, "run">;

const commonOptions = [
  "allowNetwork",
  "dtype",
  "help",
  "host",
  "json",
  "port",
  "runtime",
  "servedModelName",
  "startupTimeout",
  "tensorParallelSize",
  "trustRemoteCode",
  "version",
] as const;

const dataTypes = new Set<PythonServerDataType>([
  "auto",
  "bfloat16",
  "float",
  "float16",
  "float32",
  "half",
]);

export class PythonRuntimeServeCliCommand {
  public constructor(
    private readonly output: CliOutput,
    private readonly installationStore: InstallationSelector,
    private readonly foregroundServer: ForegroundServer,
  ) {}

  public async run(
    arguments_: CliArguments,
    runtime: PythonRuntimeName,
  ): Promise<void> {
    arguments_.assertOnlyOptions(
      runtime === "sglang"
        ? [
            ...commonOptions,
            "contextLength",
            "disableCudaGraph",
            "memoryFractionStatic",
          ]
        : [
            ...commonOptions,
            "generationConfig",
            "gpuMemoryUtilization",
            "maxModelLength",
          ],
    );
    if (arguments_.passthrough.length > 0) {
      throw invalidArguments(
        `${displayName(runtime)} serving does not accept passthrough arguments yet.`,
      );
    }
    if (arguments_.positionals.length !== 2) {
      throw invalidArguments(
        arguments_.positionals[1] === undefined
          ? "A Python runtime model reference is required."
          : `Unexpected argument: ${arguments_.positionals.slice(2).join(" ")}`,
      );
    }

    const installation = await this.installationStore.getSelected(runtime);
    if (installation === undefined) {
      throw new AlriError(`No selected ${displayName(runtime)} installation was found.`, {
        code: "runtimeNotInstalled",
        hint: `Run alri install ${runtime} first.`,
      });
    }

    const model = arguments_.positionals[1] as string;
    const host = arguments_.getString("host");
    const servedModelName = arguments_.getString("servedModelName");
    const dataType = optionalDataType(arguments_);
    const commonRequest = {
      manifest: installation.manifest,
      installationDirectory: installation.directory,
      model,
      ...(host === undefined ? {} : { host }),
      ...optionalInteger(arguments_, "port", 1, 65_535),
      ...optionalInteger(arguments_, "tensorParallelSize", 1),
      ...optionalInteger(
        arguments_,
        "startupTimeout",
        1,
        2_147_483_647,
        "startupTimeoutMilliseconds",
      ),
      ...(servedModelName === undefined ? {} : { servedModelName }),
      ...(dataType === undefined ? {} : { dataType }),
      ...(arguments_.has("trustRemoteCode")
        ? { trustRemoteCode: arguments_.getBoolean("trustRemoteCode") }
        : {}),
      allowNetwork: arguments_.getBoolean("allowNetwork"),
    } as const;
    const request: PythonRuntimeForegroundServerRequest =
      runtime === "sglang"
        ? {
            runtime,
            ...commonRequest,
            ...optionalInteger(arguments_, "contextLength", 1),
            ...optionalFraction(arguments_, "memoryFractionStatic"),
            ...(arguments_.has("disableCudaGraph")
              ? {
                  disableCudaGraph:
                    arguments_.getBoolean("disableCudaGraph"),
                }
              : {}),
          }
        : {
            runtime,
            ...commonRequest,
            ...optionalInteger(arguments_, "maxModelLength", 1),
            ...optionalFraction(arguments_, "gpuMemoryUtilization"),
            ...(arguments_.getString("generationConfig") === undefined
              ? {}
              : {
                  generationConfig: arguments_.getString(
                    "generationConfig",
                  ) as string,
                }),
          };

    const exit = await withProcessCancellation(async (signal) =>
      this.foregroundServer.run({
        ...request,
        signal,
        onReady: (ready) => {
          const baseUrl = formatServerUrl(ready.host, ready.port);
          if (this.output.isJson) {
            this.output.data({
              event: "ready",
              runtime,
              version: installation.manifest.version,
              model: ready.model,
              ...(servedModelName === undefined ? {} : { servedModelName }),
              baseUrl,
              healthEndpoint: ready.endpoint,
              startupMilliseconds: ready.elapsedMilliseconds,
            });
            return;
          }
          this.output.success(`${displayName(runtime)} is ready at ${baseUrl}`);
        },
      }),
    );

    assertSuccessfulExit(exit, displayName(runtime));
  }
}

function optionalInteger(
  arguments_: CliArguments,
  option: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
  property = option,
): Readonly<Record<string, number>> {
  const value = arguments_.getString(option);
  if (value === undefined) {
    return {};
  }
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw invalidArguments(`--${toKebabCase(option)} must be an integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw invalidArguments(
      `--${toKebabCase(option)} must be between ${minimum} and ${maximum}.`,
    );
  }
  return { [property]: parsed };
}

function optionalFraction(
  arguments_: CliArguments,
  option: string,
): Readonly<Record<string, number>> {
  const value = arguments_.getString(option);
  if (value === undefined) {
    return {};
  }
  const parsed = Number(value);
  if (
    !/^(?:0(?:\.\d+)?|1(?:\.0*)?|\.\d+)$/u.test(value) ||
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > 1
  ) {
    throw invalidArguments(
      `--${toKebabCase(option)} must be greater than 0 and at most 1.`,
    );
  }
  return { [option]: parsed };
}

function optionalDataType(
  arguments_: CliArguments,
): PythonServerDataType | undefined {
  const value = arguments_.getString("dtype");
  if (value === undefined) {
    return undefined;
  }
  if (!dataTypes.has(value as PythonServerDataType)) {
    throw invalidArguments(
      `--dtype must be one of: ${[...dataTypes].join(", ")}.`,
    );
  }
  return value as PythonServerDataType;
}

function assertSuccessfulExit(
  exit: { readonly exitCode: number | null; readonly signal: NodeJS.Signals | null },
  runtime: string,
): void {
  if (exit.exitCode !== null && exit.exitCode !== 0) {
    throw new AlriError(`${runtime} server exited with code ${exit.exitCode}.`, {
      code: "serverStartFailed",
      exitCode: normalizeExitCode(exit.exitCode),
    });
  }
  if (
    exit.signal !== null &&
    exit.signal !== "SIGINT" &&
    exit.signal !== "SIGTERM"
  ) {
    throw new AlriError(`${runtime} server was terminated by ${exit.signal}.`, {
      code: "serverStartFailed",
    });
  }
}

function displayName(runtime: PythonRuntimeName): "SGLang" | "vLLM" {
  return runtime === "sglang" ? "SGLang" : "vLLM";
}

function formatServerUrl(host: string, port: number): string {
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

function normalizeExitCode(value: number): number {
  return value >= 1 && value <= 255 ? value : 1;
}

function toKebabCase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => `-${character.toLowerCase()}`);
}

function invalidArguments(message: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    hint: "Run alri serve --help for usage.",
  });
}
