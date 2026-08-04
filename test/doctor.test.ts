import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DoctorService } from "../src/application/doctor.js";
import { resolveAppPaths } from "../src/infrastructure/appPaths.js";
import { RuntimeInstallationStore } from "../src/infrastructure/runtimeInstallationStore.js";

test("reports optional tools without treating them as hard failures", async () => {
  const rootDirectory = await mkdtemp(join(tmpdir(), "alri-doctor-"));
  const store = new RuntimeInstallationStore(
    resolveAppPaths({ environment: { ALRI_HOME: rootDirectory } }),
  );
  const available = new Set(["git", "python3"]);
  const doctor = new DoctorService(
    {
      probe: async (executable) => ({
        executable,
        available: available.has(executable),
        ...(available.has(executable)
          ? { versionOutput: `${executable} version` }
          : {}),
      }),
    },
    store,
    { platform: "linux", architecture: "x64", nodeVersion: "22.22.1" },
  );

  const report = await doctor.inspect();

  assert.equal(report.checks.find((check) => check.name === "node")?.status, "pass");
  assert.equal(report.checks.find((check) => check.name === "cmake")?.status, "info");
  assert.match(
    report.checks.find((check) => check.name === "python")?.message ?? "",
    /python3/u,
  );
});
