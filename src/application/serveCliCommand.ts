import { basename, extname, resolve } from "node:path";

import type { CliArguments } from "../cli/argumentParser.js";
import { serveHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";
import { ProgressRenderer } from "../cli/progressRenderer.js";
import { AlriError } from "../domain/errors.js";
import type { ModelManager } from "./modelManager.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { withProcessCancellation } from "../infrastructure/process/processCancellation.js";
import type {
  LlamaCppFlashAttention,
  LlamaCppGpuLayers,
  LlamaCppSplitMode,
} from "../runtime/llamaCpp/llamaCppServerCommand.js";
import type { LlamaCppForegroundServer } from "./foregroundServer.js";
import type { PythonRuntimeServeCliCommand } from "./pythonRuntimeServeCliCommand.js";

type ModelResolver = Pick<ModelManager, "resolve">;
type ForegroundServer = Pick<LlamaCppForegroundServer, "run">;
type InstallationSelector = Pick<RuntimeInstallationStore, "getSelected">;
type PythonServeCommand = Pick<PythonRuntimeServeCliCommand, "run">;

export class ServeCliCommand {
  private readonly progressRenderer: ProgressRenderer;

  public constructor(
    private readonly output: CliOutput,
    private readonly modelResolver: ModelResolver,
    private readonly installationStore: InstallationSelector,
    private readonly foregroundServer: ForegroundServer,
    private readonly pythonServeCommand?: PythonServeCommand,
  ) {
    this.progressRenderer = new ProgressRenderer(output);
  }

  public async run(arguments_: CliArguments): Promise<void> {
    if (arguments_.getBoolean("help")) {
      this.output.line(serveHelp.trimEnd());
      return;
    }
    const runtime = arguments_.getString("runtime") ?? "llama.cpp";
    if (runtime === "sglang" || runtime === "vllm") {
      if (this.pythonServeCommand === undefined) {
        throw new AlriError(`${runtime} serving is not configured.`, {
          code: "unexpected",
        });
      }
      await this.pythonServeCommand.run(arguments_, runtime);
      return;
    }
    if (runtime !== "llama.cpp") {
      throw new AlriError(`Unsupported serving runtime: ${runtime}`, {
        code: "unsupportedRuntime",
        exitCode: 2,
        hint: "Choose llama.cpp, sglang, or vllm.",
      });
    }
    arguments_.assertOnlyOptions([
      "alias",
      "allowNetwork",
      "apiKeyFile",
      "batchSize",
      "cachePrompt",
      "continuousBatching",
      "contextShift",
      "ctxSize",
      "device",
      "flashAttention",
      "gpuLayers",
      "help",
      "host",
      "json",
      "mainGpu",
      "metrics",
      "mlock",
      "mmap",
      "offline",
      "parallel",
      "port",
      "runtime",
      "sha256",
      "slots",
      "splitMode",
      "startupTimeout",
      "tensorSplit",
      "threads",
      "threadsBatch",
      "threadsHttp",
      "timeout",
      "ubatchSize",
      "version",
      "warmup",
    ]);
    if (arguments_.positionals.length !== 2) {
      throw invalidArguments(
        arguments_.positionals[1] === undefined
          ? "A model reference is required."
          : `Unexpected argument: ${arguments_.positionals.slice(2).join(" ")}`,
      );
    }
    const modelReference = arguments_.positionals[1] as string;
    const installation = await this.installationStore.getSelected("llama.cpp");
    if (installation === undefined) {
      throw new AlriError("No selected llama.cpp installation was found.", {
        code: "runtimeNotInstalled",
        hint: "Run alri install llama.cpp first.",
      });
    }
    const expectedSha256 = arguments_.getString("sha256");
    const model = await withProcessCancellation(async (signal) =>
      this.modelResolver.resolve(modelReference, {
        ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
        signal,
        onProgress: (progress) => {
          this.progressRenderer.report({
            stage: "download",
            message: "Downloading model.",
            completedBytes: progress.downloadedBytes,
            ...(progress.totalBytes === undefined
              ? {}
              : { totalBytes: progress.totalBytes }),
          });
        },
      }),
    );

    const host = arguments_.getString("host");
    const alias =
      arguments_.getString("alias") ?? resolveDefaultAlias(model);
    const apiKeyFile = arguments_.getString("apiKeyFile");
    const device = arguments_.getStrings("device");
    const exit = await this.foregroundServer.run({
      manifest: installation.manifest,
      installationDirectory: installation.directory,
      modelPath: model.localPath,
      ...(host === undefined ? {} : { host }),
      ...(alias === undefined ? {} : { alias }),
      ...(apiKeyFile === undefined ? {} : { apiKeyFile: resolve(apiKeyFile) }),
      ...(device.length === 0
        ? {}
        : { device: device.length === 1 ? (device[0] as string) : device }),
      ...optionalInteger(arguments_, "port", 1, 65_535),
      ...optionalInteger(arguments_, "ctxSize", 0),
      ...optionalInteger(arguments_, "threads", 1),
      ...optionalInteger(arguments_, "threadsBatch", 1),
      ...optionalInteger(arguments_, "parallel", 1),
      ...optionalInteger(arguments_, "batchSize", 1),
      ...optionalInteger(arguments_, "ubatchSize", 1),
      ...optionalInteger(arguments_, "threadsHttp", 1),
      ...optionalInteger(arguments_, "timeout", 1, undefined, "timeoutSeconds"),
      ...optionalInteger(arguments_, "mainGpu", 0),
      ...optionalInteger(
        arguments_,
        "startupTimeout",
        1,
        undefined,
        "startupTimeoutMilliseconds",
      ),
      ...optionalGpuLayers(arguments_),
      ...optionalFlashAttention(arguments_),
      ...optionalSplitMode(arguments_),
      ...optionalTensorSplit(arguments_),
      ...optionalBoolean(arguments_, "mmap"),
      ...optionalBoolean(arguments_, "mlock"),
      ...optionalBoolean(arguments_, "continuousBatching"),
      ...optionalBoolean(arguments_, "contextShift"),
      ...optionalBoolean(arguments_, "warmup"),
      ...optionalBoolean(arguments_, "cachePrompt"),
      ...optionalBoolean(arguments_, "metrics"),
      ...optionalBoolean(arguments_, "slots"),
      allowNetwork: arguments_.getBoolean("allowNetwork"),
      offline: arguments_.getBoolean("offline"),
      passthroughArguments: arguments_.passthrough,
      onReady: (ready) => {
        const baseUrl = formatServerUrl(ready.host, ready.port);
        if (this.output.isJson) {
          this.output.data({
            event: "ready",
            runtime: installation.manifest.runtime,
            version: installation.manifest.version,
            model,
            alias: ready.alias,
            baseUrl,
            healthEndpoint: ready.endpoint,
            startupMilliseconds: ready.elapsedMilliseconds,
          });
          return;
        }
        this.output.success(`llama.cpp is ready at ${baseUrl}`);
      },
    });

    if (exit.exitCode !== null && exit.exitCode !== 0) {
      throw new AlriError(
        `llama.cpp server exited with code ${exit.exitCode}.`,
        {
          code: "serverStartFailed",
          exitCode: normalizeExitCode(exit.exitCode),
        },
      );
    }
    if (
      exit.signal !== null &&
      exit.signal !== "SIGINT" &&
      exit.signal !== "SIGTERM"
    ) {
      throw new AlriError(
        `llama.cpp server was terminated by ${exit.signal}.`,
        { code: "serverStartFailed" },
      );
    }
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

function optionalBoolean(
  arguments_: CliArguments,
  property: string,
): Readonly<Record<string, boolean>> {
  return arguments_.has(property)
    ? { [property]: arguments_.getBoolean(property) }
    : {};
}

function optionalGpuLayers(
  arguments_: CliArguments,
): { readonly gpuLayers?: LlamaCppGpuLayers } {
  const value = arguments_.getString("gpuLayers");
  if (value === undefined) {
    return {};
  }
  if (value === "auto" || value === "all") {
    return { gpuLayers: value };
  }
  if (!/^(?:0|[1-9]\d*)$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalidArguments("--gpu-layers must be auto, all, or a non-negative integer.");
  }
  return { gpuLayers: Number(value) };
}

function optionalFlashAttention(
  arguments_: CliArguments,
): { readonly flashAttention?: LlamaCppFlashAttention } {
  const value = arguments_.getString("flashAttention");
  if (value === undefined) {
    return {};
  }
  if (value === "auto") {
    return { flashAttention: "auto" };
  }
  if (value === "on" || value === "true") {
    return { flashAttention: true };
  }
  if (value === "off" || value === "false") {
    return { flashAttention: false };
  }
  throw invalidArguments("--flash-attention must be auto, on, or off.");
}

function optionalSplitMode(
  arguments_: CliArguments,
): { readonly splitMode?: LlamaCppSplitMode } {
  const value = arguments_.getString("splitMode");
  if (value === undefined) {
    return {};
  }
  if (value === "none" || value === "layer" || value === "row" || value === "tensor") {
    return { splitMode: value };
  }
  throw invalidArguments("--split-mode must be none, layer, row, or tensor.");
}

function optionalTensorSplit(
  arguments_: CliArguments,
): { readonly tensorSplit?: readonly number[] } {
  const value = arguments_.getString("tensorSplit");
  if (value === undefined) {
    return {};
  }
  const parts = value.split(",");
  const values = parts.map((item) => Number(item));
  if (
    parts.length === 0 ||
    parts.some((item) => item.trim().length === 0) ||
    values.some((item) => !Number.isFinite(item) || item < 0)
  ) {
    throw invalidArguments(
      "--tensor-split must contain comma-separated non-negative numbers.",
    );
  }
  return { tensorSplit: values };
}

function resolveDefaultAlias(model: {
  readonly name?: string;
  readonly source: string;
}): string | undefined {
  if (model.name !== undefined) {
    return model.name;
  }

  let sourcePath = model.source;
  try {
    sourcePath = decodeURIComponent(new URL(model.source).pathname);
  } catch {
    // Local paths are already suitable for basename extraction.
  }
  const fileName = basename(sourcePath);
  if (fileName.length === 0) {
    return undefined;
  }
  return basename(fileName, extname(fileName));
}

function formatServerUrl(host: string, port: number): string {
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return `http://${formattedHost}:${port}`;
}

function toKebabCase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => `-${character.toLowerCase()}`);
}

function normalizeExitCode(value: number): number {
  return value >= 1 && value <= 255 ? value : 1;
}

function invalidArguments(message: string): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    hint: "Run alri serve --help for usage.",
  });
}
