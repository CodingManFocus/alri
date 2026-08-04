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
} from "../python/pythonServerCommand.js";
import type { ShellFreeCommandSpec } from "../python/pythonRuntimeTypes.js";

export interface SglangServerOptions extends PythonServerCommonOptions {
  readonly contextLength?: number;
  readonly memoryFractionStatic?: number;
  readonly disableCudaGraph?: boolean;
}

export function buildSglangServerCommand(
  virtualEnvironmentDirectory: string,
  options: SglangServerOptions,
): ShellFreeCommandSpec {
  const executablePath = join(virtualEnvironmentDirectory, "bin", "python");
  const arguments_ = [
    "-m",
    "sglang.launch_server",
    "--model-path",
    requireModel(options.model),
  ];
  appendPythonServerCommonArguments(arguments_, options);
  if (options.contextLength !== undefined) {
    arguments_.push(
      "--context-length",
      String(requirePositiveInteger(options.contextLength, "contextLength")),
    );
  }
  if (options.memoryFractionStatic !== undefined) {
    arguments_.push(
      "--mem-fraction-static",
      String(
        requireFraction(
          options.memoryFractionStatic,
          "memoryFractionStatic",
        ),
      ),
    );
  }
  if (options.disableCudaGraph === true) {
    arguments_.push(
      "--cuda-graph-backend-decode",
      "disabled",
      "--cuda-graph-backend-prefill",
      "disabled",
    );
  }
  appendExtraArguments(
    arguments_,
    options.extraArgs,
    combineProtectedOptions([
      "--model",
      "--model-path",
      "--context-length",
      "--mem-fraction-static",
      "--disable-cuda-graph",
      "--cuda-graph-backend-decode",
      "--cuda-graph-backend-prefill",
    ]),
  );
  return createShellFreeServerCommand(executablePath, arguments_, options);
}
