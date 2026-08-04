import { AlriError } from "../domain/errors.js";
import type { RuntimeName } from "../domain/runtime.js";
import type { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import type { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import type { LlamaCppAutoBackendSelector } from "../runtime/llamaCpp/llamaCppAutoBackendSelector.js";
import type { LlamaCppSourceInstaller } from "../runtime/llamaCpp/llamaCppSourceInstaller.js";
import { assertManagedLlamaCppServeVersion } from "../runtime/llamaCpp/llamaCppManagedServeCompatibility.js";
import { listRuntimeDescriptors } from "../runtime/runtimeCatalog.js";
import type { PythonRuntimeManager } from "../application/pythonRuntimeManager.js";
import type {
  AlriRuntimeDescriptor,
  AlriRuntimeInstallRequest,
  AlriRuntimeInstallation,
  AlriRuntimeName,
  AlriRuntimeService,
} from "./alri.js";
import {
  assertPublicKeys,
  invalidPublicInput,
  requirePublicRecord,
  requirePublicRuntimeName,
  requirePublicText,
  validateOptionalPublicBoolean,
  validateOptionalPublicFunction,
  validateOptionalPublicSignal,
} from "./publicInputValidation.js";
import { toNativeAbortSignal } from "./nativeAbortSignal.js";

type InstallationReader = Pick<
  RuntimeInstallationStore,
  "getSelected" | "list"
>;

const installBaseKeys = ["runtime", "reinstall", "signal", "onProgress"];
const llamaCppPrebuiltKeys = new Set([
  ...installBaseKeys,
  "source",
  "version",
  "backend",
  "cudaVersion",
  "syclPrecision",
]);
const llamaCppSourceKeys = new Set([
  ...installBaseKeys,
  "source",
  "version",
  "backend",
  "jobs",
  "syclPrecision",
  "nativeOptimization",
  "cmakeDefinitions",
  "gitExecutable",
  "cmakeExecutable",
  "buildTimeoutMilliseconds",
]);
const pythonRuntimeKeys = new Set([
  ...installBaseKeys,
  "version",
  "pythonExecutablePath",
]);
const runtimeBackends = new Set([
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

export interface RuntimeServiceDependencies {
  readonly llamaCppInstaller: Pick<
    LlamaCppInstaller,
    "install" | "verifyExistingInstallation"
  >;
  readonly llamaCppSourceInstaller: Pick<LlamaCppSourceInstaller, "install">;
  readonly pythonRuntimeManager: Pick<PythonRuntimeManager, "install">;
  readonly installationStore: InstallationReader;
  readonly llamaCppAutoBackendSelector: Pick<
    LlamaCppAutoBackendSelector,
    "select"
  >;
}

export class RuntimeService implements AlriRuntimeService {
  public readonly descriptors: readonly AlriRuntimeDescriptor[];

  public constructor(private readonly dependencies: RuntimeServiceDependencies) {
    this.descriptors = Object.freeze(
      listRuntimeDescriptors().map((descriptor) =>
        Object.freeze({
          name: descriptor.name,
          displayName: descriptor.displayName,
          supportLevel: descriptor.supportLevel,
          description: descriptor.description,
          supportedPlatforms: Object.freeze([...descriptor.supportedPlatforms]),
          defaultBackend: descriptor.defaultBackend,
        }),
      ),
    );
  }

  public async ensure(
    request: AlriRuntimeInstallRequest,
  ): Promise<AlriRuntimeInstallation> {
    validateRuntimeInstallRequest(request);
    request.signal?.throwIfAborted();
    if (
      request.runtime === "llama.cpp" &&
      request.source !== true &&
      request.reinstall !== true
    ) {
      const selected =
        await this.dependencies.installationStore.getSelected("llama.cpp");
      request.signal?.throwIfAborted();
      if (selected !== undefined && matchesEnsureRequest(selected, request)) {
        request.onProgress?.({
          stage: "verify",
          message: `Verifying selected llama.cpp ${selected.manifest.version}.`,
        });
        try {
          await this.dependencies.llamaCppInstaller.verifyExistingInstallation(
            selected,
            request.signal === undefined
              ? {}
              : { signal: toNativeAbortSignal(request.signal) },
          );
        } catch (error) {
          request.signal?.throwIfAborted();
          if (error instanceof AlriError && error.code === "cancelled") {
            throw error;
          }
          return await this.installValidated({
            ...request,
            reinstall: true,
          });
        }
        request.signal?.throwIfAborted();
        request.onProgress?.({
          stage: "activate",
          message: `Using selected llama.cpp ${selected.manifest.version} (${selected.manifest.backend}).`,
        });
        return toPublicInstallation(selected);
      }
    }
    return await this.installValidated(request);
  }

  public async install(
    request: AlriRuntimeInstallRequest,
  ): Promise<AlriRuntimeInstallation> {
    validateRuntimeInstallRequest(request);
    request.signal?.throwIfAborted();
    return await this.installValidated(request);
  }

  private async installValidated(
    request: AlriRuntimeInstallRequest,
  ): Promise<AlriRuntimeInstallation> {
    if (request.runtime === "llama.cpp") {
      const installation = request.source === true
        ? await this.installLlamaCppSource(request)
        : await this.installLlamaCppPrebuilt(request);
      return toPublicInstallation(installation);
    }
    if (request.runtime === "sglang" || request.runtime === "vllm") {
      request.onProgress?.({
        stage: "resolve",
        message: `Resolving ${displayRuntime(request.runtime)} for the current host.`,
      });
      const installation = await this.dependencies.pythonRuntimeManager.install({
        runtime: request.runtime,
        ...(request.version === undefined
          ? {}
          : { packageVersion: request.version }),
        ...(request.pythonExecutablePath === undefined
          ? {}
          : { pythonExecutablePath: request.pythonExecutablePath }),
        ...(request.reinstall === undefined
          ? {}
          : { reinstall: request.reinstall }),
        ...(request.signal === undefined
          ? {}
          : { signal: toNativeAbortSignal(request.signal) }),
      });
      request.onProgress?.({
        stage: "activate",
        message: `${displayRuntime(request.runtime)} is installed and selected.`,
      });
      return toPublicInstallation(installation);
    }
    const unsupported = request as { readonly runtime?: unknown };
    throw new AlriError(`Unsupported runtime: ${String(unsupported.runtime)}`, {
      code: "unsupportedRuntime",
      hint: "Choose llama.cpp, sglang, or vllm.",
    });
  }

  public async list(
    runtime?: AlriRuntimeName,
  ): Promise<readonly AlriRuntimeInstallation[]> {
    const validatedRuntime =
      runtime === undefined
        ? undefined
        : requirePublicRuntimeName(runtime) as RuntimeName;
    const installations = await this.dependencies.installationStore.list(
      validatedRuntime,
    );
    return Object.freeze(installations.map(toPublicInstallation));
  }

  public async getSelected(
    runtime: AlriRuntimeName,
  ): Promise<AlriRuntimeInstallation | undefined> {
    const validatedRuntime = requirePublicRuntimeName(runtime);
    const installation =
      await this.dependencies.installationStore.getSelected(validatedRuntime);
    return installation === undefined
      ? undefined
      : toPublicInstallation(installation);
  }

  private async installLlamaCppPrebuilt(
    request: Extract<
      AlriRuntimeInstallRequest,
      { readonly runtime: "llama.cpp"; readonly source?: false }
    >,
  ): Promise<AlriRuntimeInstallation> {
    const backend = await this.resolveLlamaCppBackend(request, "prebuilt");
    return await this.dependencies.llamaCppInstaller.install({
      ...(request.version === undefined ? {} : { version: request.version }),
      backend,
      ...(request.cudaVersion === undefined
        ? {}
        : { cudaVersion: request.cudaVersion }),
      ...(request.syclPrecision === undefined
        ? {}
        : { syclPrecision: request.syclPrecision }),
      ...(request.reinstall === undefined
        ? {}
        : { reinstall: request.reinstall }),
      ...(request.signal === undefined
        ? {}
        : { signal: toNativeAbortSignal(request.signal) }),
      ...(request.onProgress === undefined
        ? {}
        : { onProgress: request.onProgress }),
    });
  }

  private async installLlamaCppSource(
    request: Extract<
      AlriRuntimeInstallRequest,
      { readonly runtime: "llama.cpp"; readonly source: true }
    >,
  ): Promise<AlriRuntimeInstallation> {
    if (request.version === "latest") {
      throw new AlriError(
        "A llama.cpp source installation requires an exact official tag.",
        {
          code: "invalidArguments",
          hint: "Use an exact tag such as b10250, or omit source to use an official prebuilt release.",
        },
      );
    }
    const backend = await this.resolveLlamaCppBackend(request, "source");
    return await this.dependencies.llamaCppSourceInstaller.install({
      tag: request.version,
      backend,
      ...(request.jobs === undefined ? {} : { jobs: request.jobs }),
      ...(request.syclPrecision === undefined
        ? {}
        : { syclPrecision: request.syclPrecision }),
      ...(request.nativeOptimization === undefined
        ? {}
        : { nativeOptimization: request.nativeOptimization }),
      ...(request.cmakeDefinitions === undefined
        ? {}
        : { cmakeDefinitions: request.cmakeDefinitions }),
      ...(request.gitExecutable === undefined
        ? {}
        : { gitExecutable: request.gitExecutable }),
      ...(request.cmakeExecutable === undefined
        ? {}
        : { cmakeExecutable: request.cmakeExecutable }),
      ...(request.buildTimeoutMilliseconds === undefined
        ? {}
        : { buildTimeoutMilliseconds: request.buildTimeoutMilliseconds }),
      ...(request.reinstall === undefined
        ? {}
        : { reinstall: request.reinstall }),
      ...(request.signal === undefined
        ? {}
        : { signal: toNativeAbortSignal(request.signal) }),
      ...(request.onProgress === undefined
        ? {}
        : { onProgress: request.onProgress }),
    });
  }

  private async resolveLlamaCppBackend(
    request: Extract<
      AlriRuntimeInstallRequest,
      { readonly runtime: "llama.cpp" }
    >,
    mode: "prebuilt" | "source",
  ) {
    const requestedBackend = request.backend ?? "auto";
    if (requestedBackend !== "auto") {
      return requestedBackend;
    }
    request.signal?.throwIfAborted();
    const selection = await this.dependencies.llamaCppAutoBackendSelector.select(
      { mode },
    );
    request.signal?.throwIfAborted();
    request.onProgress?.({
      stage: "resolve",
      message: selection.explanation,
    });
    return selection.backend;
  }
}

function validateRuntimeInstallRequest(
  request: AlriRuntimeInstallRequest,
): void {
  const record = requirePublicRecord(request, "runtime install request");
  const runtime = requirePublicRuntimeName(record.runtime);
  validateOptionalPublicBoolean(record.reinstall, "reinstall");
  validateOptionalPublicSignal(record.signal);
  validateOptionalPublicFunction(record.onProgress, "onProgress");
  if (record.version !== undefined) {
    requirePublicText(record.version, "version");
  }

  if (runtime === "llama.cpp") {
    if (
      record.source !== undefined &&
      typeof record.source !== "boolean"
    ) {
      throw invalidPublicInput("source must be a boolean");
    }
    assertPublicKeys(
      record,
      record.source === true ? llamaCppSourceKeys : llamaCppPrebuiltKeys,
      "llama.cpp install request",
    );
    if (record.source === true && record.version === undefined) {
      throw invalidPublicInput(
        "a llama.cpp source install requires an exact version",
      );
    }
    if (
      record.backend !== undefined &&
      (typeof record.backend !== "string" ||
        !runtimeBackends.has(record.backend))
    ) {
      throw invalidPublicInput("backend is not supported");
    }
    if (
      record.syclPrecision !== undefined &&
      record.syclPrecision !== "fp32" &&
      record.syclPrecision !== "fp16"
    ) {
      throw invalidPublicInput("syclPrecision must be fp32 or fp16");
    }
    if (record.cudaVersion !== undefined) {
      const cudaVersion = requirePublicText(
        record.cudaVersion,
        "cudaVersion",
      );
      if (!/^\d+(?:\.\d+)*$/u.test(cudaVersion)) {
        throw invalidPublicInput("cudaVersion must be numeric");
      }
    }
    if (record.gitExecutable !== undefined) {
      requirePublicText(record.gitExecutable, "gitExecutable");
    }
    if (record.cmakeExecutable !== undefined) {
      requirePublicText(record.cmakeExecutable, "cmakeExecutable");
    }
    if (record.cmakeDefinitions !== undefined) {
      const definitions = requirePublicRecord(
        record.cmakeDefinitions,
        "cmakeDefinitions",
      );
      for (const [name, value] of Object.entries(definitions)) {
        if (
          !/^[A-Z][A-Z0-9_]*$/u.test(name) ||
          (typeof value !== "string" &&
            typeof value !== "number" &&
            typeof value !== "boolean") ||
          (typeof value === "number" && !Number.isFinite(value))
        ) {
          throw invalidPublicInput(
            `cmakeDefinitions contains invalid entry ${name}`,
          );
        }
      }
    }
    validateOptionalPublicBoolean(
      record.nativeOptimization,
      "nativeOptimization",
    );
    validateOptionalPositiveInteger(record.jobs, "jobs");
    validateOptionalPositiveInteger(
      record.buildTimeoutMilliseconds,
      "buildTimeoutMilliseconds",
    );
    return;
  }

  assertPublicKeys(record, pythonRuntimeKeys, `${runtime} install request`);
  if (record.pythonExecutablePath !== undefined) {
    requirePublicText(record.pythonExecutablePath, "pythonExecutablePath");
  }
}

function validateOptionalPositiveInteger(value: unknown, name: string): void {
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value) || (value as number) <= 0)
  ) {
    throw invalidPublicInput(`${name} must be a positive integer`);
  }
}

function matchesEnsureRequest(
  installation: AlriRuntimeInstallation,
  request: Extract<
    AlriRuntimeInstallRequest,
    { readonly runtime: "llama.cpp"; readonly source?: false }
  >,
): boolean {
  const manifest = installation.manifest;
  const versionMatches =
    request.version === undefined ||
    request.version === "latest" ||
    request.version === manifest.version;
  const backend = request.backend ?? "auto";
  const backendMatches = backend === "auto" || backend === manifest.backend;
  const variantMatches =
    request.cudaVersion !== undefined
      ? manifest.backend === "cuda" &&
        manifest.variant === request.cudaVersion
      : request.syclPrecision !== undefined
        ? manifest.backend === "sycl" &&
          manifest.variant === request.syclPrecision
        : true;
  const implicitLatestIsServeCompatible =
    request.version !== undefined && request.version !== "latest"
      ? true
      : isManagedServeCompatible(manifest.version);
  return (
    manifest.platform === process.platform &&
    manifest.architecture === process.arch &&
    versionMatches &&
    backendMatches &&
    variantMatches &&
    implicitLatestIsServeCompatible
  );
}

function isManagedServeCompatible(version: string): boolean {
  try {
    assertManagedLlamaCppServeVersion(version);
    return true;
  } catch {
    return false;
  }
}

function toPublicInstallation(
  installation: AlriRuntimeInstallation,
): AlriRuntimeInstallation {
  const manifest = installation.manifest;
  return Object.freeze({
    directory: installation.directory,
    manifest: Object.freeze({
      ...manifest,
      executables: Object.freeze({ ...manifest.executables }),
      capabilities: Object.freeze([...manifest.capabilities]),
      assets: Object.freeze(
        manifest.assets.map((asset) => Object.freeze({ ...asset })),
      ),
    }),
  });
}

function displayRuntime(runtime: "sglang" | "vllm"): "SGLang" | "vLLM" {
  return runtime === "sglang" ? "SGLang" : "vLLM";
}
