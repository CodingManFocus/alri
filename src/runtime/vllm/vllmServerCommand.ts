import { join } from "node:path";

import {
  appendExtraArguments,
  appendPythonServerCommonArguments,
  combineProtectedOptions,
  createShellFreeServerCommand,
  type PythonServerCommonOptions,
  requireFraction,
  requireModel,
  requirePositiveInteger,
  requireText,
} from "../python/pythonServerCommand.js";
import type { ShellFreeCommandSpec } from "../python/pythonRuntimeTypes.js";

export interface VllmServerOptions extends PythonServerCommonOptions {
  readonly maxModelLength?: number;
  readonly gpuMemoryUtilization?: number;
  readonly generationConfig?: "auto" | "vllm" | string;
}

export function buildVllmServerCommand(
  virtualEnvironmentDirectory: string,
  options: VllmServerOptions,
): ShellFreeCommandSpec {
  const executablePath = join(virtualEnvironmentDirectory, "bin", "vllm");
  const arguments_ = ["serve", requireModel(options.model)];
  appendPythonServerCommonArguments(arguments_, options);
  if (options.maxModelLength !== undefined) {
    arguments_.push(
      "--max-model-len",
      String(requirePositiveInteger(options.maxModelLength, "maxModelLength")),
    );
  }
  if (options.gpuMemoryUtilization !== undefined) {
    arguments_.push(
      "--gpu-memory-utilization",
      String(
        requireFraction(
          options.gpuMemoryUtilization,
          "gpuMemoryUtilization",
        ),
      ),
    );
  }
  if (options.generationConfig !== undefined) {
    arguments_.push(
      "--generation-config",
      requireText(options.generationConfig, "generationConfig"),
    );
  }
  appendExtraArguments(
    arguments_,
    options.extraArgs,
    combineProtectedOptions([
      "--model",
      "--max-model-len",
      "--gpu-memory-utilization",
      "--generation-config",
    ]),
  );
  return createShellFreeServerCommand(executablePath, arguments_, options);
}
