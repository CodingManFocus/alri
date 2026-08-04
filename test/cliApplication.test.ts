import assert from "node:assert/strict";
import { Writable } from "node:stream";
import test from "node:test";

import { CliApplication } from "../src/application/cliApplication.js";
import { parseArguments } from "../src/cli/argumentParser.js";
import { CliOutput } from "../src/cli/output.js";
import { packageVersion } from "../src/version.js";

test("prints the version when --version is the only argument", async () => {
  const outputLines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      outputLines.push(String(chunk));
      callback();
    },
  }) as NodeJS.WriteStream;
  const output = new CliOutput({ json: false, stdout: stream, stderr: stream });
  const application = new CliApplication(output);

  await application.run(parseArguments(["--version"]));

  assert.equal(outputLines.join(""), `${packageVersion}\n`);
});
