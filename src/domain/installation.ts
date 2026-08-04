import { AlriError } from "./errors.js";
import {
  isRuntimeName,
  type RuntimeBackend,
  type RuntimeName,
} from "./runtime.js";

export type IntegrityTrust = "upstreamVerified" | "userVerified" | "recordedOnly";

export interface InstalledAsset {
  readonly name: string;
  readonly sourceUrl: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly integrityTrust: IntegrityTrust;
}

export interface RuntimeInstallManifest {
  readonly schemaVersion: 1;
  readonly installId: string;
  readonly runtime: RuntimeName;
  readonly version: string;
  readonly backend: Exclude<RuntimeBackend, "auto">;
  readonly variant?: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly executables: Readonly<Record<string, string>>;
  readonly capabilities: readonly string[];
  readonly assets: readonly InstalledAsset[];
  readonly installedAt: string;
  readonly alriVersion: string;
}

export interface RuntimeInstallTarget {
  readonly runtime: RuntimeName;
  readonly version: string;
  readonly backend: Exclude<RuntimeBackend, "auto">;
  readonly variant?: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
}

export function parseRuntimeInstallManifest(
  value: unknown,
  sourceDescription = "runtime install manifest",
): RuntimeInstallManifest {
  if (!isObject(value)) {
    throw invalidManifest(sourceDescription, "expected an object");
  }

  if (value.schemaVersion !== 1) {
    throw invalidManifest(sourceDescription, "unsupported schemaVersion");
  }

  if (typeof value.runtime !== "string" || !isRuntimeName(value.runtime)) {
    throw invalidManifest(sourceDescription, "invalid runtime");
  }

  if (!isNonEmptyString(value.installId) || !isNonEmptyString(value.version)) {
    throw invalidManifest(sourceDescription, "installId and version are required");
  }

  if (!isRuntimeBackend(value.backend) || value.backend === "auto") {
    throw invalidManifest(sourceDescription, "invalid resolved backend");
  }

  if (value.variant !== undefined && !isSafeVariant(value.variant)) {
    throw invalidManifest(sourceDescription, "invalid backend variant");
  }

  if (!isPlatform(value.platform) || !isArchitecture(value.architecture)) {
    throw invalidManifest(sourceDescription, "invalid target platform");
  }

  if (!isStringRecord(value.executables)) {
    throw invalidManifest(sourceDescription, "invalid executables map");
  }

  if (!isStringArray(value.capabilities)) {
    throw invalidManifest(sourceDescription, "invalid capabilities");
  }

  if (!Array.isArray(value.assets) || !value.assets.every(isInstalledAsset)) {
    throw invalidManifest(sourceDescription, "invalid assets");
  }

  if (!isIsoDate(value.installedAt) || !isNonEmptyString(value.alriVersion)) {
    throw invalidManifest(sourceDescription, "invalid installation metadata");
  }

  return {
    schemaVersion: 1,
    installId: value.installId,
    runtime: value.runtime,
    version: value.version,
    backend: value.backend,
    ...(value.variant === undefined ? {} : { variant: value.variant }),
    platform: value.platform,
    architecture: value.architecture,
    executables: { ...value.executables },
    capabilities: [...value.capabilities],
    assets: value.assets.map((asset) => ({ ...asset })),
    installedAt: value.installedAt,
    alriVersion: value.alriVersion,
  };
}

export function createTargetKey(target: RuntimeInstallTarget): string {
  const variant = target.variant === undefined ? "" : `-${target.variant}`;
  return `${target.platform}-${target.architecture}-${target.backend}${variant}`;
}

function isInstalledAsset(value: unknown): value is InstalledAsset {
  return (
    isObject(value) &&
    isNonEmptyString(value.name) &&
    isHttpUrl(value.sourceUrl) &&
    typeof value.byteLength === "number" &&
    Number.isSafeInteger(value.byteLength) &&
    value.byteLength >= 0 &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/u.test(value.sha256) &&
    (value.integrityTrust === "upstreamVerified" ||
      value.integrityTrust === "userVerified" ||
      value.integrityTrust === "recordedOnly")
  );
}

function isRuntimeBackend(value: unknown): value is RuntimeBackend {
  return (
    value === "auto" ||
    value === "cpu" ||
    value === "metal" ||
    value === "cuda" ||
    value === "vulkan" ||
    value === "rocm" ||
    value === "openvino" ||
    value === "sycl" ||
    value === "hip" ||
    value === "opencl"
  );
}

function isPlatform(value: unknown): value is NodeJS.Platform {
  return (
    typeof value === "string" &&
    [
      "aix",
      "android",
      "darwin",
      "freebsd",
      "haiku",
      "linux",
      "openbsd",
      "sunos",
      "win32",
      "cygwin",
      "netbsd",
    ].includes(value)
  );
}

function isArchitecture(value: unknown): value is NodeJS.Architecture {
  return (
    typeof value === "string" &&
    ["arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64", "s390", "s390x", "x64"].includes(value)
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isObject(value) &&
    Object.entries(value).every(
      ([key, item]) => isNonEmptyString(key) && isSafeRelativePath(item),
    )
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isSafeRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    !/^[a-zA-Z]:/u.test(value) &&
    !value.split(/[\\/]/u).includes("..")
  );
}

function isSafeVariant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidManifest(sourceDescription: string, reason: string): AlriError {
  return new AlriError(`Invalid ${sourceDescription}: ${reason}.`, {
    code: "stateInvalid",
    hint: "Remove or repair the invalid installation before trying again.",
  });
}
