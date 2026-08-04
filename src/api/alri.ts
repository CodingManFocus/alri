import type { ModelRecord, ResolvedModel } from "../domain/model.js";
import type {
  OpenAiCompatibleClient,
  OpenAiCompatibleClientOptions,
} from "./openAiCompatibleClient.js";
import type { AlriAbortSignal } from "./platformTypes.js";

export type AlriRuntimeName = "llama.cpp" | "sglang" | "vllm";

export type AlriRuntimeBackend =
  | "auto"
  | "cpu"
  | "metal"
  | "cuda"
  | "vulkan"
  | "rocm"
  | "openvino"
  | "sycl"
  | "hip"
  | "opencl";

export type AlriPlatform =
  | "aix"
  | "android"
  | "darwin"
  | "freebsd"
  | "haiku"
  | "linux"
  | "openbsd"
  | "sunos"
  | "win32"
  | "cygwin"
  | "netbsd";

export type AlriArchitecture =
  | "arm"
  | "arm64"
  | "ia32"
  | "loong64"
  | "mips"
  | "mipsel"
  | "ppc"
  | "ppc64"
  | "riscv64"
  | "s390"
  | "s390x"
  | "x64";

export interface AlriPaths {
  readonly rootDirectory: string;
  readonly runtimesDirectory: string;
  readonly modelsDirectory: string;
  readonly logsDirectory: string;
  readonly stateDirectory: string;
  readonly temporaryDirectory: string;
}

export type AlriProgressStage =
  | "resolve"
  | "download"
  | "extract"
  | "verify"
  | "activate";

export interface AlriProgressEvent {
  readonly stage: AlriProgressStage;
  readonly message: string;
  readonly completedBytes?: number;
  readonly totalBytes?: number;
}

export type AlriProgressReporter = (event: AlriProgressEvent) => void;

export type AlriIntegrityTrust =
  | "upstreamVerified"
  | "userVerified"
  | "recordedOnly";

export interface AlriInstalledAsset {
  readonly name: string;
  readonly sourceUrl: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly integrityTrust: AlriIntegrityTrust;
}

export interface AlriRuntimeManifest {
  readonly schemaVersion: 1;
  readonly installId: string;
  readonly runtime: AlriRuntimeName;
  readonly version: string;
  readonly backend: Exclude<AlriRuntimeBackend, "auto">;
  readonly variant?: string;
  readonly platform: AlriPlatform;
  readonly architecture: AlriArchitecture;
  readonly executables: Readonly<Record<string, string>>;
  readonly capabilities: readonly string[];
  readonly assets: readonly AlriInstalledAsset[];
  readonly installedAt: string;
  readonly alriVersion: string;
}

export interface AlriRuntimeInstallation {
  readonly directory: string;
  readonly manifest: AlriRuntimeManifest;
}

export interface AlriRuntimeDescriptor {
  readonly name: AlriRuntimeName;
  readonly displayName: string;
  readonly supportLevel: "stable" | "beta";
  readonly description: string;
  readonly supportedPlatforms: readonly AlriPlatform[];
  readonly defaultBackend: AlriRuntimeBackend;
}

interface AlriRuntimeInstallRequestBase {
  readonly reinstall?: boolean;
  readonly signal?: AlriAbortSignal;
  readonly onProgress?: AlriProgressReporter;
}

export interface AlriLlamaCppPrebuiltInstallRequest
  extends AlriRuntimeInstallRequestBase {
  readonly runtime: "llama.cpp";
  readonly source?: false;
  readonly version?: string;
  readonly backend?: AlriRuntimeBackend;
  readonly cudaVersion?: string;
  readonly syclPrecision?: "fp32" | "fp16";
}

export interface AlriLlamaCppSourceInstallRequest
  extends AlriRuntimeInstallRequestBase {
  readonly runtime: "llama.cpp";
  readonly source: true;
  readonly version: string;
  readonly backend?: AlriRuntimeBackend;
  readonly jobs?: number;
  readonly syclPrecision?: "fp32" | "fp16";
  readonly nativeOptimization?: boolean;
  readonly cmakeDefinitions?: Readonly<
    Record<string, string | number | boolean>
  >;
  readonly gitExecutable?: string;
  readonly cmakeExecutable?: string;
  readonly buildTimeoutMilliseconds?: number;
}

export interface AlriPythonRuntimeInstallRequest
  extends AlriRuntimeInstallRequestBase {
  readonly runtime: "sglang" | "vllm";
  readonly version?: string;
  readonly pythonExecutablePath?: string;
}

export type AlriRuntimeInstallRequest =
  | AlriLlamaCppPrebuiltInstallRequest
  | AlriLlamaCppSourceInstallRequest
  | AlriPythonRuntimeInstallRequest;

export interface AlriRuntimeService {
  readonly descriptors: readonly AlriRuntimeDescriptor[];
  ensure(
    request: AlriRuntimeInstallRequest,
  ): Promise<AlriRuntimeInstallation>;
  install(
    request: AlriRuntimeInstallRequest,
  ): Promise<AlriRuntimeInstallation>;
  list(runtime?: AlriRuntimeName): Promise<readonly AlriRuntimeInstallation[]>;
  getSelected(
    runtime: AlriRuntimeName,
  ): Promise<AlriRuntimeInstallation | undefined>;
}

export interface AlriDownloadProgress {
  readonly downloadedBytes: number;
  readonly totalBytes: number | undefined;
}

export interface AlriModelResolveOptions {
  readonly expectedSha256?: string;
  readonly signal?: AlriAbortSignal;
  readonly onProgress?: (progress: AlriDownloadProgress) => void;
}

export interface AlriModelRegisterRequest extends AlriModelResolveOptions {
  readonly name: string;
  readonly reference: string;
  readonly copy?: boolean;
  readonly force?: boolean;
}

export interface AlriModelService {
  register(request: AlriModelRegisterRequest): Promise<ModelRecord>;
  resolve(
    reference: string,
    options?: AlriModelResolveOptions,
  ): Promise<ResolvedModel>;
  list(): Promise<readonly ModelRecord[]>;
}

export type AlriLlamaCppGpuLayers = number | "auto" | "all";
export type AlriLlamaCppFlashAttention = boolean | "auto";
export type AlriLlamaCppSplitMode = "none" | "layer" | "row" | "tensor";

interface AlriServerStartRequestBase {
  readonly model: string;
  readonly host?: string;
  readonly port?: number;
  readonly allowNetwork?: boolean;
  readonly startupTimeoutMilliseconds?: number;
  readonly healthIntervalMilliseconds?: number;
  readonly signal?: AlriAbortSignal;
}

export interface AlriLlamaCppServerStartRequest
  extends AlriServerStartRequestBase {
  readonly runtime?: "llama.cpp";
  readonly expectedSha256?: string;
  readonly onProgress?: (progress: AlriDownloadProgress) => void;
  readonly alias?: string;
  readonly ctxSize?: number;
  readonly gpuLayers?: AlriLlamaCppGpuLayers;
  readonly threads?: number;
  readonly threadsBatch?: number;
  readonly parallel?: number;
  readonly batchSize?: number;
  readonly ubatchSize?: number;
  readonly threadsHttp?: number;
  readonly timeoutSeconds?: number;
  readonly flashAttention?: AlriLlamaCppFlashAttention;
  readonly splitMode?: AlriLlamaCppSplitMode;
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

export type AlriPythonServerDataType =
  | "auto"
  | "bfloat16"
  | "float"
  | "float16"
  | "float32"
  | "half";

interface AlriPythonServerStartRequestBase
  extends AlriServerStartRequestBase {
  readonly tensorParallelSize?: number;
  readonly servedModelName?: string;
  readonly trustRemoteCode?: boolean;
  readonly dataType?: AlriPythonServerDataType;
  readonly extraArgs?: readonly string[];
  readonly workingDirectory?: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export interface AlriSglangServerStartRequest
  extends AlriPythonServerStartRequestBase {
  readonly runtime: "sglang";
  readonly contextLength?: number;
  readonly memoryFractionStatic?: number;
  readonly disableCudaGraph?: boolean;
}

export interface AlriVllmServerStartRequest
  extends AlriPythonServerStartRequestBase {
  readonly runtime: "vllm";
  readonly maxModelLength?: number;
  readonly gpuMemoryUtilization?: number;
  readonly generationConfig?: "auto" | "vllm" | string;
}

export type AlriServerStartRequest =
  | AlriLlamaCppServerStartRequest
  | AlriSglangServerStartRequest
  | AlriVllmServerStartRequest;

export interface AlriRunningServer {
  readonly runtime: AlriRuntimeName;
  readonly version: string;
  readonly modelReference: string;
  readonly runtimeModel: string;
  readonly servedModelName: string;
  readonly baseUrl: string;
  readonly apiBaseUrl: string;
  readonly healthEndpoint: string;
  readonly startupMilliseconds: number;
  readonly installation: AlriRuntimeInstallation;
  readonly inference: OpenAiCompatibleClient;
  readonly closed: Promise<void>;
  stop(): Promise<void>;
}

export interface AlriServerService {
  start(request: AlriServerStartRequest): Promise<AlriRunningServer>;
}

export type AlriDiagnosticStatus = "pass" | "info" | "warning";

export interface AlriDiagnosticCheck {
  readonly name: string;
  readonly status: AlriDiagnosticStatus;
  readonly message: string;
}

export interface AlriDiagnosticReport {
  readonly platform: AlriPlatform;
  readonly architecture: AlriArchitecture;
  readonly nodeVersion: string;
  readonly checks: readonly AlriDiagnosticCheck[];
  readonly installations: readonly AlriRuntimeManifest[];
}

export interface AlriDiagnosticService {
  inspect(): Promise<AlriDiagnosticReport>;
}

export interface Alri {
  readonly paths: AlriPaths;
  readonly runtimes: AlriRuntimeService;
  readonly models: AlriModelService;
  readonly servers: AlriServerService;
  readonly diagnostics: AlriDiagnosticService;
  createInferenceClient(
    options: OpenAiCompatibleClientOptions,
  ): OpenAiCompatibleClient;
}

export interface CreateAlriOptions {
  readonly rootDirectory?: string;
  readonly workingDirectory?: string;
  readonly githubToken?: string;
  readonly huggingFaceToken?: string;
}
