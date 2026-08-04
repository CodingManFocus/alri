import { AlriError } from "../domain/errors.js";
import { createOpenAiCompatibleJsonTransport } from "./openAiCompatibleHttp.js";
import type {
  AlriAbortSignal,
  AlriUrlLike,
  OpenAiCompatibleFetch,
} from "./platformTypes.js";

export type {
  AlriAbortSignal,
  AlriUrlLike,
  OpenAiCompatibleFetch,
  OpenAiCompatibleFetchInit,
} from "./platformTypes.js";

export interface OpenAiCompatibleClientOptions {
  readonly baseUrl: string | AlriUrlLike;
  readonly apiKey?: string;
  readonly defaultTimeoutMilliseconds?: number;
  readonly fetch?: OpenAiCompatibleFetch;
}

export interface OpenAiCompatibleRequestOptions {
  readonly signal?: AlriAbortSignal;
  readonly timeoutMilliseconds?: number;
}

export type OpenAiCompatibleChatRole =
  | "system"
  | "developer"
  | "user"
  | "assistant";

export interface OpenAiCompatibleChatMessage {
  readonly role: OpenAiCompatibleChatRole;
  readonly content: string;
  readonly name?: string;
}

export interface OpenAiCompatibleResponseFormat {
  readonly type: "text" | "jsonObject";
}

export interface OpenAiCompatibleChatRequest {
  readonly model: string;
  readonly messages: readonly OpenAiCompatibleChatMessage[];
  readonly maxTokens?: number;
  readonly maxCompletionTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly n?: number;
  readonly stop?: string | readonly string[];
  readonly presencePenalty?: number;
  readonly frequencyPenalty?: number;
  readonly seed?: number;
  readonly logprobs?: boolean;
  readonly topLogprobs?: number;
  readonly user?: string;
  readonly responseFormat?: OpenAiCompatibleResponseFormat;
  readonly stream?: boolean;
}

export type OpenAiCompatibleRawObject = Readonly<Record<string, unknown>>;

export interface OpenAiCompatibleModel {
  readonly id: string;
  readonly object: "model";
  readonly created?: number;
  readonly ownedBy: string;
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleModelListResponse {
  readonly object: "list";
  readonly data: readonly OpenAiCompatibleModel[];
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleAssistantMessage {
  readonly role: "assistant";
  readonly content: string | null;
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleChatChoice {
  readonly index: number;
  readonly message: OpenAiCompatibleAssistantMessage;
  readonly finishReason: string | null;
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleTokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleChatResponse {
  readonly id?: string;
  readonly object: "chat.completion";
  readonly created?: number;
  readonly model: string;
  readonly choices: readonly OpenAiCompatibleChatChoice[];
  readonly usage?: OpenAiCompatibleTokenUsage;
  readonly raw: OpenAiCompatibleRawObject;
}

export interface OpenAiCompatibleClient {
  listModels(
    options?: OpenAiCompatibleRequestOptions,
  ): Promise<OpenAiCompatibleModelListResponse>;
  chat(
    request: OpenAiCompatibleChatRequest,
    options?: OpenAiCompatibleRequestOptions,
  ): Promise<OpenAiCompatibleChatResponse>;
}

const clientOptionKeys = new Set([
  "baseUrl",
  "apiKey",
  "defaultTimeoutMilliseconds",
  "fetch",
]);
const requestOptionKeys = new Set(["signal", "timeoutMilliseconds"]);
const chatRequestKeys = new Set([
  "model",
  "messages",
  "maxTokens",
  "maxCompletionTokens",
  "temperature",
  "topP",
  "n",
  "stop",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "logprobs",
  "topLogprobs",
  "user",
  "responseFormat",
  "stream",
]);
const messageKeys = new Set(["role", "content", "name"]);
const responseFormatKeys = new Set(["type"]);
const chatRoles = new Set<OpenAiCompatibleChatRole>([
  "system",
  "developer",
  "user",
  "assistant",
]);
const maximumModelLength = 2_048;
const maximumMessageCount = 4_096;
const maximumMessageLength = 4 * 1024 * 1024;
const maximumNameLength = 256;
const maximumStopCount = 4;
const maximumStopLength = 2_048;
const maximumUserLength = 1_024;
const maximumChoiceCount = 1_024;
const maximumModelCount = 10_000;

export function createOpenAiCompatibleClient(
  options: OpenAiCompatibleClientOptions,
): OpenAiCompatibleClient {
  const optionsRecord = requireRecord(options, "client options");
  assertOnlyKeys(optionsRecord, clientOptionKeys, "client options");
  if (!("baseUrl" in optionsRecord)) {
    throw invalidArgument("baseUrl is required.");
  }
  const transport = createOpenAiCompatibleJsonTransport(options);

  return {
    listModels: async (requestOptions = {}) => {
      validateRequestOptions(requestOptions);
      const raw = await transport.getJson("/v1/models", requestOptions);
      return normalizeModelListResponse(raw);
    },
    chat: async (request, requestOptions = {}) => {
      validateRequestOptions(requestOptions);
      const body = createChatRequestBody(request);
      const raw = await transport.postJson(
        "/v1/chat/completions",
        body,
        requestOptions,
      );
      return normalizeChatResponse(raw);
    },
  };
}

function validateRequestOptions(
  options: OpenAiCompatibleRequestOptions,
): void {
  const record = requireRecord(options, "request options");
  assertOnlyKeys(record, requestOptionKeys, "request options");
}

function createChatRequestBody(
  request: OpenAiCompatibleChatRequest,
): Record<string, unknown> {
  const record = requireRecord(request, "chat request");
  assertOnlyKeys(record, chatRequestKeys, "chat request");
  const model = requireIdentifier(
    record.model,
    "chat request model",
    maximumModelLength,
  );
  const messages = createWireMessages(record.messages);
  if (record.stream !== undefined && typeof record.stream !== "boolean") {
    throw invalidArgument("chat request stream must be a boolean.");
  }
  if (record.stream === true) {
    throw invalidArgument(
      "Streaming chat is not supported; stream must be false or omitted.",
    );
  }

  const maxTokens = readOptionalPositiveInteger(record.maxTokens, "maxTokens");
  const maxCompletionTokens = readOptionalPositiveInteger(
    record.maxCompletionTokens,
    "maxCompletionTokens",
  );
  if (maxTokens !== undefined && maxCompletionTokens !== undefined) {
    throw invalidArgument(
      "maxTokens and maxCompletionTokens cannot be used together.",
    );
  }
  const temperature = readOptionalNumber(
    record.temperature,
    "temperature",
    0,
    2,
  );
  const topP = readOptionalNumber(record.topP, "topP", 0, 1);
  const n = readOptionalInteger(record.n, "n", 1, 128);
  const stop = normalizeStop(record.stop);
  const presencePenalty = readOptionalNumber(
    record.presencePenalty,
    "presencePenalty",
    -2,
    2,
  );
  const frequencyPenalty = readOptionalNumber(
    record.frequencyPenalty,
    "frequencyPenalty",
    -2,
    2,
  );
  const seed = readOptionalSafeInteger(record.seed, "seed");
  const logprobs = readOptionalBoolean(record.logprobs, "logprobs");
  const topLogprobs = readOptionalInteger(
    record.topLogprobs,
    "topLogprobs",
    0,
    20,
  );
  if (topLogprobs !== undefined && logprobs !== true) {
    throw invalidArgument("topLogprobs requires logprobs to be true.");
  }
  const user =
    record.user === undefined
      ? undefined
      : requireIdentifier(record.user, "user", maximumUserLength);
  const responseFormat = normalizeResponseFormat(record.responseFormat);

  return {
    model,
    messages,
    stream: false,
    ...(maxTokens === undefined ? {} : { max_tokens: maxTokens }),
    ...(maxCompletionTokens === undefined
      ? {}
      : { max_completion_tokens: maxCompletionTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(topP === undefined ? {} : { top_p: topP }),
    ...(n === undefined ? {} : { n }),
    ...(stop === undefined ? {} : { stop }),
    ...(presencePenalty === undefined
      ? {}
      : { presence_penalty: presencePenalty }),
    ...(frequencyPenalty === undefined
      ? {}
      : { frequency_penalty: frequencyPenalty }),
    ...(seed === undefined ? {} : { seed }),
    ...(logprobs === undefined ? {} : { logprobs }),
    ...(topLogprobs === undefined ? {} : { top_logprobs: topLogprobs }),
    ...(user === undefined ? {} : { user }),
    ...(responseFormat === undefined
      ? {}
      : { response_format: responseFormat }),
  };
}

function createWireMessages(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidArgument("chat request messages must be a non-empty array.");
  }
  if (value.length > maximumMessageCount) {
    throw invalidArgument(
      `chat request messages cannot contain more than ${maximumMessageCount} items.`,
    );
  }
  return value.map((item, index) => {
    const record = requireRecord(item, `messages[${index}]`);
    assertOnlyKeys(record, messageKeys, `messages[${index}]`);
    const role = record.role;
    if (typeof role !== "string" || !chatRoles.has(role as OpenAiCompatibleChatRole)) {
      throw invalidArgument(`messages[${index}].role is not supported.`);
    }
    if (
      typeof record.content !== "string" ||
      record.content.length > maximumMessageLength
    ) {
      throw invalidArgument(
        `messages[${index}].content must be a string no longer than ${maximumMessageLength} characters.`,
      );
    }
    const name =
      record.name === undefined
        ? undefined
        : requireIdentifier(
            record.name,
            `messages[${index}].name`,
            maximumNameLength,
          );
    return {
      role,
      content: record.content,
      ...(name === undefined ? {} : { name }),
    };
  });
}

function normalizeStop(value: unknown): string | readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return requireStop(value, "stop");
  }
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > maximumStopCount
  ) {
    throw invalidArgument(
      `stop must be a string or an array of 1 to ${maximumStopCount} strings.`,
    );
  }
  return value.map((item, index) => requireStop(item, `stop[${index}]`));
}

function requireStop(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumStopLength
  ) {
    throw invalidArgument(
      `${name} must be a non-empty string no longer than ${maximumStopLength} characters.`,
    );
  }
  return value;
}

function normalizeResponseFormat(
  value: unknown,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = requireRecord(value, "responseFormat");
  assertOnlyKeys(record, responseFormatKeys, "responseFormat");
  if (record.type === "text") {
    return { type: "text" };
  }
  if (record.type === "jsonObject") {
    return { type: "json_object" };
  }
  throw invalidArgument("responseFormat.type must be text or jsonObject.");
}

function normalizeModelListResponse(
  value: unknown,
): OpenAiCompatibleModelListResponse {
  const raw = requireRecord(value, "models response", true);
  if (raw.object !== "list") {
    throw invalidResponse("models response object must be list");
  }
  if (!Array.isArray(raw.data)) {
    throw invalidResponse("models response data must be an array");
  }
  if (raw.data.length > maximumModelCount) {
    throw invalidResponse(
      `models response cannot contain more than ${maximumModelCount} items`,
    );
  }
  const data = raw.data.map((item, index) => normalizeModel(item, index));
  return { object: "list", data, raw };
}

function normalizeModel(value: unknown, index: number): OpenAiCompatibleModel {
  const raw = requireRecord(value, `models response data[${index}]`, true);
  const id = requireResponseText(raw.id, `data[${index}].id`);
  if (raw.object !== "model") {
    throw invalidResponse(`data[${index}].object must be model`);
  }
  const ownedBy = requireResponseText(
    raw.owned_by,
    `data[${index}].owned_by`,
  );
  const created = readOptionalResponseInteger(
    raw.created,
    `data[${index}].created`,
  );
  return {
    id,
    object: "model",
    ...(created === undefined ? {} : { created }),
    ownedBy,
    raw,
  };
}

function normalizeChatResponse(value: unknown): OpenAiCompatibleChatResponse {
  const raw = requireRecord(value, "chat response", true);
  if (raw.object !== "chat.completion") {
    throw invalidResponse("chat response object must be chat.completion");
  }
  const model = requireResponseText(raw.model, "chat response model");
  if (
    !Array.isArray(raw.choices) ||
    raw.choices.length === 0 ||
    raw.choices.length > maximumChoiceCount
  ) {
    throw invalidResponse(
      `chat response choices must contain 1 to ${maximumChoiceCount} items`,
    );
  }
  const choiceIndexes = new Set<number>();
  const choices = raw.choices.map((choice, index) => {
    const normalized = normalizeChatChoice(choice, index);
    if (choiceIndexes.has(normalized.index)) {
      throw invalidResponse("chat response choice indexes must be unique");
    }
    choiceIndexes.add(normalized.index);
    return normalized;
  });
  const id =
    raw.id === undefined
      ? undefined
      : requireResponseText(raw.id, "chat response id");
  const created = readOptionalResponseInteger(
    raw.created,
    "chat response created",
  );
  const usage =
    raw.usage === undefined ? undefined : normalizeTokenUsage(raw.usage);
  return {
    ...(id === undefined ? {} : { id }),
    object: "chat.completion",
    ...(created === undefined ? {} : { created }),
    model,
    choices,
    ...(usage === undefined ? {} : { usage }),
    raw,
  };
}

function normalizeChatChoice(
  value: unknown,
  position: number,
): OpenAiCompatibleChatChoice {
  const raw = requireRecord(value, `choices[${position}]`, true);
  const index = requireResponseInteger(raw.index, `choices[${position}].index`);
  const messageRaw = requireRecord(
    raw.message,
    `choices[${position}].message`,
    true,
  );
  if (messageRaw.role !== "assistant") {
    throw invalidResponse(`choices[${position}].message.role must be assistant`);
  }
  const content = messageRaw.content;
  if (content !== null && typeof content !== "string") {
    throw invalidResponse(
      `choices[${position}].message.content must be a string or null`,
    );
  }
  const finishReason = raw.finish_reason;
  if (
    finishReason !== null &&
    (typeof finishReason !== "string" || finishReason.length === 0)
  ) {
    throw invalidResponse(
      `choices[${position}].finish_reason must be a non-empty string or null`,
    );
  }
  return {
    index,
    message: { role: "assistant", content, raw: messageRaw },
    finishReason,
    raw,
  };
}

function normalizeTokenUsage(value: unknown): OpenAiCompatibleTokenUsage {
  const raw = requireRecord(value, "chat response usage", true);
  return {
    promptTokens: requireResponseInteger(
      raw.prompt_tokens,
      "usage.prompt_tokens",
    ),
    completionTokens: requireResponseInteger(
      raw.completion_tokens,
      "usage.completion_tokens",
    ),
    totalTokens: requireResponseInteger(raw.total_tokens, "usage.total_tokens"),
    raw,
  };
}

function requireRecord(
  value: unknown,
  name: string,
  response = false,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (response) {
      throw invalidResponse(`${name} must be an object`);
    }
    throw invalidArgument(`${name} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  name: string,
): void {
  for (const key in value) {
    if (!Object.hasOwn(value, key)) {
      throw invalidArgument(`${name} contains inherited property ${key}.`);
    }
  }
  for (const key of allowedKeys) {
    if (key in value && !Object.hasOwn(value, key)) {
      throw invalidArgument(`${name} contains inherited property ${key}.`);
    }
  }
  const unexpected = Object.keys(value).find((key) => !allowedKeys.has(key));
  if (unexpected !== undefined) {
    throw invalidArgument(`${name} contains unsupported property ${unexpected}.`);
  }
}

function requireIdentifier(
  value: unknown,
  name: string,
  maximumLength: number,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumLength ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw invalidArgument(
      `${name} must be a non-empty normalized string no longer than ${maximumLength} characters.`,
    );
  }
  return value;
}

function readOptionalPositiveInteger(
  value: unknown,
  name: string,
): number | undefined {
  return value === undefined
    ? undefined
    : requireInteger(value, name, 1, Number.MAX_SAFE_INTEGER);
}

function readOptionalInteger(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  return value === undefined
    ? undefined
    : requireInteger(value, name, minimum, maximum);
}

function readOptionalSafeInteger(
  value: unknown,
  name: string,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value)) {
    throw invalidArgument(`${name} must be a safe integer.`);
  }
  return value as number;
}

function requireInteger(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < minimum ||
    (value as number) > maximum
  ) {
    throw invalidArgument(
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return value as number;
}

function readOptionalNumber(
  value: unknown,
  name: string,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalidArgument(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function readOptionalBoolean(
  value: unknown,
  name: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalidArgument(`${name} must be a boolean.`);
  }
  return value;
}

function requireResponseText(value: unknown, name: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  ) {
    throw invalidResponse(`${name} must be a non-empty single-line string`);
  }
  return value;
}

function readOptionalResponseInteger(
  value: unknown,
  name: string,
): number | undefined {
  return value === undefined ? undefined : requireResponseInteger(value, name);
}

function requireResponseInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw invalidResponse(`${name} must be a non-negative safe integer`);
  }
  return value as number;
}

function invalidArgument(message: string): AlriError {
  return new AlriError(message, { code: "invalidArguments" });
}

function invalidResponse(detail: string): AlriError {
  return new AlriError(`Invalid OpenAI-compatible response: ${detail}.`, {
    code: "downloadFailed",
  });
}
