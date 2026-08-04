export type FetchFunction = typeof globalThis.fetch;

export interface HttpClientOptions {
  readonly fetch?: FetchFunction;
  readonly userAgent?: string;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
}

export interface HttpRequestOptions {
  readonly headers?: HeadersInit;
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface DownloadProgress {
  readonly downloadedBytes: number;
  readonly totalBytes: number | undefined;
}

export type DownloadProgressCallback = (progress: DownloadProgress) => void;

export interface DownloadFileOptions extends HttpRequestOptions {
  readonly expectedSha256?: string;
  readonly expectedSize?: number;
  readonly onProgress?: DownloadProgressCallback;
}

export interface DownloadResult {
  readonly filePath: string;
  readonly finalUrl: string;
  readonly sha256: string;
  readonly size: number;
}
