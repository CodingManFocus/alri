import type { PythonRuntimeDefinition } from "../python/pythonRuntimeTypes.js";

export const vllmRuntimeDefinition: PythonRuntimeDefinition = {
  runtime: "vllm",
  displayName: "vLLM",
  packageName: "vllm",
  importName: "vllm",
  defaultPackageVersion: "0.26.0",
  packageProjectUrl: "https://pypi.org/project/vllm/",
  pipInstallArguments: [
    "--extra-index-url",
    "https://download.pytorch.org/whl/cu129",
  ],
  cudaWheelVariant: "cu129",
  documentationUrl: "https://docs.vllm.ai/en/latest/getting_started/quickstart/",
  supportedArchitectures: ["x64", "arm64"],
  pythonVersionRange: {
    minimumInclusive: { major: 3, minor: 10 },
    maximumExclusive: { major: 3, minor: 14 },
  },
  minimumGlibcVersion: "2.28",
  nvidiaRequirements: {
    minimumComputeCapability: "7.5",
    minimumDriverSupportedCudaVersion: "12.9",
  },
  serverEntryPoint: {
    kind: "consoleScript",
    executableName: "vllm",
    leadingArguments: ["serve"],
  },
  capabilities: ["server", "openai-compatible-api"],
};
