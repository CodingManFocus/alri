import { AlriError } from "../../domain/errors.js";

import type { FetchFunction } from "./types.js";

export interface RedirectedResponse {
  readonly finalUrl: URL;
  readonly response: Response;
}

export class RedirectingFetcher {
  public constructor(
    private readonly fetchFunction: FetchFunction,
    private readonly userAgent: string,
  ) {}

  public async get(
    input: string | URL,
    preparedHeaders: Headers,
    signal: AbortSignal,
    maxRedirects: number,
  ): Promise<RedirectedResponse> {
    const initialUrl = parseHttpUrl(input);
    let currentUrl = initialUrl;
    let headers = new Headers(preparedHeaders);
    headers.set("user-agent", this.userAgent);

    for (let redirectCount = 0; ; redirectCount += 1) {
      const response = await this.fetchFunction(currentUrl, {
        headers,
        method: "GET",
        redirect: "manual",
        signal,
      });

      if (!isRedirect(response.status)) {
        return { finalUrl: currentUrl, response };
      }

      if (redirectCount >= maxRedirects) {
        await cancelBody(response);
        throw new AlriError(
          `HTTP redirect limit of ${maxRedirects} exceeded: ${initialUrl.href}`,
          { code: "downloadFailed" },
        );
      }

      const location = response.headers.get("location");
      if (location === null) {
        await cancelBody(response);
        throw new AlriError(
          `HTTP redirect did not include a Location header: ${currentUrl.href}`,
          { code: "downloadFailed" },
        );
      }

      const nextUrl = parseRedirectUrl(location, currentUrl);
      if (currentUrl.protocol === "https:" && nextUrl.protocol === "http:") {
        await cancelBody(response);
        throw new AlriError(
          `Refused insecure HTTPS to HTTP redirect: ${nextUrl.href}`,
          { code: "downloadFailed" },
        );
      }

      if (currentUrl.host !== nextUrl.host) {
        headers = new Headers(headers);
        headers.delete("authorization");
      }

      await cancelBody(response);
      currentUrl = nextUrl;
    }
  }
}

function parseHttpUrl(input: string | URL): URL {
  let url: URL;

  try {
    url = new URL(input);
  } catch (error) {
    throw new AlriError(`Invalid HTTP URL: ${String(input)}`, {
      code: "invalidArguments",
      cause: error,
    });
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AlriError(`Unsupported HTTP URL protocol: ${url.protocol}`, {
      code: "invalidArguments",
    });
  }

  if (url.username.length > 0 || url.password.length > 0) {
    throw new AlriError("HTTP URLs must not contain embedded credentials.", {
      code: "invalidArguments",
    });
  }

  return url;
}

function parseRedirectUrl(location: string, currentUrl: URL): URL {
  try {
    const url = new URL(location, currentUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Unsupported redirect protocol: ${url.protocol}`);
    }

    if (url.username.length > 0 || url.password.length > 0) {
      throw new Error("Redirect URLs must not contain embedded credentials.");
    }

    return url;
  } catch (error) {
    throw new AlriError(
      `HTTP redirect contained an invalid Location header: ${currentUrl.href}`,
      { code: "downloadFailed", cause: error },
    );
  }
}

function isRedirect(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

export async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be closed or aborted. There is nothing else to drain.
  }
}
