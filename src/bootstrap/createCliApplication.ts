import { CliApplication } from "../application/cliApplication.js";
import { DoctorService } from "../application/doctor.js";
import type { CliOutput } from "../cli/output.js";
import { resolveAppPaths } from "../infrastructure/appPaths.js";
import { extractArchive } from "../infrastructure/archive/archiveExtractor.js";
import { HttpClient } from "../infrastructure/http/index.js";
import { CommandRunner } from "../infrastructure/process/commandRunner.js";
import { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { CommandProbe } from "../infrastructure/system/commandProbe.js";
import { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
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
  const doctorService = new DoctorService(
    new CommandProbe(commandRunner),
    installationStore,
  );

  return new CliApplication(output, {
    llamaCppInstaller,
    installationStore,
    doctorService,
  });
}
