import { CliApplication } from "../application/cliApplication.js";
import { DoctorService } from "../application/doctor.js";
import { LlamaCppForegroundServer } from "../application/foregroundServer.js";
import { ModelCliCommand } from "../application/modelCliCommand.js";
import { ModelManager } from "../application/modelManager.js";
import { PythonRuntimeManager } from "../application/pythonRuntimeManager.js";
import { PythonRuntimeForegroundServer } from "../application/pythonRuntimeForegroundServer.js";
import { PythonRuntimeServeCliCommand } from "../application/pythonRuntimeServeCliCommand.js";
import { RuntimeToolCliCommand } from "../application/runtimeToolCliCommand.js";
import { ServeCliCommand } from "../application/serveCliCommand.js";
import type { CliOutput } from "../cli/output.js";
import { resolveAppPaths } from "../infrastructure/appPaths.js";
import { extractArchive } from "../infrastructure/archive/archiveExtractor.js";
import { HttpClient } from "../infrastructure/http/index.js";
import {
  LlamaCppServerIdentityVerifier,
  PythonServerIdentityVerifier,
} from "../infrastructure/http/serverIdentityVerifier.js";
import { ManagedEndpointLeaseManager } from "../infrastructure/managedEndpointLease.js";
import { CommandRunner } from "../infrastructure/process/commandRunner.js";
import { ForegroundProcess } from "../infrastructure/process/foregroundProcess.js";
import { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { CommandProbe } from "../infrastructure/system/commandProbe.js";
import { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import { LlamaCppSourceInstaller } from "../runtime/llamaCpp/llamaCppSourceInstaller.js";
import { LlamaCppReleaseClient } from "../runtime/llamaCpp/llamaCppReleaseClient.js";
import { PythonRuntimeInstaller } from "../runtime/python/pythonRuntimeInstaller.js";
import { sglangRuntimeDefinition } from "../runtime/sglang/sglangRuntimeDefinition.js";
import { vllmRuntimeDefinition } from "../runtime/vllm/vllmRuntimeDefinition.js";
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
  const endpointLeaseProvider = new ManagedEndpointLeaseManager(
    paths.stateDirectory,
  );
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
  const sglangInstaller = new PythonRuntimeInstaller(
    sglangRuntimeDefinition,
    { commandExecutor: commandRunner },
  );
  const vllmInstaller = new PythonRuntimeInstaller(vllmRuntimeDefinition, {
    commandExecutor: commandRunner,
  });
  const pythonRuntimeManager = new PythonRuntimeManager({
    installationStore,
    registrations: {
      sglang: {
        definition: sglangRuntimeDefinition,
        installer: sglangInstaller,
      },
      vllm: {
        definition: vllmRuntimeDefinition,
        installer: vllmInstaller,
      },
    },
  });
  const doctorService = new DoctorService(
    new CommandProbe(commandRunner),
    installationStore,
  );
  const modelManager = new ModelManager({ paths, httpClient });
  const modelCliCommand = new ModelCliCommand(output, modelManager);
  const pythonRuntimeServeCliCommand = new PythonRuntimeServeCliCommand(
    output,
    installationStore,
    new PythonRuntimeForegroundServer({
      endpointLeaseProvider,
      identityVerifier: new PythonServerIdentityVerifier(),
    }),
  );
  const serveCliCommand = new ServeCliCommand(
    output,
    modelManager,
    installationStore,
    new LlamaCppForegroundServer({
      endpointLeaseProvider,
      identityVerifier: new LlamaCppServerIdentityVerifier(),
    }),
    pythonRuntimeServeCliCommand,
  );
  const runtimeToolCliCommand = new RuntimeToolCliCommand(
    output,
    installationStore,
    new ForegroundProcess(),
  );

  return new CliApplication(output, {
    llamaCppInstaller,
    llamaCppSourceInstaller,
    pythonRuntimeManager,
    installationStore,
    doctorService,
    modelCliCommand,
    serveCliCommand,
    runtimeToolCliCommand,
  });
}
