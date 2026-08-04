import { AlriError } from "../../domain/errors.js";
import {
  rethrowIfPythonRuntimeCancelled,
  throwIfPythonRuntimeCancelled,
} from "./pythonRuntimeCancellation.js";
import type {
  NvidiaDeviceInfo,
  NvidiaEnvironmentInfo,
  PythonRuntimeCommandExecutor,
  ShellFreeCommandSpec,
} from "./pythonRuntimeTypes.js";

const nvidiaSmiExecutable = "nvidia-smi";
const nvidiaEnvironmentProbeTimeoutMilliseconds = 15_000;

export class NvidiaEnvironmentProbe {
  public constructor(private readonly commandExecutor: PythonRuntimeCommandExecutor) {}

  public async probe(signal?: AbortSignal): Promise<NvidiaEnvironmentInfo> {
    throwIfPythonRuntimeCancelled(signal);
    try {
      const deviceResult = await this.commandExecutor.run(
        createNvidiaDeviceQueryCommand(),
        createProbeRunOptions(signal),
      );
      throwIfPythonRuntimeCancelled(signal);
      if (deviceResult.exitCode !== 0) {
        throw gpuEnvironmentError(
          `nvidia-smi could not query an NVIDIA GPU${formatDiagnostic(deviceResult.stderr)}.`,
        );
      }
      const { driverVersion, devices } = parseDeviceQuery(deviceResult.stdout);

      const summaryResult = await this.commandExecutor.run(
        createNvidiaSummaryCommand(),
        createProbeRunOptions(signal),
      );
      throwIfPythonRuntimeCancelled(signal);
      if (summaryResult.exitCode !== 0) {
        throw gpuEnvironmentError(
          `nvidia-smi could not report CUDA compatibility${formatDiagnostic(summaryResult.stderr)}.`,
        );
      }

      const driverSupportedCudaVersion = parseDriverSupportedCudaVersion(
        summaryResult.stdout,
      );
      return {
        driverVersion,
        driverSupportedCudaVersion,
        devices,
      };
    } catch (error) {
      rethrowIfPythonRuntimeCancelled(error, signal);
      if (error instanceof AlriError) {
        throw error;
      }

      throw gpuEnvironmentError(
        `Unable to run nvidia-smi: ${errorMessage(error)}.`,
        error,
      );
    }
  }
}

function createProbeRunOptions(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
  readonly timeoutMilliseconds: number;
} {
  return {
    ...(signal === undefined ? {} : { signal }),
    timeoutMilliseconds: nvidiaEnvironmentProbeTimeoutMilliseconds,
  };
}

export function createNvidiaDeviceQueryCommand(): ShellFreeCommandSpec {
  return {
    executablePath: nvidiaSmiExecutable,
    arguments: [
      "--query-gpu=name,driver_version,compute_cap",
      "--format=csv,noheader,nounits",
    ],
    shell: false,
  };
}

export function createNvidiaSummaryCommand(): ShellFreeCommandSpec {
  return {
    executablePath: nvidiaSmiExecutable,
    arguments: [],
    shell: false,
  };
}

function parseDeviceQuery(stdout: string): {
  readonly driverVersion: string;
  readonly devices: readonly NvidiaDeviceInfo[];
} {
  const rows = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (rows.length === 0) {
    throw gpuEnvironmentError("nvidia-smi reported no NVIDIA GPUs.");
  }

  let driverVersion: string | undefined;
  const devices = rows.map((row) => {
    const fields = row.split(",").map((field) => field.trim());
    const name = fields[0];
    const rowDriverVersion = fields[1];
    const computeCapability = fields[2];
    if (
      name === undefined ||
      name.length === 0 ||
      rowDriverVersion === undefined ||
      !/^\d+(?:\.\d+)+$/u.test(rowDriverVersion) ||
      computeCapability === undefined ||
      !/^\d+\.\d+$/u.test(computeCapability)
    ) {
      throw gpuEnvironmentError(
        "nvidia-smi returned GPU data in an unsupported format.",
      );
    }

    if (driverVersion !== undefined && driverVersion !== rowDriverVersion) {
      throw gpuEnvironmentError(
        "nvidia-smi reported inconsistent NVIDIA driver versions.",
      );
    }
    driverVersion = rowDriverVersion;
    return { name, computeCapability };
  });

  if (driverVersion === undefined) {
    throw gpuEnvironmentError("nvidia-smi did not report a driver version.");
  }

  return { driverVersion, devices };
}

function parseDriverSupportedCudaVersion(stdout: string): string {
  const match = /CUDA Version:\s*(\d+(?:\.\d+)+)/u.exec(stdout);
  const version = match?.[1];
  if (version === undefined) {
    throw gpuEnvironmentError(
      "The NVIDIA driver did not report a supported CUDA version.",
    );
  }
  return version;
}

function gpuEnvironmentError(message: string, cause?: unknown): AlriError {
  return new AlriError(message, {
    code: "runtimeInstallFailed",
    ...(cause === undefined ? {} : { cause }),
    hint:
      "Install or repair the NVIDIA driver and required CUDA support outside ALRI, then retry. ALRI never installs GPU drivers or CUDA.",
  });
}

function formatDiagnostic(stderr: string): string {
  const diagnostic = stderr.trim().replace(/\s+/gu, " ").slice(0, 300);
  return diagnostic.length === 0 ? "" : `: ${diagnostic}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
