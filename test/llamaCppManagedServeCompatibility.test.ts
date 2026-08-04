import assert from "node:assert/strict";
import test from "node:test";

import { AlriError } from "../src/domain/errors.js";
import {
  assertManagedLlamaCppServeVersion,
  minimumManagedLlamaCppServeTag,
} from "../src/runtime/llamaCpp/llamaCppManagedServeCompatibility.js";

test("accepts the managed serve floor and future official build tags", () => {
  for (const version of ["b10250", "b10251", "b99999", "b100000"]) {
    assert.doesNotThrow(() => assertManagedLlamaCppServeVersion(version));
  }
  assert.equal(minimumManagedLlamaCppServeTag, "b10250");
});

test("rejects historical and non-canonical managed serve versions", () => {
  for (const version of [
    "b3143",
    "b6937",
    "b10249",
    "b010250",
    "latest",
    "10250",
    "b10250-rc1",
  ]) {
    assert.throws(
      () => assertManagedLlamaCppServeVersion(version),
      (error: unknown) =>
        error instanceof AlriError &&
        error.code === "unsupportedRuntime" &&
        error.message.includes("official b10250 or newer") &&
        error.message.includes(JSON.stringify(version)),
      version,
    );
  }
});
