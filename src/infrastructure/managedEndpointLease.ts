import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";

import { AlriError } from "../domain/errors.js";
import { FileLock, type FileLockOptions } from "./fileLock.js";

export interface ManagedEndpointLease {
  release(): Promise<void>;
}

export interface ManagedEndpointLeaseProvider {
  acquire(host: string, port: number): Promise<ManagedEndpointLease>;
}

export type EndpointFileLockAcquirer = (
  lockPath: string,
  options?: FileLockOptions,
) => Promise<ManagedEndpointLease>;

export interface ManagedEndpointLeaseManagerDependencies {
  readonly acquireFileLock?: EndpointFileLockAcquirer;
  readonly createDirectory?: (directoryPath: string) => Promise<void>;
}

export class ManagedEndpointLeaseManager
  implements ManagedEndpointLeaseProvider
{
  private readonly acquireFileLock: EndpointFileLockAcquirer;
  private readonly createDirectory: (directoryPath: string) => Promise<void>;

  public constructor(
    private readonly stateDirectory: string,
    dependencies: ManagedEndpointLeaseManagerDependencies = {},
  ) {
    this.acquireFileLock = dependencies.acquireFileLock ?? FileLock.acquire;
    this.createDirectory = dependencies.createDirectory ?? createLeaseDirectory;
  }

  public async acquire(
    host: string,
    port: number,
  ): Promise<ManagedEndpointLease> {
    const endpoint = normalizeManagedEndpoint(host, port);
    const leaseDirectory = join(this.stateDirectory, "endpoint-leases");
    await this.createDirectory(leaseDirectory);
    const lockPath = join(
      leaseDirectory,
      `${createEndpointKey(endpoint)}.lock`,
    );

    try {
      return await this.acquireFileLock(lockPath);
    } catch (error) {
      if (
        error instanceof AlriError &&
        error.code === "runtimeInstallFailed" &&
        error.message.startsWith("Another ALRI operation holds ")
      ) {
        throw new AlriError(
          `Another ALRI server launch owns ${endpoint.host}:${endpoint.port}.`,
          {
            code: "serverStartFailed",
            cause: error,
            hint: "Wait for that managed server to exit or choose another host or port.",
          },
        );
      }
      throw error;
    }
  }
}

export interface NormalizedManagedEndpoint {
  readonly host: string;
  readonly port: number;
}

export function normalizeManagedEndpoint(
  host: string,
  port: number,
): NormalizedManagedEndpoint {
  const normalizedHost = normalizeHost(host);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new AlriError("Managed endpoint ports must be integers from 1 through 65535.", {
      code: "invalidArguments",
      exitCode: 2,
    });
  }
  return { host: normalizedHost, port };
}

async function createLeaseDirectory(directoryPath: string): Promise<void> {
  await mkdir(directoryPath, { mode: 0o700, recursive: true });
}

function createEndpointKey(endpoint: NormalizedManagedEndpoint): string {
  return createHash("sha256")
    .update(`${endpoint.host}\n${endpoint.port}`, "utf8")
    .digest("hex");
}

function normalizeHost(host: string): string {
  const trimmedHost = host.trim();
  const unbracketedHost =
    trimmedHost.startsWith("[") && trimmedHost.endsWith("]")
      ? trimmedHost.slice(1, -1)
      : trimmedHost;
  if (
    unbracketedHost.length === 0 ||
    /[\s/?#]/u.test(unbracketedHost) ||
    unbracketedHost.includes("://")
  ) {
    throw invalidHost(host);
  }

  const addressKind = isIP(unbracketedHost);
  if (unbracketedHost.includes(":") && addressKind !== 6) {
    throw invalidHost(host);
  }
  if (addressKind === 6) {
    const normalized = new URL(`http://[${unbracketedHost}]/`).hostname;
    return normalized.slice(1, -1);
  }

  const lowerCaseHost = unbracketedHost.toLowerCase();
  const normalizedHost = lowerCaseHost.endsWith(".")
    ? lowerCaseHost.slice(0, -1)
    : lowerCaseHost;
  if (normalizedHost.length === 0) {
    throw invalidHost(host);
  }
  return normalizedHost;
}

function invalidHost(host: string): AlriError {
  return new AlriError(`Invalid managed endpoint host: ${host}`, {
    code: "invalidArguments",
    exitCode: 2,
  });
}
