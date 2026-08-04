import { isAbsolute, resolve } from "node:path";

import { AlriError } from "../domain/errors.js";
import {
  isRuntimeName,
  type RuntimeBackend,
} from "../domain/runtime.js";
import { listRuntimeDescriptors } from "../runtime/runtimeCatalog.js";
import type { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import type { LlamaCppSourceInstaller } from "../runtime/llamaCpp/llamaCppSourceInstaller.js";
import type { LlamaCppAutoBackendSelector } from "../runtime/llamaCpp/llamaCppAutoBackendSelector.js";
import { packageVersion } from "../version.js";
import type { CliArguments } from "../cli/argumentParser.js";
import { rootHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";
import { ProgressRenderer } from "../cli/progressRenderer.js";
import type { DoctorService } from "./doctor.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { withProcessCancellation } from "../infrastructure/process/processCancellation.js";
import type { ModelCliCommand } from "./modelCliCommand.js";
import type { PythonRuntimeManager } from "./pythonRuntimeManager.js";
import type { RuntimeToolCliCommand } from "./runtimeToolCliCommand.js";
import type { ServeCliCommand } from "./serveCliCommand.js";

export interface CliApplicationServices {
  readonly llamaCppInstaller?: Pick<LlamaCppInstaller, "install">;
  readonly llamaCppSourceInstaller?: Pick<LlamaCppSourceInstaller, "install">;
  readonly llamaCppAutoBackendSelector?: Pick<
    LlamaCppAutoBackendSelector,
    "select"
  >;
  readonly pythonRuntimeManager?: Pick<PythonRuntimeManager, "install">;
  readonly installationStore?: RuntimeInstallationStore;
  readonly doctorService?: DoctorService;
  readonly modelCliCommand?: ModelCliCommand;
  readonly serveCliCommand?: ServeCliCommand;
  readonly runtimeToolCliCommand?: RuntimeToolCliCommand;
}

const runtimeBackends = new Set<RuntimeBackend>([
  "auto",
  "cpu",
  "metal",
  "cuda",
  "vulkan",
  "rocm",
  "openvino",
  "sycl",
  "hip",
  "opencl",
]);

export class CliApplication {
  private readonly progressRenderer: ProgressRenderer;

  public constructor(
    private readonly output: CliOutput,
    private readonly services: CliApplicationServices = {},
  ) {
    this.progressRenderer = new ProgressRenderer(output);
  }

  public async run(arguments_: CliArguments): Promise<void> {
    const command = arguments_.positionals[0];
    if (
      command === "version" ||
      (command !== "install" && arguments_.getBoolean("version"))
    ) {
      this.output.line(packageVersion);
      return;
    }

    if (command === undefined || command === "help") {
      this.output.banner();
      this.output.help(rootHelp.trimEnd());
      return;
    }

    if (
      arguments_.getBoolean("help") &&
      !["models", "serve", "run"].includes(command)
    ) {
      this.output.banner();
      this.output.help(rootHelp.trimEnd());
      return;
    }

    if (command === "runtimes") {
      arguments_.assertOnlyOptions(["help", "json", "version"]);
      await this.listRuntimes();
      return;
    }

    if (command === "install") {
      this.output.banner();
      await this.installRuntime(arguments_);
      return;
    }

    if (command === "doctor") {
      arguments_.assertOnlyOptions(["help", "json", "version"]);
      this.output.banner();
      await this.runDoctor();
      return;
    }

    if (command === "models") {
      await requireService(
        this.services.modelCliCommand,
        "Model management",
      ).run(arguments_);
      return;
    }

    if (command === "serve") {
      this.output.banner();
      await requireService(
        this.services.serveCliCommand,
        "Model serving",
      ).run(arguments_);
      return;
    }

    if (command === "run") {
      await requireService(
        this.services.runtimeToolCliCommand,
        "Runtime tool execution",
      ).run(arguments_);
      return;
    }

    throw new AlriError(`Unknown command: ${command}`, {
      code: "invalidArguments",
      exitCode: 2,
      hint: "Run alri --help to see available commands.",
    });
  }

  private async listRuntimes(): Promise<void> {
    const runtimes = listRuntimeDescriptors();
    const installations = (await this.services.installationStore?.list()) ?? [];
    if (!this.output.isJson) {
      for (const runtime of runtimes) {
        const installedCount = installations.filter(
          (installation) => installation.manifest.runtime === runtime.name,
        ).length;
        this.output.line(
          `${this.output.format(runtime.name.padEnd(10), "info")} ${this.output.format(
            runtime.supportLevel.padEnd(6),
            runtime.supportLevel === "stable" ? "success" : "warning",
          )} ${this.output.format(
            String(installedCount).padStart(2),
            "muted",
          )} installed  ${runtime.description}`,
        );
      }
      return;
    }

    this.output.data({
      runtimes: runtimes.map((runtime) => ({
        name: runtime.name,
        supportLevel: runtime.supportLevel,
        platforms: runtime.supportedPlatforms,
        defaultBackend: runtime.defaultBackend,
        description: runtime.description,
        installations: installations
          .filter((installation) => installation.manifest.runtime === runtime.name)
          .map((installation) => installation.manifest),
      })),
    });
  }

  private async runDoctor(): Promise<void> {
    const doctorService = this.services.doctorService;
    if (doctorService === undefined) {
      throw new AlriError("Diagnostics are not configured.", {
        code: "unexpected",
      });
    }
    const report = await doctorService.inspect();
    if (this.output.isJson) {
      this.output.data(report);
      return;
    }
    this.output.line(
      `${this.output.format("System:", "heading")} ${report.platform}/${report.architecture}`,
    );
    for (const check of report.checks) {
      const tone =
        check.status === "pass"
          ? "success"
          : check.status === "warning"
            ? "warning"
            : "info";
      this.output.line(
        `${this.output.format(check.status.padEnd(7), tone)} ${check.name.padEnd(
          20,
        )} ${check.message}`,
      );
    }
  }

  private async installRuntime(arguments_: CliArguments): Promise<void> {
    arguments_.assertOnlyOptions([
      "backend",
      "buildTimeout",
      "cmakeDefinition",
      "cmakeExecutable",
      "cudaVersion",
      "gitExecutable",
      "help",
      "jobs",
      "json",
      "native",
      "python",
      "reinstall",
      "source",
      "syclPrecision",
      "version",
    ]);
    if (arguments_.passthrough.length > 0) {
      throw new AlriError("The install command does not accept passthrough arguments.", {
        code: "invalidArguments",
        exitCode: 2,
      });
    }
    const runtimeValue = arguments_.positionals[1];
    if (runtimeValue === undefined || !isRuntimeName(runtimeValue)) {
      throw new AlriError(
        runtimeValue === undefined
          ? "A runtime name is required."
          : `Unsupported runtime: ${runtimeValue}`,
        {
          code: "unsupportedRuntime",
          exitCode: 2,
          hint: "Choose llama.cpp, sglang, or vllm.",
        },
      );
    }
    if (arguments_.positionals.length > 2) {
      throw new AlriError(
        `Unexpected argument: ${arguments_.positionals.slice(2).join(" ")}`,
        { code: "invalidArguments", exitCode: 2 },
      );
    }
    if (runtimeValue !== "llama.cpp") {
      await this.installPythonRuntime(arguments_, runtimeValue);
      return;
    }
    if (arguments_.has("python")) {
      throw new AlriError(
        "--python is only valid for SGLang or vLLM installation.",
        { code: "invalidArguments", exitCode: 2 },
      );
    }

    const backendValue = arguments_.getString("backend") ?? "auto";
    if (!runtimeBackends.has(backendValue as RuntimeBackend)) {
      throw new AlriError(`Unsupported backend: ${backendValue}`, {
        code: "invalidArguments",
        exitCode: 2,
        hint: `Choose one of: ${[...runtimeBackends].join(", ")}.`,
      });
    }
    const syclPrecision = arguments_.getString("syclPrecision");
    const cudaVersion = arguments_.getString("cudaVersion");
    if (
      syclPrecision !== undefined &&
      syclPrecision !== "fp32" &&
      syclPrecision !== "fp16"
    ) {
      throw new AlriError("--sycl-precision must be fp32 or fp16.", {
        code: "invalidArguments",
        exitCode: 2,
      });
    }

    const sourceBuild = arguments_.getBoolean("source");
    const version = arguments_.getString("version") ?? "latest";
    const installed = sourceBuild
      ? await this.installLlamaCppSource(arguments_, {
          version,
          backend: backendValue as RuntimeBackend,
          syclPrecision,
          cudaVersion,
        })
      : await this.installLlamaCppPrebuilt(arguments_, {
          version,
          backend: backendValue as RuntimeBackend,
          syclPrecision,
          cudaVersion,
        });

    if (this.output.isJson) {
      this.output.data({
        installed: true,
        sourceBuild,
        directory: installed.directory,
        manifest: installed.manifest,
      });
      return;
    }
    this.output.success(
      `Installed llama.cpp ${installed.manifest.version} (${installed.manifest.backend}${sourceBuild ? ", source" : ""}).`,
    );
    this.output.line(installed.directory);
  }

  private async installLlamaCppPrebuilt(
    arguments_: CliArguments,
    options: {
      readonly version: string;
      readonly backend: RuntimeBackend;
      readonly syclPrecision: string | undefined;
      readonly cudaVersion: string | undefined;
    },
  ) {
    const sourceOnlyOptions = [
      "buildTimeout",
      "cmakeDefinition",
      "cmakeExecutable",
      "gitExecutable",
      "jobs",
      "native",
    ];
    const usedSourceOption = sourceOnlyOptions.find((name) => arguments_.has(name));
    if (usedSourceOption !== undefined) {
      throw new AlriError(
        `--${toKebabCase(usedSourceOption)} requires --source.`,
        { code: "invalidArguments", exitCode: 2 },
      );
    }
    const installer = requireService(
      this.services.llamaCppInstaller,
      "The llama.cpp prebuilt installer",
    );
    return await withProcessCancellation(async (signal) => {
      const backend = await this.resolveLlamaCppBackend(
        options.backend,
        "prebuilt",
        signal,
      );
      return await installer.install({
        version: options.version,
        backend,
        ...(options.cudaVersion === undefined
          ? {}
          : { cudaVersion: options.cudaVersion }),
        ...(options.syclPrecision === undefined
          ? {}
          : { syclPrecision: options.syclPrecision as "fp32" | "fp16" }),
        reinstall: arguments_.getBoolean("reinstall"),
        signal,
        onProgress: (event) => this.progressRenderer.report(event),
      });
    });
  }

  private async installLlamaCppSource(
    arguments_: CliArguments,
    options: {
      readonly version: string;
      readonly backend: RuntimeBackend;
      readonly syclPrecision: string | undefined;
      readonly cudaVersion: string | undefined;
    },
  ) {
    if (options.version === "latest") {
      throw new AlriError("--source requires an exact --version tag.", {
        code: "invalidArguments",
        exitCode: 2,
        hint: "Use an official tag such as --version b10250.",
      });
    }
    if (options.cudaVersion !== undefined) {
      throw new AlriError("--cuda-version is only valid for prebuilt artifacts.", {
        code: "invalidArguments",
        exitCode: 2,
      });
    }
    const installer = requireService(
      this.services.llamaCppSourceInstaller,
      "The llama.cpp source installer",
    );
    const jobs = parseOptionalPositiveInteger(arguments_, "jobs");
    const buildTimeoutMilliseconds = parseOptionalPositiveInteger(
      arguments_,
      "buildTimeout",
    );
    const cmakeDefinitions = parseCmakeDefinitions(
      arguments_.getStrings("cmakeDefinition"),
    );
    const gitExecutable = arguments_.getString("gitExecutable");
    const cmakeExecutable = arguments_.getString("cmakeExecutable");
    return await withProcessCancellation(async (signal) => {
      const backend = await this.resolveLlamaCppBackend(
        options.backend,
        "source",
        signal,
      );
      return await installer.install({
        tag: options.version,
        backend,
        ...(options.syclPrecision === undefined
          ? {}
          : { syclPrecision: options.syclPrecision as "fp32" | "fp16" }),
        ...(jobs === undefined ? {} : { jobs }),
        ...(arguments_.has("native")
          ? { nativeOptimization: arguments_.getBoolean("native") }
          : {}),
        ...(buildTimeoutMilliseconds === undefined
          ? {}
          : { buildTimeoutMilliseconds }),
        ...(Object.keys(cmakeDefinitions).length === 0
          ? {}
          : { cmakeDefinitions }),
        ...(gitExecutable === undefined ? {} : { gitExecutable }),
        ...(cmakeExecutable === undefined ? {} : { cmakeExecutable }),
        reinstall: arguments_.getBoolean("reinstall"),
        signal,
        onProgress: (event) => this.progressRenderer.report(event),
      });
    });
  }

  private async resolveLlamaCppBackend(
    backend: RuntimeBackend,
    mode: "prebuilt" | "source",
    signal: AbortSignal,
  ): Promise<RuntimeBackend> {
    if (backend !== "auto") {
      return backend;
    }
    const selector = requireService(
      this.services.llamaCppAutoBackendSelector,
      "Automatic llama.cpp backend selection",
    );
    signal.throwIfAborted();
    const selection = await selector.select({ mode });
    signal.throwIfAborted();
    this.progressRenderer.report({
      stage: "resolve",
      message: selection.explanation,
    });
    return selection.backend;
  }

  private async installPythonRuntime(
    arguments_: CliArguments,
    runtime: "sglang" | "vllm",
  ): Promise<void> {
    const llamaCppOnlyOptions = [
      "buildTimeout",
      "cmakeDefinition",
      "cmakeExecutable",
      "cudaVersion",
      "gitExecutable",
      "jobs",
      "native",
      "source",
      "syclPrecision",
    ];
    const usedLlamaCppOption = llamaCppOnlyOptions.find((name) =>
      arguments_.has(name),
    );
    if (usedLlamaCppOption !== undefined) {
      throw new AlriError(
        `--${toKebabCase(usedLlamaCppOption)} is only valid for llama.cpp installation.`,
        { code: "invalidArguments", exitCode: 2 },
      );
    }

    const backend = arguments_.getString("backend") ?? "auto";
    if (backend !== "auto" && backend !== "cuda") {
      throw new AlriError(
        `${runtime} beta installation supports only the CUDA backend.`,
        {
          code: "invalidArguments",
          exitCode: 2,
          hint: "Use --backend auto or --backend cuda.",
        },
      );
    }
    const pythonExecutablePath = arguments_.getString("python");
    if (pythonExecutablePath !== undefined) {
      requireNormalizedAbsolutePath(pythonExecutablePath, "--python");
    }

    const manager = requireService(
      this.services.pythonRuntimeManager,
      "The Python runtime manager",
    );
    const version = arguments_.getString("version");
    const installed = await withProcessCancellation(async (signal) =>
      manager.install({
        runtime,
        ...(version === undefined ? {} : { packageVersion: version }),
        ...(pythonExecutablePath === undefined
          ? {}
          : { pythonExecutablePath }),
        reinstall: arguments_.getBoolean("reinstall"),
        signal,
      }),
    );

    if (this.output.isJson) {
      this.output.data({
        installed: true,
        reused: installed.reused,
        runtime: installed.manifest.runtime,
        version: installed.manifest.version,
        backend: installed.manifest.backend,
        variant: installed.manifest.variant,
        directory: installed.directory,
        manifest: installed.manifest,
      });
      return;
    }
    const displayName = runtime === "sglang" ? "SGLang" : "vLLM";
    this.output.success(
      `${installed.reused ? "Using" : "Installed"} ${displayName} ${installed.manifest.version} (${installed.manifest.backend}, ${installed.manifest.variant ?? "default"}).`,
    );
    this.output.line(installed.directory);
  }

}

function parseOptionalPositiveInteger(
  arguments_: CliArguments,
  option: string,
): number | undefined {
  const value = arguments_.getString(option);
  if (value === undefined) {
    return undefined;
  }
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new AlriError(`--${toKebabCase(option)} must be a positive integer.`, {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
  return Number(value);
}

function parseCmakeDefinitions(
  values: readonly string[],
): Readonly<Record<string, string | number | boolean>> {
  const definitions: Record<string, string | number | boolean> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator <= 0) {
      throw new AlriError(
        `Invalid --cmake-definition: ${value}. Expected NAME=VALUE.`,
        { code: "invalidArguments", exitCode: 2 },
      );
    }
    const name = value.slice(0, separator);
    const rawValue = value.slice(separator + 1);
    if (!/^[A-Z][A-Z0-9_]*$/u.test(name)) {
      throw new AlriError(`Invalid CMake definition name: ${name}.`, {
        code: "invalidArguments",
        exitCode: 2,
      });
    }
    if (Object.hasOwn(definitions, name)) {
      throw new AlriError(`Duplicate CMake definition: ${name}.`, {
        code: "invalidArguments",
        exitCode: 2,
      });
    }
    definitions[name] = parseCmakeValue(rawValue);
  }
  return definitions;
}

function parseCmakeValue(value: string): string | number | boolean {
  if (/^(?:ON|TRUE)$/iu.test(value)) {
    return true;
  }
  if (/^(?:OFF|FALSE)$/iu.test(value)) {
    return false;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number)) {
      return number;
    }
  }
  return value;
}

function toKebabCase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => `-${character.toLowerCase()}`);
}

function requireNormalizedAbsolutePath(value: string, option: string): void {
  if (
    value.length === 0 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value) ||
    !isAbsolute(value) ||
    resolve(value) !== value
  ) {
    throw new AlriError(
      `${option} must be a normalized absolute path with no surrounding whitespace or control characters.`,
      { code: "invalidArguments", exitCode: 2 },
    );
  }
}

function requireService<T>(service: T | undefined, name: string): T {
  if (service === undefined) {
    throw new AlriError(`${name} is not configured.`, {
      code: "unexpected",
    });
  }
  return service;
}
