import type { RuntimeInstallManifest } from "../domain/installation.js";
import type { CommandProbeResult } from "../infrastructure/system/commandProbe.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";

interface SystemCommandProbe {
  probe(
    executable: string,
    arguments_?: readonly string[],
  ): Promise<CommandProbeResult>;
}

export type DiagnosticStatus = "pass" | "info" | "warning";

export interface DiagnosticCheck {
  readonly name: string;
  readonly status: DiagnosticStatus;
  readonly message: string;
}

export interface DoctorReport {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly nodeVersion: string;
  readonly checks: readonly DiagnosticCheck[];
  readonly installations: readonly RuntimeInstallManifest[];
}

export interface DoctorServiceOptions {
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
  readonly nodeVersion?: string;
}

export class DoctorService {
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;
  private readonly nodeVersion: string;

  public constructor(
    private readonly commandProbe: SystemCommandProbe,
    private readonly installationStore: RuntimeInstallationStore,
    options: DoctorServiceOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.architecture = options.architecture ?? process.arch;
    this.nodeVersion = options.nodeVersion ?? process.versions.node;
  }

  public async inspect(): Promise<DoctorReport> {
    const [git, cmake, python3, python, nvidia, rocm, installations] =
      await Promise.all([
        this.commandProbe.probe("git"),
        this.commandProbe.probe("cmake"),
        this.commandProbe.probe("python3"),
        this.commandProbe.probe("python"),
        this.commandProbe.probe("nvidia-smi"),
        this.commandProbe.probe("rocminfo"),
        this.installationStore.list(),
      ]);
    const nodeMajor = Number.parseInt(this.nodeVersion.split(".")[0] ?? "0", 10);
    const checks: DiagnosticCheck[] = [
      {
        name: "node",
        status: nodeMajor >= 22 ? "pass" : "warning",
        message:
          nodeMajor >= 22
            ? `Node.js ${this.nodeVersion}`
            : `Node.js ${this.nodeVersion}; ALRI requires Node.js 22 or newer`,
      },
      {
        name: "llama.cpp platform",
        status: isLlamaCppPlatform(this.platform, this.architecture)
          ? "pass"
          : "warning",
        message: `${this.platform}/${this.architecture}`,
      },
      commandCheck("git", git, "needed only for source builds"),
      commandCheck("cmake", cmake, "needed only for source builds"),
      pythonCheck(python3, python),
      acceleratorCheck(nvidia, rocm),
      {
        name: "managed runtimes",
        status: installations.length > 0 ? "pass" : "info",
        message:
          installations.length > 0
            ? `${installations.length} installation(s)`
            : "none installed",
      },
    ];

    return {
      platform: this.platform,
      architecture: this.architecture,
      nodeVersion: this.nodeVersion,
      checks,
      installations: installations.map((installation) => installation.manifest),
    };
  }
}

function commandCheck(
  name: string,
  result: CommandProbeResult,
  missingContext: string,
): DiagnosticCheck {
  return {
    name,
    status: result.available ? "pass" : "info",
    message: result.available
      ? result.versionOutput ?? "available"
      : `not found; ${missingContext}`,
  };
}

function pythonCheck(
  python3: CommandProbeResult,
  python: CommandProbeResult,
): DiagnosticCheck {
  const available = python3.available ? python3 : python.available ? python : undefined;
  return {
    name: "python",
    status: available === undefined ? "info" : "pass",
    message:
      available === undefined
        ? "not found; required for SGLang and vLLM"
        : `${available.executable}: ${available.versionOutput ?? "available"}`,
  };
}

function acceleratorCheck(
  nvidia: CommandProbeResult,
  rocm: CommandProbeResult,
): DiagnosticCheck {
  if (nvidia.available) {
    return {
      name: "accelerator",
      status: "pass",
      message: `NVIDIA detected${nvidia.versionOutput ? `: ${nvidia.versionOutput}` : ""}`,
    };
  }
  if (rocm.available) {
    return {
      name: "accelerator",
      status: "pass",
      message: `ROCm detected${rocm.versionOutput ? `: ${rocm.versionOutput}` : ""}`,
    };
  }
  return {
    name: "accelerator",
    status: "info",
    message: "no NVIDIA or ROCm command detected; CPU/Metal may still be available",
  };
}

function isLlamaCppPlatform(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): boolean {
  return (
    (platform === "darwin" && (architecture === "arm64" || architecture === "x64")) ||
    (platform === "linux" &&
      (architecture === "arm64" || architecture === "x64" || architecture === "s390x")) ||
    (platform === "win32" && (architecture === "arm64" || architecture === "x64"))
  );
}

