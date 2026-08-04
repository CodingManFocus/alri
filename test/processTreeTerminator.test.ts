import assert from "node:assert/strict";
import test from "node:test";

import {
  createsProcessGroup,
  ProcessTreeTerminator,
  type ProcessTreeChild,
} from "../src/infrastructure/process/processTreeTerminator.js";

test("signals a POSIX process group instead of only the direct child", () => {
  const groupSignals: Array<{
    readonly processId: number;
    readonly signal: NodeJS.Signals | number | undefined;
  }> = [];
  const directSignals: NodeJS.Signals[] = [];
  const child: ProcessTreeChild = {
    pid: 42,
    kill: (signal = "SIGTERM") => {
      directSignals.push(signal);
      return true;
    },
  };
  const terminator = new ProcessTreeTerminator({
    platform: "linux",
    killProcess: (processId, signal) => {
      groupSignals.push({ processId, signal });
      return true;
    },
  });

  assert.equal(terminator.terminate(child, "SIGTERM"), true);
  assert.deepEqual(groupSignals, [{ processId: -42, signal: "SIGTERM" }]);
  assert.deepEqual(directSignals, []);
});

test("uses shell-free Windows task-tree termination and force escalation", () => {
  const taskkillArguments: string[][] = [];
  const child: ProcessTreeChild = { pid: 42, kill: () => true };
  const terminator = new ProcessTreeTerminator({
    platform: "win32",
    killTaskTree: (arguments_) => {
      taskkillArguments.push([...arguments_]);
      return true;
    },
  });

  assert.equal(terminator.terminate(child, "SIGTERM"), true);
  assert.equal(terminator.terminate(child, "SIGKILL"), true);
  assert.deepEqual(taskkillArguments, [
    ["/PID", "42", "/T"],
    ["/PID", "42", "/T", "/F"],
  ]);
});

test("falls back to direct-child termination when taskkill fails", () => {
  const directSignals: NodeJS.Signals[] = [];
  const child: ProcessTreeChild = {
    pid: 42,
    kill: (signal = "SIGTERM") => {
      directSignals.push(signal);
      return true;
    },
  };
  const terminator = new ProcessTreeTerminator({
    platform: "win32",
    killTaskTree: () => false,
  });

  assert.equal(terminator.terminate(child, "SIGTERM"), true);
  assert.deepEqual(directSignals, ["SIGTERM"]);
});

test("creates dedicated process groups only where POSIX groups are available", () => {
  assert.equal(createsProcessGroup("darwin"), true);
  assert.equal(createsProcessGroup("linux"), true);
  assert.equal(createsProcessGroup("win32"), false);
});
