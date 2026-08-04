import { CliApplication } from "../application/cliApplication.js";
import { DoctorService } from "../application/doctor.js";
import { LlamaCppForegroundServer } from "../application/foregroundServer.js";
import { ModelCliCommand } from "../application/modelCliCommand.js";
import { ModelManager } from "../application/modelManager.js";
import { RuntimeToolCliCommand } from "../application/runtimeToolCliCommand.js";
import { ServeCliCommand } from "../application/serveCliCommand.js";
import type { CliOutput } from "../cli/output.js";
import { resolveAppPaths } from "../infrastructure/appPaths.js";
import { extractArchive } from "../infrastructure/archive/archiveExtractor.js";
import { HttpClient } from "../infrastructure/http/index.js";
import { CommandRunner } from "../infrastructure/process/commandRunner.js";
import { ForegroundProcess } from "../infrastructure/process/foregroundProcess.js";
import { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { CommandProbe } from "../infrastructure/system/commandProbe.js";
import { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import { LlamaCppSourceInstaller } from "../runtime/llamaCpp/llamaCppSourceInstaller.js";
import { LlamaCppReleaseClient } from "../runtime/llamaCpp/llamaCppReleaseClient.js";
import { packageVersion } from "../version.js";

export function createCliApplication(output: CliOutput): CliApplication {
  const paths = resolveAppPaths();
  const userAgent = `alri/${packageVersion}`;
  const githubToken = process.env.GITHUB_TOKEN?.trim();
  const releaseClient = new LlamaCppReleaseClient({
    userAgent,
    ...(githubToken ? { token: githubToken } : {}),
  });
  const httpClient = new HttpClient({
    userAgent,
    timeoutMs: 30 * 60 * 1_000,
  });
  const commandRunner = new CommandRunner();
  const installationStore = new RuntimeInstallationStore(paths);
  const llamaCppInstaller = new LlamaCppInstaller({
    paths,
    releaseSource: releaseClient,
    downloader: httpClient,
    commandExecutor: commandRunner,
    extractArchive,
    installationStore,
  });
  const llamaCppSourceInstaller = new LlamaCppSourceInstaller({
    paths,
    commandExecutor: commandRunner,
    installationStore,
  });
  const doctorService = new DoctorService(
    new CommandProbe(commandRunner),
    installationStore,
  );
  const modelManager = new ModelManager({ paths, httpClient });
  const modelCliCommand = new ModelCliCommand(output, modelManager);
  const serveCliCommand = new ServeCliCommand(
    output,
    modelManager,
    installationStore,
    new LlamaCppForegroundServer(),
  );
  const runtimeToolCliCommand = new RuntimeToolCliCommand(
    output,
    installationStore,
    new ForegroundProcess(),
  );

  return new CliApplication(output, {
    llamaCppInstaller,
    llamaCppSourceInstaller,
    installationStore,
    doctorService,
    modelCliCommand,
    serveCliCommand,
    runtimeToolCliCommand,
  });
}
