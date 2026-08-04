import type {
  ModelManager,
  RegisterModelRequest,
  ResolveModelOptions,
} from "../application/modelManager.js";
import type { ModelRecord, ResolvedModel } from "../domain/model.js";
import type {
  AlriModelRegisterRequest,
  AlriModelResolveOptions,
  AlriModelService,
} from "./alri.js";
import {
  assertPublicKeys,
  requirePublicRecord,
  requirePublicText,
  validateOptionalPublicBoolean,
  validateOptionalPublicFunction,
  validateOptionalPublicSignal,
} from "./publicInputValidation.js";
import { toNativeAbortSignal } from "./nativeAbortSignal.js";

type ManagedModels = Pick<ModelManager, "list" | "register" | "resolve">;
const registerKeys = new Set([
  "name",
  "reference",
  "copy",
  "force",
  "expectedSha256",
  "signal",
  "onProgress",
]);
const resolveOptionKeys = new Set([
  "expectedSha256",
  "signal",
  "onProgress",
]);

export class ModelService implements AlriModelService {
  public constructor(private readonly modelManager: ManagedModels) {}

  public async register(
    request: AlriModelRegisterRequest,
  ): Promise<ModelRecord> {
    const record = requirePublicRecord(request, "model register request");
    assertPublicKeys(record, registerKeys, "model register request");
    requirePublicText(record.name, "name");
    requirePublicText(record.reference, "reference");
    validateOptionalPublicBoolean(record.copy, "copy");
    validateOptionalPublicBoolean(record.force, "force");
    validateModelResolveOptions(record);
    return await this.modelManager.register(toRegisterRequest(request));
  }

  public async resolve(
    reference: string,
    options: AlriModelResolveOptions = {},
  ): Promise<ResolvedModel> {
    requirePublicText(reference, "reference");
    const record = requirePublicRecord(options, "model resolve options");
    assertPublicKeys(record, resolveOptionKeys, "model resolve options");
    validateModelResolveOptions(record);
    return await this.modelManager.resolve(reference, toResolveOptions(options));
  }

  public async list(): Promise<readonly ModelRecord[]> {
    return await this.modelManager.list();
  }
}

function validateModelResolveOptions(
  record: Readonly<Record<string, unknown>>,
): void {
  if (record.expectedSha256 !== undefined) {
    requirePublicText(record.expectedSha256, "expectedSha256");
  }
  validateOptionalPublicSignal(record.signal);
  validateOptionalPublicFunction(record.onProgress, "onProgress");
}

function toRegisterRequest(
  request: AlriModelRegisterRequest,
): RegisterModelRequest {
  return {
    name: request.name,
    reference: request.reference,
    ...(request.copy === undefined ? {} : { copy: request.copy }),
    ...(request.force === undefined ? {} : { force: request.force }),
    ...(request.expectedSha256 === undefined
      ? {}
      : { expectedSha256: request.expectedSha256 }),
    ...(request.signal === undefined
      ? {}
      : { signal: toNativeAbortSignal(request.signal) }),
    ...(request.onProgress === undefined
      ? {}
      : { onProgress: request.onProgress }),
  };
}

function toResolveOptions(
  options: AlriModelResolveOptions,
): ResolveModelOptions {
  return {
    ...(options.expectedSha256 === undefined
      ? {}
      : { expectedSha256: options.expectedSha256 }),
    ...(options.signal === undefined
      ? {}
      : { signal: toNativeAbortSignal(options.signal) }),
    ...(options.onProgress === undefined
      ? {}
      : { onProgress: options.onProgress }),
  };
}
