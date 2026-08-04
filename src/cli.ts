#!/usr/bin/env node

import { createCliApplication } from "./bootstrap/createCliApplication.js";
import { parseArguments } from "./cli/argumentParser.js";
import { CliOutput } from "./cli/output.js";
import { toAlriError } from "./domain/errors.js";

async function main(): Promise<void> {
  const arguments_ = parseArguments(process.argv.slice(2));
  const output = new CliOutput({ json: arguments_.getBoolean("json") });
  const application = createCliApplication(output);

  try {
    await application.run(arguments_);
  } catch (error) {
    const alriError = toAlriError(error);
    output.failure(alriError.message, alriError.code, alriError.hint);
    process.exitCode = alriError.exitCode;
  }
}

await main();
