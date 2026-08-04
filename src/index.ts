export type * from "./api/alri.js";
export {
  createOpenAiCompatibleClient,
} from "./api/openAiCompatibleClient.js";
export type * from "./api/openAiCompatibleClient.js";
export type * from "./api/platformTypes.js";
export { createAlri } from "./bootstrap/createAlri.js";
export {
  AlriError,
  toAlriError,
  type AlriErrorCode,
  type AlriErrorOptions,
} from "./domain/errors.js";
export type { ModelRecord, ResolvedModel } from "./domain/model.js";
export { packageVersion } from "./version.js";
