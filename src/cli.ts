#!/usr/bin/env node

import { CliApplication } from "./application/cliApplication.js";
import { parseArguments } from "./cli/argumentParser.js";
import { CliOutput } from "./cli/output.js";
import { toAlriError } from "./domain/errors.js";

async function main(): Promise<void> {
  const arguments_ = parseArguments(process.argv.slice(2));
  const output = new CliOutput({ json: arguments_.getBoolean("json") });
  const application = new CliApplication(output);

  try {
    await application.run(arguments_);
  } catch (error) {
    const alriError = toAlriError(error);
    output.failure(alriError.message, alriError.code, alriError.hint);
    process.exitCode = alriError.exitCode;
  }
}

await main();

