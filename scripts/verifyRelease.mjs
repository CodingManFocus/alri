import { readFile } from "node:fs/promises";

const packageManifest = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const version = packageManifest.version;
const releaseTag = process.env.GITHUB_REF_NAME;

if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
  throw new Error("package.json contains an invalid publish version.");
}
if (releaseTag !== `v${version}`) {
  throw new Error(
    `GitHub Release tag ${JSON.stringify(releaseTag)} must equal v${version}.`,
  );
}

process.stdout.write(`Verified release tag ${releaseTag}.\n`);
