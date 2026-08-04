import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { lstat, readFile } from "node:fs/promises";

const maximumGitOutputBytes = 128 * 1024 * 1024;
const allowedPlaceholderUserNames = new Set([
  "developer",
  "example",
  "runner",
  "user",
]);
const forbiddenFileExtensions = new Set([
  ".jks",
  ".key",
  ".keystore",
  ".kdbx",
  ".p12",
  ".pem",
  ".pfx",
  ".safetensors",
  ".tgz",
  ".gguf",
]);
const secretPatterns = [
  {
    name: "private key",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/u,
  },
  {
    name: "GitHub token",
    pattern: /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/u,
  },
  { name: "npm token", pattern: /npm_[A-Za-z0-9]{20,}/u },
  {
    name: "npm auth configuration",
    pattern: /\/\/registry\.npmjs\.org\/:_(?:auth|authToken)\s*=/u,
  },
  { name: "AWS access key", pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/u },
  { name: "Google API key", pattern: /AIza[0-9A-Za-z_-]{35}/u },
  { name: "Hugging Face token", pattern: /hf_[A-Za-z0-9]{30,}/u },
  { name: "GitLab token", pattern: /glpat-[A-Za-z0-9_-]{20,}/u },
  { name: "Slack token", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/u },
  { name: "Stripe live key", pattern: /sk_live_[A-Za-z0-9]{20,}/u },
];

const trackedFiles = listTrackedFiles();
const findings = [];

for (const filePath of trackedFiles) {
  if (isForbiddenTrackedFile(filePath)) {
    findings.push(`forbidden tracked file: ${filePath}`);
    continue;
  }

  const stats = await lstat(filePath);
  if (stats.isSymbolicLink()) {
    findings.push(`symbolic link: ${filePath}`);
    continue;
  }
  const contents = await readFile(filePath);
  if (contents.includes(0)) {
    continue;
  }
  const text = contents.toString("utf8");
  for (const secretPattern of secretPatterns) {
    if (secretPattern.pattern.test(text)) {
      findings.push(`${secretPattern.name}: ${filePath}`);
    }
  }
  for (const marker of findPersonalPathMarkers(text)) {
    findings.push(`${marker}: ${filePath}`);
  }
}

const historyPatches = runGit([
  "log",
  "--all",
  "-p",
  "--no-ext-diff",
  "--binary",
  "--format=",
]);
for (const secretPattern of secretPatterns) {
  if (secretPattern.pattern.test(historyPatches)) {
    findings.push(`${secretPattern.name}: Git history`);
  }
}
for (const marker of findPersonalPathMarkers(historyPatches)) {
  findings.push(`${marker}: Git history`);
}

const authorEmails = runGit(["log", "--all", "--format=%ae"])
  .split("\n")
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);
if (authorEmails.some(isPrivateLocalEmail)) {
  findings.push("private local email: Git commit metadata");
}

if (findings.length > 0) {
  const uniqueFindings = [...new Set(findings)].sort();
  throw new Error(
    `Publication audit failed:\n${uniqueFindings.map((finding) => `- ${finding}`).join("\n")}`,
  );
}

process.stdout.write(
  `Publication audit passed (${trackedFiles.length} publication candidate files).\n`,
);

function listTrackedFiles() {
  return runGit([
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
  ])
    .split("\0")
    .filter(Boolean);
}

function runGit(arguments_) {
  return execFileSync("git", arguments_, {
    encoding: "utf8",
    maxBuffer: maximumGitOutputBytes,
    windowsHide: true,
  });
}

function isForbiddenTrackedFile(filePath) {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const fileName = basename(normalizedPath).toLowerCase();
  if (
    fileName === ".ds_store" ||
    fileName === ".npmrc.local" ||
    fileName === ".npmrc.private" ||
    fileName === ".envrc" ||
    fileName.startsWith("id_rsa") ||
    fileName.startsWith("id_ed25519") ||
    (fileName.startsWith(".env.") && fileName !== ".env.example") ||
    fileName === ".env" ||
    normalizedPath.startsWith(".secrets/") ||
    normalizedPath.startsWith("secrets/") ||
    /^(?:credentials|service-account).*\.json$/u.test(fileName)
  ) {
    return true;
  }
  const extensionIndex = fileName.lastIndexOf(".");
  return (
    extensionIndex >= 0 &&
    forbiddenFileExtensions.has(fileName.slice(extensionIndex))
  );
}

function findPersonalPathMarkers(text) {
  const findings = [];
  const expressions = [
    { name: "macOS user path", pattern: /\/Users\/([^/\s"'`]+)\//gu },
    { name: "Linux user path", pattern: /\/home\/([^/\s"'`]+)\//gu },
    {
      name: "Windows user path",
      pattern: /[A-Za-z]:\\Users\\([^\\\s"'`]+)\\/gu,
    },
  ];
  for (const expression of expressions) {
    for (const match of text.matchAll(expression.pattern)) {
      const userName = match[1]?.toLowerCase();
      if (
        userName !== undefined &&
        !allowedPlaceholderUserNames.has(userName)
      ) {
        findings.push(expression.name);
      }
    }
  }
  return findings;
}

function isPrivateLocalEmail(email) {
  return (
    email.endsWith(".local") ||
    email.endsWith("@localhost") ||
    email.endsWith("@localdomain")
  );
}
