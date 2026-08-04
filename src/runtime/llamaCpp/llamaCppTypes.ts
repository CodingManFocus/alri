import type { RuntimeBackend } from "../../domain/runtime.js";

export interface LlamaCppReleaseAsset {
  readonly name: string;
  readonly url: string;
  readonly size: number;
  readonly digest: string | null;
}

export interface LlamaCppRelease {
  readonly tag: string;
  readonly url: string;
  readonly publishedAt: string | null;
  readonly isDraft: boolean;
  readonly isPrerelease: boolean;
  readonly assets: readonly LlamaCppReleaseAsset[];
}

export interface LlamaCppArtifactTarget {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
  readonly backend: RuntimeBackend;
  readonly cudaVersion?: string;
  readonly syclPrecision?: "fp32" | "fp16";
}

export type LlamaCppResolvedBackend = Exclude<RuntimeBackend, "auto">;

export interface LlamaCppArtifactResolution {
  readonly resolvedBackend: LlamaCppResolvedBackend;
  readonly primaryArtifact: LlamaCppReleaseAsset;
  readonly sidecarArtifacts: readonly LlamaCppReleaseAsset[];
}
