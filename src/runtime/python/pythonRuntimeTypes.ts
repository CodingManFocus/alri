import type { CommandResult, CommandSpec } from "../../domain/process.js";
import type { RuntimeName } from "../../domain/runtime.js";

export type PythonRuntimeName = Extract<RuntimeName, "sglang" | "vllm">;

export interface ShellFreeCommandSpec extends CommandSpec {
  readonly shell: false;
}

export interface PythonVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export interface PythonVersionRange {
  readonly minimumInclusive: Readonly<Pick<PythonVersion, "major" | "minor">>;
  readonly maximumExclusive?: Readonly<Pick<PythonVersion, "major" | "minor">>;
}

export interface PythonExecutableInfo {
  readonly executablePath: string;
  readonly implementation: string;
  readonly version: string;
  readonly versionInfo: PythonVersion;
  readonly platform: string;
  readonly hasVenv: boolean;
  readonly hasEnsurepip: boolean;
  readonly libcName: string;
  readonly libcVersion: string;
}

export interface NvidiaDeviceInfo {
  readonly name: string;
  readonly computeCapability: string;
}

export interface NvidiaEnvironmentInfo {
  readonly driverVersion: string;
  /** The maximum CUDA version reported as supported by the installed driver. */
  readonly driverSupportedCudaVersion: string;
  readonly devices: readonly NvidiaDeviceInfo[];
}

export interface NvidiaRuntimeRequirements {
  readonly minimumComputeCapability: string;
  readonly minimumDriverSupportedCudaVersion: string;
}

export interface PythonRuntimeServerEntryPoint {
  readonly kind: "pythonModule" | "consoleScript";
  readonly executableName: string;
  readonly leadingArguments: readonly string[];
}

export interface PythonRuntimeDefinition {
  readonly runtime: PythonRuntimeName;
  readonly displayName: string;
  readonly packageName: string;
  readonly importName: string;
  readonly defaultPackageVersion: string;
  readonly packageProjectUrl: string;
  readonly pipInstallArguments: readonly string[];
  readonly cudaWheelVariant: string;
  readonly documentationUrl: string;
  readonly supportedArchitectures: readonly NodeJS.Architecture[];
  readonly pythonVersionRange: PythonVersionRange;
  readonly minimumGlibcVersion: string;
  readonly nvidiaRequirements: NvidiaRuntimeRequirements;
  readonly serverEntryPoint: PythonRuntimeServerEntryPoint;
  readonly capabilities: readonly string[];
}

export interface PythonRuntimeInstallPlan {
  readonly runtime: PythonRuntimeName;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly packageRequirement: string;
  readonly installationDirectory: string;
  readonly virtualEnvironmentDirectory: string;
  readonly systemPythonExecutablePath: string;
  readonly virtualEnvironmentPythonPath: string;
  readonly serverExecutablePath: string;
  readonly createVirtualEnvironmentCommand: ShellFreeCommandSpec;
  readonly installPackageCommand: ShellFreeCommandSpec;
  readonly verifyPackageCommand: ShellFreeCommandSpec;
}

export interface PythonRuntimeManifestMetadata {
  readonly schemaVersion: 1;
  readonly runtime: PythonRuntimeName;
  readonly runtimeVersion: string;
  readonly package: {
    readonly name: string;
    readonly version: string;
    readonly sourceUrl: string;
    readonly cudaVariant: string;
  };
  readonly platform: "linux";
  readonly architecture: NodeJS.Architecture;
  readonly backend: "cuda";
  readonly python: {
    readonly implementation: string;
    readonly version: string;
    readonly executableRelativePath: string;
  };
  readonly accelerator: {
    readonly vendor: "nvidia";
    readonly driverVersion: string;
    readonly driverSupportedCudaVersion: string;
    readonly devices: readonly NvidiaDeviceInfo[];
  };
  readonly virtualEnvironmentRelativePath: string;
  readonly serverEntryPoint: {
    readonly kind: "pythonModule" | "consoleScript";
    readonly executableRelativePath: string;
    readonly leadingArguments: readonly string[];
  };
  readonly capabilities: readonly string[];
}

export interface PythonRuntimeInstallResult {
  readonly installationDirectory: string;
  readonly virtualEnvironmentDirectory: string;
  readonly pythonExecutablePath: string;
  readonly serverExecutablePath: string;
  readonly reused: boolean;
  readonly manifestMetadata: PythonRuntimeManifestMetadata;
}

export interface PythonRuntimeInstallRequest {
  readonly installationDirectory: string;
  readonly packageVersion?: string;
  readonly pythonExecutablePath?: string;
  readonly reinstall?: boolean;
  readonly signal?: AbortSignal;
}

export type PythonRuntimePathKind =
  | "missing"
  | "file"
  | "directory"
  | "symbolicLink"
  | "other";

export interface PythonRuntimeFileSystem {
  pathExists(path: string): Promise<boolean>;
  isExecutableFile(path: string): Promise<boolean>;
  getPathKind(path: string): Promise<PythonRuntimePathKind>;
  realPath(path: string): Promise<string>;
  readSymbolicLink(path: string): Promise<string>;
  ensureDirectory(path: string): Promise<void>;
  removeDirectory(path: string): Promise<void>;
  removePath(path: string): Promise<void>;
  createDirectorySymbolicLink(target: string, path: string): Promise<void>;
  renamePath(sourcePath: string, destinationPath: string): Promise<void>;
}

export interface PythonRuntimeCommandExecutor {
  run(
    command: CommandSpec,
    options?: PythonRuntimeCommandRunOptions,
  ): Promise<CommandResult>;
}

export interface PythonRuntimeCommandRunOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds?: number;
}
