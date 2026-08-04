import { resolve } from "node:path";

import { AlriError } from "../../domain/errors.js";
import type { RuntimeBackend } from "../../domain/runtime.js";
import { createLlamaCppSourceCheckoutPlan } from "./llamaCppSourceBuildPlanner.js";

export type LlamaCppInstallMode = "prebuilt" | "source";

export type LlamaCppAutoBackend = Extract<
  RuntimeBackend,
  "cpu" | "metal" | "cuda" | "vulkan" | "rocm"
>;

export type LlamaCppAutoBackendSelectionReason =
  | "darwinArm64MetalDefault"
  | "darwinX64CpuDefault"
  | "cpuOnlyTarget"
  | "prebuiltCudaDetected"
  | "prebuiltRocmDetected"
  | "sourceCudaToolchainDetected"
  | "sourceRocmToolchainDetected"
  | "vulkanDetected"
  | "cpuFallback";

export interface LlamaCppAutoBackendSelectionRequest {
  readonly mode: LlamaCppInstallMode;
}

export interface LlamaCppBackendCommandProbeResult {
  readonly available: boolean;
  readonly versionOutput?: string;
}

export interface LlamaCppBackendCommandProbe {
  probe(
    executable: string,
    arguments_?: readonly string[],
  ): Promise<LlamaCppBackendCommandProbeResult>;
}

export interface LlamaCppBackendProbeObservation {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly status: "available" | "unavailable" | "failed";
  readonly versionOutput?: string;
  readonly failureMessage?: string;
}

export interface LlamaCppAutoBackendSelection {
  readonly mode: LlamaCppInstallMode;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly backend: LlamaCppAutoBackend;
  readonly reason: LlamaCppAutoBackendSelectionReason;
  readonly explanation: string;
  readonly probes: readonly LlamaCppBackendProbeObservation[];
}

export interface LlamaCppAutoBackendSelectorOptions {
  readonly platform?: NodeJS.Platform;
  readonly architecture?: NodeJS.Architecture;
}

interface ProbeSpec {
  readonly executable: string;
  readonly arguments: readonly string[];
}

const nvidiaSmiProbe: ProbeSpec = {
  executable: "nvidia-smi",
  arguments: ["--query-gpu=name", "--format=csv,noheader"],
};
const nvccProbe: ProbeSpec = {
  executable: "nvcc",
  arguments: ["--version"],
};
const rocminfoProbe: ProbeSpec = {
  executable: "rocminfo",
  arguments: [],
};
const hipccProbe: ProbeSpec = {
  executable: "hipcc",
  arguments: ["--version"],
};
const vulkanInfoProbe: ProbeSpec = {
  executable: "vulkaninfo",
  arguments: ["--summary"],
};

export class LlamaCppAutoBackendSelector {
  private readonly platform: NodeJS.Platform;
  private readonly architecture: NodeJS.Architecture;

  public constructor(
    private readonly commandProbe: LlamaCppBackendCommandProbe,
    options: LlamaCppAutoBackendSelectorOptions = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.architecture = options.architecture ?? process.arch;
  }

  public async select(
    request: LlamaCppAutoBackendSelectionRequest,
  ): Promise<LlamaCppAutoBackendSelection> {
    validateRequest(request);
    assertSupportedHost(this.platform, this.architecture);

    if (this.platform === "darwin") {
      return this.architecture === "arm64"
        ? this.selection(
            request.mode,
            "metal",
            "darwinArm64MetalDefault",
            "Selected Metal as the native Apple silicon backend.",
          )
        : this.selection(
            request.mode,
            "cpu",
            "darwinX64CpuDefault",
            "Selected CPU because Metal acceleration is not managed for macOS x64.",
          );
    }

    if (this.architecture === "s390x") {
      return this.selection(
        request.mode,
        "cpu",
        "cpuOnlyTarget",
        "Selected CPU because linux/s390x has no managed accelerator backend.",
      );
    }

    return request.mode === "prebuilt"
      ? await this.selectPrebuilt()
      : await this.selectSource();
  }

  private async selectPrebuilt(): Promise<LlamaCppAutoBackendSelection> {
    if (this.platform === "win32" && this.architecture === "arm64") {
      return this.selection(
        "prebuilt",
        "cpu",
        "cpuOnlyTarget",
        "Selected CPU because the managed Windows arm64 prebuilt is CPU-only.",
      );
    }

    const probeSpecs =
      this.platform === "win32"
        ? [nvidiaSmiProbe, vulkanInfoProbe]
        : this.architecture === "x64"
          ? [rocminfoProbe, vulkanInfoProbe]
          : [vulkanInfoProbe];
    const probes = await this.probeAll(probeSpecs);

    if (this.platform === "win32" && isAvailable(probes, "nvidia-smi")) {
      return this.selection(
        "prebuilt",
        "cuda",
        "prebuiltCudaDetected",
        "Selected the CUDA prebuilt because a working NVIDIA driver was detected.",
        probes,
      );
    }
    if (
      this.platform === "linux" &&
      this.architecture === "x64" &&
      isAvailable(probes, "rocminfo")
    ) {
      return this.selection(
        "prebuilt",
        "rocm",
        "prebuiltRocmDetected",
        "Selected the ROCm prebuilt because a working ROCm runtime was detected.",
        probes,
      );
    }
    if (isAvailable(probes, "vulkaninfo")) {
      return this.selection(
        "prebuilt",
        "vulkan",
        "vulkanDetected",
        "Selected the Vulkan prebuilt because a working Vulkan runtime was detected.",
        probes,
      );
    }
    return this.selection(
      "prebuilt",
      "cpu",
      "cpuFallback",
      "Selected CPU because no compatible managed accelerator runtime was detected.",
      probes,
    );
  }

  private async selectSource(): Promise<LlamaCppAutoBackendSelection> {
    const probeSpecs: ProbeSpec[] = [];
    if (
      this.architecture === "x64" &&
      supportsSourceBackend(this.platform, this.architecture, "cuda")
    ) {
      probeSpecs.push(nvidiaSmiProbe, nvccProbe);
    }
    if (
      this.platform === "linux" &&
      this.architecture === "x64" &&
      supportsSourceBackend(this.platform, this.architecture, "rocm")
    ) {
      probeSpecs.push(rocminfoProbe, hipccProbe);
    }
    const sourceVulkanSupported = supportsSourceBackend(
      this.platform,
      this.architecture,
      "vulkan",
    );
    if (sourceVulkanSupported) {
      probeSpecs.push(vulkanInfoProbe);
    }
    const probes = await this.probeAll(probeSpecs);

    if (
      isAvailable(probes, "nvidia-smi") &&
      isAvailable(probes, "nvcc")
    ) {
      return this.selection(
        "source",
        "cuda",
        "sourceCudaToolchainDetected",
        "Selected CUDA because both a working NVIDIA driver and the CUDA compiler were detected.",
        probes,
      );
    }
    if (
      this.platform === "linux" &&
      isAvailable(probes, "rocminfo") &&
      isAvailable(probes, "hipcc")
    ) {
      return this.selection(
        "source",
        "rocm",
        "sourceRocmToolchainDetected",
        "Selected ROCm because both a working ROCm runtime and the HIP compiler were detected.",
        probes,
      );
    }
    if (sourceVulkanSupported && isAvailable(probes, "vulkaninfo")) {
      return this.selection(
        "source",
        "vulkan",
        "vulkanDetected",
        "Selected Vulkan after confirming source planner support and a working Vulkan runtime.",
        probes,
      );
    }
    return this.selection(
      "source",
      "cpu",
      "cpuFallback",
      "Selected CPU because no complete supported accelerator toolchain was detected.",
      probes,
    );
  }

  private async probeAll(
    specifications: readonly ProbeSpec[],
  ): Promise<readonly LlamaCppBackendProbeObservation[]> {
    return await Promise.all(
      specifications.map(async (specification) =>
        await this.observeProbe(specification),
      ),
    );
  }

  private async observeProbe(
    specification: ProbeSpec,
  ): Promise<LlamaCppBackendProbeObservation> {
    try {
      const result = await this.commandProbe.probe(
        specification.executable,
        specification.arguments,
      );
      return {
        executable: specification.executable,
        arguments: specification.arguments,
        status: result.available ? "available" : "unavailable",
        ...(result.versionOutput === undefined
          ? {}
          : { versionOutput: sanitizeDiagnostic(result.versionOutput) }),
      };
    } catch (error) {
      return {
        executable: specification.executable,
        arguments: specification.arguments,
        status: "failed",
        failureMessage: sanitizeDiagnostic(errorMessage(error)),
      };
    }
  }

  private selection(
    mode: LlamaCppInstallMode,
    backend: LlamaCppAutoBackend,
    reason: LlamaCppAutoBackendSelectionReason,
    explanation: string,
    probes: readonly LlamaCppBackendProbeObservation[] = [],
  ): LlamaCppAutoBackendSelection {
    return {
      mode,
      platform: this.platform,
      architecture: this.architecture,
      backend,
      reason,
      explanation,
      probes,
    };
  }
}

function supportsSourceBackend(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
  backend: "cuda" | "rocm" | "vulkan",
): boolean {
  const plannerRoot = resolve(".alri-auto-backend-planner-check");
  try {
    createLlamaCppSourceCheckoutPlan({
      tag: "b10250",
      sourceDirectory: resolve(plannerRoot, "source"),
      buildDirectory: resolve(plannerRoot, "build"),
      platform,
      architecture,
      backend,
    });
    return true;
  } catch (error) {
    if (error instanceof AlriError && error.code === "unsupportedPlatform") {
      return false;
    }
    throw error;
  }
}

function isAvailable(
  probes: readonly LlamaCppBackendProbeObservation[],
  executable: string,
): boolean {
  return probes.some(
    (probe) => probe.executable === executable && probe.status === "available",
  );
}

function validateRequest(request: LlamaCppAutoBackendSelectionRequest): void {
  const value: unknown = request;
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !("mode" in value) ||
    (value.mode !== "prebuilt" && value.mode !== "source")
  ) {
    throw new AlriError(
      "Automatic llama.cpp backend selection accepts only mode: prebuilt or source.",
      {
        code: "invalidArguments",
        hint: "Invoke this selector only when the requested backend is auto; explicit backends bypass it.",
      },
    );
  }
}

function assertSupportedHost(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): void {
  const supported =
    (platform === "darwin" &&
      (architecture === "arm64" || architecture === "x64")) ||
    (platform === "win32" &&
      (architecture === "arm64" || architecture === "x64")) ||
    (platform === "linux" &&
      (architecture === "arm64" ||
        architecture === "x64" ||
        architecture === "s390x"));
  if (supported) {
    return;
  }

  throw new AlriError(
    `Automatic llama.cpp backend selection is not supported for ${platform}/${architecture}.`,
    {
      code: "unsupportedPlatform",
      hint: "Use a supported llama.cpp host or choose a compatible explicit backend.",
    },
  );
}

function sanitizeDiagnostic(value: string): string {
  return value.trim().replace(/\s+/gu, " ").slice(0, 300);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
