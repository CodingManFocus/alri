import { join } from "node:path";

import type { InstalledPythonPackage } from "./installedPythonPackage.js";
import { virtualEnvironmentDirectoryName } from "./pythonRuntimeInstallPlan.js";
import type {
  NvidiaEnvironmentInfo,
  PythonRuntimeDefinition,
  PythonRuntimeInstallPlan,
  PythonRuntimeManifestMetadata,
} from "./pythonRuntimeTypes.js";

export function createPythonRuntimeManifestMetadata(
  definition: PythonRuntimeDefinition,
  plan: PythonRuntimeInstallPlan,
  installedPackage: InstalledPythonPackage,
  nvidiaEnvironment: NvidiaEnvironmentInfo,
  architecture: NodeJS.Architecture,
): PythonRuntimeManifestMetadata {
  const pythonExecutableRelativePath = join(
    virtualEnvironmentDirectoryName,
    "bin",
    "python",
  );
  const serverExecutableRelativePath = join(
    virtualEnvironmentDirectoryName,
    "bin",
    definition.serverEntryPoint.executableName,
  );
  return {
    schemaVersion: 1,
    runtime: definition.runtime,
    runtimeVersion: plan.packageVersion,
    package: {
      name: definition.packageName,
      version: installedPackage.distributionVersion,
      sourceUrl: `${definition.packageProjectUrl}${plan.packageVersion}/`,
      cudaVariant: definition.cudaWheelVariant,
    },
    platform: "linux",
    architecture,
    backend: "cuda",
    python: {
      implementation: installedPackage.implementation,
      version: installedPackage.pythonVersion,
      executableRelativePath: pythonExecutableRelativePath,
    },
    accelerator: {
      vendor: "nvidia",
      driverVersion: nvidiaEnvironment.driverVersion,
      driverSupportedCudaVersion:
        nvidiaEnvironment.driverSupportedCudaVersion,
      devices: nvidiaEnvironment.devices.map((device) => ({ ...device })),
    },
    virtualEnvironmentRelativePath: virtualEnvironmentDirectoryName,
    serverEntryPoint: {
      kind: definition.serverEntryPoint.kind,
      executableRelativePath: serverExecutableRelativePath,
      leadingArguments: [...definition.serverEntryPoint.leadingArguments],
    },
    capabilities: [...definition.capabilities],
  };
}
