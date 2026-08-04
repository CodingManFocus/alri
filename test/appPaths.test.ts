import assert from "node:assert/strict";
import test from "node:test";

import { resolveAppPaths } from "../src/infrastructure/appPaths.js";

test("ALRI_HOME overrides platform defaults", () => {
  const paths = resolveAppPaths({
    environment: { ALRI_HOME: "/custom/alri" },
    homeDirectory: "/home/developer",
    platform: "linux",
  });

  assert.equal(paths.rootDirectory, "/custom/alri");
  assert.equal(paths.runtimesDirectory, "/custom/alri/runtimes");
  assert.equal(Object.isFrozen(paths), true);
});

test("rejects unsafe managed roots from the environment", () => {
  for (const rootDirectory of ["/", " / ", "relative/alri", "/tmp/alri/"]) {
    assert.throws(
      () =>
        resolveAppPaths({
          environment: { ALRI_HOME: rootDirectory },
          homeDirectory: "/home/developer",
          platform: "linux",
        }),
      /managed root/u,
    );
  }
});

test("uses the XDG data directory on Linux", () => {
  const paths = resolveAppPaths({
    environment: { XDG_DATA_HOME: "/xdg/data" },
    homeDirectory: "/home/developer",
    platform: "linux",
  });

  assert.equal(paths.rootDirectory, "/xdg/data/alri");
});

test("uses Application Support on macOS", () => {
  const paths = resolveAppPaths({
    environment: {},
    homeDirectory: "/Users/developer",
    platform: "darwin",
  });

  assert.equal(
    paths.rootDirectory,
    "/Users/developer/Library/Application Support/alri",
  );
});
