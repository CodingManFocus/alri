import type {
  RuntimeDescriptor,
  RuntimeName,
} from "../domain/runtime.js";

const descriptors: Readonly<Record<RuntimeName, RuntimeDescriptor>> = {
  "llama.cpp": {
    name: "llama.cpp",
    displayName: "llama.cpp",
    supportLevel: "stable",
    description: "Native GGUF inference and OpenAI-compatible HTTP server",
    supportedPlatforms: ["darwin", "linux", "win32"],
    defaultBackend: "auto",
  },
  sglang: {
    name: "sglang",
    displayName: "SGLang",
    supportLevel: "beta",
    description: "Python-based high-performance structured generation runtime",
    supportedPlatforms: ["linux"],
    defaultBackend: "cuda",
  },
  vllm: {
    name: "vllm",
    displayName: "vLLM",
    supportLevel: "beta",
    description: "Python-based high-throughput OpenAI-compatible server",
    supportedPlatforms: ["linux"],
    defaultBackend: "cuda",
  },
};

export function getRuntimeDescriptor(name: RuntimeName): RuntimeDescriptor {
  return descriptors[name];
}

export function listRuntimeDescriptors(): readonly RuntimeDescriptor[] {
  return Object.values(descriptors);
}

