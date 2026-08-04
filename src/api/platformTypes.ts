// These opaque event slots deliberately use `any` so the structural contract
// remains assignable to native AbortSignal without importing the DOM library.
export type AlriEventListener =
  | ((...arguments_: any[]) => unknown)
  | { handleEvent(...arguments_: any[]): unknown }
  | null;

export interface AlriEventListenerOptions {
  readonly capture?: boolean;
  readonly once?: boolean;
  readonly passive?: boolean;
}

export interface AlriAbortSignal {
  readonly aborted: boolean;
  readonly onabort: ((...arguments_: any[]) => unknown) | null;
  readonly reason: unknown;
  addEventListener(
    type: string,
    listener: AlriEventListener,
    options?: boolean | AlriEventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: AlriEventListener,
    options?: boolean | Pick<AlriEventListenerOptions, "capture">,
  ): void;
  dispatchEvent(event: any): boolean;
  throwIfAborted(): void;
}

export interface AlriUrlLike {
  readonly href: string;
}

export interface OpenAiCompatibleFetchInit {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: "manual";
  readonly credentials: "omit";
  readonly signal: AlriAbortSignal;
  readonly body?: string;
}

export type OpenAiCompatibleFetch = (
  input: string,
  init: OpenAiCompatibleFetchInit,
) => Promise<unknown>;
