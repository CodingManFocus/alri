export const runtimeNames = ["llama.cpp", "sglang", "vllm"] as const;

export type RuntimeName = (typeof runtimeNames)[number];
export type RuntimeSupportLevel = "stable" | "beta";
export type RuntimeBackend =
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

export interface RuntimeDescriptor {
  readonly name: RuntimeName;
  readonly displayName: string;
  readonly supportLevel: RuntimeSupportLevel;
  readonly description: string;
  readonly supportedPlatforms: readonly NodeJS.Platform[];
  readonly defaultBackend: RuntimeBackend;
}

export interface RuntimeInstallRecord {
  readonly schemaVersion: 1;
  readonly runtime: RuntimeName;
  readonly version: string;
  readonly backend: RuntimeBackend;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly installDirectory: string;
  readonly executablePath: string;
  readonly sourceUrl: string;
  readonly sha256: string;
  readonly installedAt: string;
}

export function isRuntimeName(value: string): value is RuntimeName {
  return runtimeNames.includes(value as RuntimeName);
}
