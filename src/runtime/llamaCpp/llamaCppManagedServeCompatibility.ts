import { AlriError } from "../../domain/errors.js";

export const minimumManagedLlamaCppServeTag = "b10250";

const minimumManagedLlamaCppServeBuild =
  minimumManagedLlamaCppServeTag.slice(1);
const officialBuildTagPattern = /^b([1-9]\d*)$/u;

export function assertManagedLlamaCppServeVersion(version: string): void {
  const match = officialBuildTagPattern.exec(version);
  const build = match?.[1];
  if (
    build !== undefined &&
    (build.length > minimumManagedLlamaCppServeBuild.length ||
      (build.length === minimumManagedLlamaCppServeBuild.length &&
        build >= minimumManagedLlamaCppServeBuild))
  ) {
    return;
  }

  throw new AlriError(
    `Managed llama.cpp serving requires an official ${minimumManagedLlamaCppServeTag} or newer runtime; selected version is ${JSON.stringify(version)}.`,
    {
      code: "unsupportedRuntime",
      hint: `Install llama.cpp ${minimumManagedLlamaCppServeTag} or newer for "alri serve", or use "alri run llama.cpp" for raw runtime tools.`,
    },
  );
}
