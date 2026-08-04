import { AlriError } from "../domain/errors.js";
import {
  isRuntimeName,
  type RuntimeBackend,
} from "../domain/runtime.js";
import { listRuntimeDescriptors } from "../runtime/runtimeCatalog.js";
import type { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import { packageVersion } from "../version.js";
import type { CliArguments } from "../cli/argumentParser.js";
import { rootHelp } from "../cli/help.js";
import type { CliOutput } from "../cli/output.js";
import { ProgressRenderer } from "../cli/progressRenderer.js";
import type { DoctorService } from "./doctor.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { withProcessCancellation } from "../infrastructure/process/processCancellation.js";
import type { ModelCliCommand } from "./modelCliCommand.js";
import type { RuntimeToolCliCommand } from "./runtimeToolCliCommand.js";
import type { ServeCliCommand } from "./serveCliCommand.js";

export interface CliApplicationServices {
  readonly llamaCppInstaller?: LlamaCppInstaller;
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
      this.output.line(rootHelp.trimEnd());
      return;
    }

    if (
      arguments_.getBoolean("help") &&
      !["models", "serve", "run"].includes(command)
    ) {
      this.output.line(rootHelp.trimEnd());
      return;
    }

    if (command === "runtimes") {
      arguments_.assertOnlyOptions(["help", "json", "version"]);
      await this.listRuntimes();
      return;
    }

    if (command === "install") {
      await this.installRuntime(arguments_);
      return;
    }

    if (command === "doctor") {
      arguments_.assertOnlyOptions(["help", "json", "version"]);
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
          `${runtime.name.padEnd(10)} ${runtime.supportLevel.padEnd(6)} ${String(installedCount).padStart(2)} installed  ${runtime.description}`,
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
    this.output.line(`System: ${report.platform}/${report.architecture}`);
    for (const check of report.checks) {
      this.output.line(
        `${check.status.padEnd(7)} ${check.name.padEnd(20)} ${check.message}`,
      );
    }
  }

  private async installRuntime(arguments_: CliArguments): Promise<void> {
    arguments_.assertOnlyOptions([
      "backend",
      "cudaVersion",
      "help",
      "json",
      "reinstall",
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
      throw new AlriError(`${runtimeValue} installation is not available yet.`, {
        code: "unsupportedRuntime",
        hint: "llama.cpp is the stable runtime in this release.",
      });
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

    const installer = this.services.llamaCppInstaller;
    if (installer === undefined) {
      throw new AlriError("The llama.cpp installer is not configured.", {
        code: "unexpected",
      });
    }
    const installed = await withProcessCancellation(async (signal) =>
      installer.install({
        version: arguments_.getString("version") ?? "latest",
        backend: backendValue as RuntimeBackend,
        ...(cudaVersion === undefined ? {} : { cudaVersion }),
        ...(syclPrecision === undefined ? {} : { syclPrecision }),
        reinstall: arguments_.getBoolean("reinstall"),
        signal,
        onProgress: (event) => this.progressRenderer.report(event),
      }),
    );

    if (this.output.isJson) {
      this.output.data({
        installed: true,
        directory: installed.directory,
        manifest: installed.manifest,
      });
      return;
    }
    this.output.success(
      `Installed llama.cpp ${installed.manifest.version} (${installed.manifest.backend}).`,
    );
    this.output.line(installed.directory);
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
