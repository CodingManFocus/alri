import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { AlriError } from "./errors.js";

export type ModelSourceKind = "local" | "http" | "huggingFace";

export type ModelReference =
  | {
      readonly kind: "local";
      readonly path: string;
      readonly original: string;
    }
  | {
      readonly kind: "http";
      readonly url: string;
      readonly original: string;
    }
  | {
      readonly kind: "huggingFace";
      readonly repository: string;
      readonly filePath: string;
      readonly revision: string;
      readonly original: string;
    }
  | {
      readonly kind: "huggingFace";
      readonly repository: string;
      readonly selector: string;
      readonly revision: string;
      readonly original: string;
    }
  | {
      readonly kind: "registered";
      readonly name: string;
      readonly original: string;
    };

export interface ModelRecord {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly sourceKind: ModelSourceKind;
  readonly source: string;
  readonly localPath: string;
  readonly managed: boolean;
  readonly sha256: string;
  readonly byteLength: number;
  readonly ggufVersion: number;
  readonly registeredAt: string;
}

export interface ModelRegistryDocument {
  readonly schemaVersion: 1;
  readonly models: Readonly<Record<string, ModelRecord>>;
}

export interface ResolvedModel {
  readonly schemaVersion: 1;
  readonly reference: string;
  readonly sourceKind: ModelSourceKind;
  readonly source: string;
  readonly localPath: string;
  readonly managed: boolean;
  readonly sha256: string;
  readonly byteLength: number;
  readonly ggufVersion: number;
  readonly name?: string;
}

const modelNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const forbiddenModelNames = new Set([".", "..", "prototype"]);

export function parseModelReference(
  value: string,
  workingDirectory = process.cwd(),
  homeDirectory = homedir(),
): ModelReference {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw invalidModelReference("Model reference cannot be empty.");
  }

  if (normalized.startsWith("hf://")) {
    return parseHuggingFaceReference(normalized);
  }

  const compactHuggingFaceReference =
    parseCompactHuggingFaceReference(normalized);
  if (compactHuggingFaceReference !== undefined) {
    return compactHuggingFaceReference;
  }

  if (/^https?:\/\//iu.test(normalized)) {
    let url: URL;
    try {
      url = new URL(normalized);
    } catch (error) {
      throw invalidModelReference("Invalid model URL.", error);
    }

    if (url.username || url.password) {
      throw invalidModelReference(
        "Credentials are not allowed in a model URL. Use an environment token.",
      );
    }
    if (url.hash.length > 0) {
      throw invalidModelReference("Fragments are not allowed in a model URL.");
    }

    return { kind: "http", url: url.toString(), original: normalized };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(normalized)) {
    throw invalidModelReference("Only HTTP(S) and hf:// model URLs are supported.");
  }

  if (looksLikePath(normalized)) {
    const expanded =
      normalized === "~"
        ? homeDirectory
        : normalized.startsWith("~/") || normalized.startsWith("~\\")
          ? resolve(homeDirectory, normalized.slice(2))
          : normalized;
    return {
      kind: "local",
      path: resolve(workingDirectory, expanded),
      original: normalized,
    };
  }

  assertModelName(normalized);
  return { kind: "registered", name: normalized, original: normalized };
}

export function formatHuggingFaceReference(
  reference: Extract<ModelReference, { readonly kind: "huggingFace" }>,
): string {
  const repository = reference.repository
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  if ("selector" in reference) {
    return `${repository}@${reference.selector}`;
  }
  const filePath = reference.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `hf://${repository}/${filePath}?revision=${encodeURIComponent(reference.revision)}`;
}

function parseCompactHuggingFaceReference(
  value: string,
): Extract<ModelReference, { readonly kind: "huggingFace" }> | undefined {
  const match = /^([^/@]+)\/([^/@]+)@([^/@]+)$/u.exec(value);
  if (match === null) {
    return undefined;
  }

  const [, owner, repositoryName, selector] = match;
  if (
    owner === undefined ||
    repositoryName === undefined ||
    selector === undefined ||
    !isRepositorySegment(owner) ||
    !isRepositorySegment(repositoryName) ||
    !isHuggingFaceSelector(selector)
  ) {
    throw invalidModelReference(
      "Invalid compact Hugging Face reference. Use owner/repository@quantization, for example owner/model-GGUF@Q4_K_M.",
    );
  }

  return {
    kind: "huggingFace",
    repository: `${owner}/${repositoryName}`,
    selector,
    revision: "main",
    original: value,
  };
}

export function assertModelName(value: string): void {
  if (
    !modelNamePattern.test(value) ||
    forbiddenModelNames.has(value) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, value) ||
    value.toLowerCase().endsWith(".gguf")
  ) {
    throw invalidModelReference(
      "Model names must start with a letter or number, use at most 128 letters, numbers, dots, underscores, or hyphens, and must not be reserved.",
    );
  }
}

export function normalizeSha256(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/^sha256:/u, "");
  if (!sha256Pattern.test(normalized)) {
    throw new AlriError(
      "SHA-256 must be a 64-character hexadecimal digest.",
      { code: "invalidArguments", exitCode: 2 },
    );
  }

  return normalized;
}

export function parseModelRegistryDocument(
  value: unknown,
  source = "model registry",
): ModelRegistryDocument {
  const document = requireObject(value, source);
  requireExactKeys(document, ["schemaVersion", "models"], source);
  if (document.schemaVersion !== 1) {
    throw invalidState(`${source} has an unsupported schemaVersion.`);
  }

  const rawModels = requireObject(document.models, `${source}.models`);
  const models: Record<string, ModelRecord> = {};
  for (const [name, rawRecord] of Object.entries(rawModels)) {
    try {
      assertModelName(name);
    } catch (error) {
      throw invalidState(`${source}.models contains an invalid model name.`, error);
    }

    const record = parseModelRecord(rawRecord, `${source}.models.${name}`);
    if (record.name !== name) {
      throw invalidState(
        `${source}.models.${name}.name must match its registry key.`,
      );
    }
    models[name] = record;
  }

  return { schemaVersion: 1, models };
}

export function parseModelRecord(value: unknown, source: string): ModelRecord {
  const record = requireObject(value, source);
  const requiredKeys = [
    "schemaVersion",
    "name",
    "sourceKind",
    "source",
    "localPath",
    "managed",
    "sha256",
    "byteLength",
    "ggufVersion",
    "registeredAt",
  ];
  requireExactKeys(record, requiredKeys, source);

  if (record.schemaVersion !== 1) {
    throw invalidState(`${source}.schemaVersion must be 1.`);
  }
  if (typeof record.name !== "string") {
    throw invalidState(`${source}.name must be a string.`);
  }
  try {
    assertModelName(record.name);
  } catch (error) {
    throw invalidState(`${source}.name is invalid.`, error);
  }
  if (!isModelSourceKind(record.sourceKind)) {
    throw invalidState(`${source}.sourceKind is invalid.`);
  }
  if (typeof record.source !== "string" || record.source.length === 0) {
    throw invalidState(`${source}.source must be a non-empty string.`);
  }
  validateStoredSource(record.sourceKind, record.source, source);
  if (
    typeof record.localPath !== "string" ||
    !isAbsolute(record.localPath)
  ) {
    throw invalidState(`${source}.localPath must be an absolute path.`);
  }
  if (typeof record.managed !== "boolean") {
    throw invalidState(`${source}.managed must be a boolean.`);
  }
  if (record.sourceKind !== "local" && !record.managed) {
    throw invalidState(`${source} remote models must be managed.`);
  }

  if (typeof record.sha256 !== "string" || !sha256Pattern.test(record.sha256)) {
    throw invalidState(`${source}.sha256 must be a lowercase SHA-256 digest.`);
  }
  if (
    !Number.isSafeInteger(record.byteLength) ||
    typeof record.byteLength !== "number" ||
    record.byteLength < 8
  ) {
    throw invalidState(`${source}.byteLength must be an integer of at least 8.`);
  }
  if (
    typeof record.ggufVersion !== "number" ||
    !Number.isInteger(record.ggufVersion) ||
    record.ggufVersion < 1 ||
    record.ggufVersion > 3
  ) {
    throw invalidState(`${source}.ggufVersion must be 1, 2, or 3.`);
  }
  if (
    typeof record.registeredAt !== "string" ||
    !isCanonicalIsoDate(record.registeredAt)
  ) {
    throw invalidState(`${source}.registeredAt must be an ISO 8601 timestamp.`);
  }

  return {
    schemaVersion: 1,
    name: record.name,
    sourceKind: record.sourceKind,
    source: record.source,
    localPath: record.localPath,
    managed: record.managed,
    sha256: record.sha256,
    byteLength: record.byteLength,
    ggufVersion: record.ggufVersion,
    registeredAt: record.registeredAt,
  };
}

function parseHuggingFaceReference(value: string): ModelReference {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw invalidModelReference("Invalid Hugging Face model reference.", error);
  }

  if (url.username || url.password || url.hash.length > 0) {
    throw invalidModelReference(
      "Hugging Face references cannot contain credentials or fragments.",
    );
  }
  const owner = decodeUrlComponent(url.hostname, "owner");
  const rawSegments = url.pathname.split("/").filter(Boolean);
  const segments = rawSegments.map((segment) =>
    decodeUrlComponent(segment, "path segment"),
  );
  if (segments.length < 2) {
    throw invalidModelReference(
      "Hugging Face references require an explicit file: hf://owner/repository/model.gguf",
    );
  }

  const repositoryName = segments[0];
  const fileSegments = segments.slice(1);
  if (
    owner.length === 0 ||
    repositoryName === undefined ||
    !isRepositorySegment(owner) ||
    !isRepositorySegment(repositoryName) ||
    fileSegments.length === 0 ||
    fileSegments.some((segment) => !isSafeFileSegment(segment))
  ) {
    throw invalidModelReference("Invalid Hugging Face model reference.");
  }

  const filePath = fileSegments.join("/");
  if (!filePath.toLowerCase().endsWith(".gguf")) {
    throw invalidModelReference("The Hugging Face file must be a GGUF file.");
  }

  const revisions = url.searchParams.getAll("revision");
  if (
    url.searchParams.size !== revisions.length ||
    revisions.length > 1
  ) {
    throw invalidModelReference(
      "Only one revision query parameter is supported for Hugging Face references.",
    );
  }
  const revision = revisions[0] ?? "main";
  if (
    revision.length === 0 ||
    revision.trim() !== revision ||
    /\s|[\0\r\n]/u.test(revision)
  ) {
    throw invalidModelReference("The Hugging Face revision is invalid.");
  }

  return {
    kind: "huggingFace",
    repository: `${owner}/${repositoryName}`,
    filePath,
    revision,
    original: value,
  };
}

function validateStoredSource(
  sourceKind: ModelSourceKind,
  source: string,
  label: string,
): void {
  if (sourceKind === "local") {
    if (!isAbsolute(source)) {
      throw invalidState(`${label}.source must be an absolute local path.`);
    }
    return;
  }

  try {
    const parsed = parseModelReference(source);
    if (parsed.kind !== sourceKind) {
      throw invalidState(`${label}.source does not match sourceKind.`);
    }
  } catch (error) {
    if (error instanceof AlriError && error.code === "stateInvalid") {
      throw error;
    }
    throw invalidState(`${label}.source is invalid.`, error);
  }
}

function looksLikePath(value: string): boolean {
  return (
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.startsWith("~") ||
    value.includes("/") ||
    value.includes("\\") ||
    /^[a-zA-Z]:/u.test(value) ||
    value.toLowerCase().endsWith(".gguf")
  );
}

function isRepositorySegment(value: string): boolean {
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

function isHuggingFaceSelector(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(value);
}

function isSafeFileSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !/[\0\r\n]/u.test(value)
  );
}

function decodeUrlComponent(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    throw invalidModelReference(`Invalid Hugging Face ${label}.`, error);
  }
}

function isModelSourceKind(value: unknown): value is ModelSourceKind {
  return value === "local" || value === "http" || value === "huggingFace";
}

function requireObject(
  value: unknown,
  source: string,
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw invalidState(`${source} must be a JSON object.`);
  }

  return value as Record<string, unknown>;
}

function requireExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[],
  source: string,
): void {
  const actualKeys = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  if (
    actualKeys.length !== expected.length ||
    actualKeys.some((key, index) => key !== expected[index])
  ) {
    throw invalidState(
      `${source} must contain exactly: ${expectedKeys.join(", ")}.`,
    );
  }
}

function isCanonicalIsoDate(value: string): boolean {
  const milliseconds = Date.parse(value);
  return (
    !Number.isNaN(milliseconds) && new Date(milliseconds).toISOString() === value
  );
}

function invalidModelReference(message: string, cause?: unknown): AlriError {
  return new AlriError(message, {
    code: "invalidArguments",
    exitCode: 2,
    ...(cause === undefined ? {} : { cause }),
  });
}

function invalidState(message: string, cause?: unknown): AlriError {
  return new AlriError(message, {
    code: "stateInvalid",
    hint: "Inspect the model registry and move it aside if it is corrupted.",
    ...(cause === undefined ? {} : { cause }),
  });
}
