import type { PythonRuntimeDefinition } from "../python/pythonRuntimeTypes.js";

export const sglangRuntimeDefinition: PythonRuntimeDefinition = {
  runtime: "sglang",
  displayName: "SGLang",
  packageName: "sglang",
  importName: "sglang",
  defaultPackageVersion: "0.5.16",
  packageProjectUrl: "https://pypi.org/project/sglang/",
  pipInstallArguments: [],
  cudaWheelVariant: "cu130",
  documentationUrl: "https://docs.sglang.io/docs/get-started/install",
  supportedArchitectures: ["x64", "arm64"],
  pythonVersionRange: {
    minimumInclusive: { major: 3, minor: 10 },
    maximumExclusive: { major: 3, minor: 14 },
  },
  minimumGlibcVersion: "2.34",
  nvidiaRequirements: {
    minimumComputeCapability: "7.5",
    minimumDriverSupportedCudaVersion: "13.0",
  },
  serverEntryPoint: {
    kind: "pythonModule",
    executableName: "python",
    leadingArguments: ["-m", "sglang.launch_server"],
  },
  capabilities: [
    "server",
    "openai-compatible-api",
    "native-generation-api",
  ],
};
