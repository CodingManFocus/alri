import assert from "node:assert/strict";
import test from "node:test";

import { parseArguments } from "../src/cli/argumentParser.js";

test("parses kebab-case options as camelCase keys", () => {
  const arguments_ = parseArguments([
    "install",
    "llama.cpp",
    "--dry-run",
    "--gpu-layers=32",
  ]);

  assert.deepEqual(arguments_.positionals, ["install", "llama.cpp"]);
  assert.equal(arguments_.getBoolean("dryRun"), true);
  assert.equal(arguments_.getString("gpuLayers"), "32");
});

test("supports negated booleans and passthrough arguments", () => {
  const arguments_ = parseArguments([
    "serve",
    "model.gguf",
    "--no-color",
    "--",
    "--threads",
    "8",
  ]);

  assert.equal(arguments_.getBoolean("color", true), false);
  assert.deepEqual(arguments_.passthrough, ["--threads", "8"]);
});

test("keeps repeated string options", () => {
  const arguments_ = parseArguments([
    "serve",
    "model.gguf",
    "--env",
    "FIRST=1",
    "--env=SECOND=2",
  ]);

  assert.deepEqual(arguments_.getStrings("env"), ["FIRST=1", "SECOND=2"]);
});

test("recognizes a boolean global option before the command", () => {
  const arguments_ = parseArguments(["--json", "runtimes"]);

  assert.equal(arguments_.getBoolean("json"), true);
  assert.deepEqual(arguments_.positionals, ["runtimes"]);
});

test("treats --version as an install option after a command", () => {
  const arguments_ = parseArguments([
    "install",
    "llama.cpp",
    "--version",
    "b10000",
  ]);

  assert.equal(arguments_.getString("version"), "b10000");
});

test("reports unknown options in kebab-case", () => {
  const arguments_ = parseArguments(["doctor", "--unknown-option"]);

  assert.throws(
    () => arguments_.assertOnlyOptions(["json"]),
    /--unknown-option/u,
  );
});

test("treats disable-cuda-graph as a boolean without consuming the model", () => {
  const arguments_ = parseArguments([
    "serve",
    "--disable-cuda-graph",
    "owner/model",
  ]);

  assert.equal(arguments_.getBoolean("disableCudaGraph"), true);
  assert.deepEqual(arguments_.positionals, ["serve", "owner/model"]);
});
