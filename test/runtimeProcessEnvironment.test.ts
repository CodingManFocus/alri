import assert from "node:assert/strict";
import test from "node:test";

import {
  createManagedSubprocessEnvironment,
  createPythonServerEnvironment,
} from "../src/infrastructure/process/runtimeProcessEnvironment.js";

test("scopes ALRI credentials to their intended child processes", () => {
  const sourceEnvironment = {
    PATH: "/usr/bin",
    GITHUB_TOKEN: "github-secret",
    HF_TOKEN: "hugging-face-secret",
  };

  assert.deepEqual(createManagedSubprocessEnvironment(sourceEnvironment), {
    PATH: "/usr/bin",
  });
  assert.deepEqual(createPythonServerEnvironment(sourceEnvironment), {
    PATH: "/usr/bin",
    HF_TOKEN: "hugging-face-secret",
  });
  assert.deepEqual(sourceEnvironment, {
    PATH: "/usr/bin",
    GITHUB_TOKEN: "github-secret",
    HF_TOKEN: "hugging-face-secret",
  });
});
