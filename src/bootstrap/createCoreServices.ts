import { DoctorService } from "../application/doctor.js";
import { LlamaCppForegroundServer } from "../application/foregroundServer.js";
import { ModelManager } from "../application/modelManager.js";
import { PythonRuntimeForegroundServer } from "../application/pythonRuntimeForegroundServer.js";
import { PythonRuntimeManager } from "../application/pythonRuntimeManager.js";
import type { AppPaths } from "../infrastructure/appPaths.js";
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
import {
  createManagedSubprocessEnvironment,
  createPythonServerEnvironment,
} from "../infrastructure/process/runtimeProcessEnvironment.js";
import { RuntimeInstallationStore } from "../infrastructure/runtimeInstallationStore.js";
import { CommandProbe } from "../infrastructure/system/commandProbe.js";
import { LlamaCppInstaller } from "../runtime/llamaCpp/llamaCppInstaller.js";
import { LlamaCppAutoBackendSelector } from "../runtime/llamaCpp/llamaCppAutoBackendSelector.js";
import { LlamaCppReleaseClient } from "../runtime/llamaCpp/llamaCppReleaseClient.js";
import { LlamaCppSourceInstaller } from "../runtime/llamaCpp/llamaCppSourceInstaller.js";
import { PythonRuntimeInstaller } from "../runtime/python/pythonRuntimeInstaller.js";
import { sglangRuntimeDefinition } from "../runtime/sglang/sglangRuntimeDefinition.js";
import { vllmRuntimeDefinition } from "../runtime/vllm/vllmRuntimeDefinition.js";
import { packageVersion } from "../version.js";

export interface CoreServices {
  readonly paths: AppPaths;
  readonly installationStore: RuntimeInstallationStore;
  readonly llamaCppInstaller: LlamaCppInstaller;
  readonly llamaCppSourceInstaller: LlamaCppSourceInstaller;
  readonly llamaCppAutoBackendSelector: LlamaCppAutoBackendSelector;
  readonly pythonRuntimeManager: PythonRuntimeManager;
  readonly doctorService: DoctorService;
  readonly modelManager: ModelManager;
  readonly llamaCppForegroundServer: LlamaCppForegroundServer;
  readonly pythonRuntimeForegroundServer: PythonRuntimeForegroundServer;
  readonly foregroundProcess: ForegroundProcess;
}

export interface CreateCoreServicesOptions {
  readonly paths?: AppPaths;
  readonly environment?: NodeJS.ProcessEnv;
  readonly workingDirectory?: string;
  readonly fetch?: typeof globalThis.fetch;
}

export function createCoreServices(
  options: CreateCoreServicesOptions = {},
): CoreServices {
  const environment = options.environment ?? process.env;
  const paths = Object.freeze({
    ...(options.paths ?? resolveAppPaths({ environment })),
  });
  const userAgent = `alri/${packageVersion}`;
  const githubToken = environment.GITHUB_TOKEN?.trim();
  const releaseClient = new LlamaCppReleaseClient({
    userAgent,
    ...(githubToken ? { token: githubToken } : {}),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const httpClient = new HttpClient({
    userAgent,
    timeoutMs: 30 * 60 * 1_000,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const subprocessEnvironment = createManagedSubprocessEnvironment(environment);
  const pythonServerEnvironment = createPythonServerEnvironment(environment);
  const commandRunner = new CommandRunner({
    environment: subprocessEnvironment,
  });
  const commandProbe = new CommandProbe(commandRunner);
  const installationStore = new RuntimeInstallationStore(paths);
  const endpointLeaseProvider = new ManagedEndpointLeaseManager(
    paths.stateDirectory,
  );
  const foregroundProcess = new ForegroundProcess({
    environment: subprocessEnvironment,
  });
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
  const llamaCppAutoBackendSelector = new LlamaCppAutoBackendSelector(
    commandProbe,
  );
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
    commandProbe,
    installationStore,
  );
  const modelManager = new ModelManager({
    paths,
    httpClient,
    environment,
    ...(options.workingDirectory === undefined
      ? {}
      : { workingDirectory: options.workingDirectory }),
  });
  const llamaCppForegroundServer = new LlamaCppForegroundServer({
    foregroundProcess,
    endpointLeaseProvider,
    identityVerifier: new LlamaCppServerIdentityVerifier(),
  });
  const pythonRuntimeForegroundServer = new PythonRuntimeForegroundServer({
    foregroundProcess: new ForegroundProcess({
      environment: pythonServerEnvironment,
    }),
    endpointLeaseProvider,
    identityVerifier: new PythonServerIdentityVerifier(),
  });

  return {
    paths,
    installationStore,
    llamaCppInstaller,
    llamaCppSourceInstaller,
    llamaCppAutoBackendSelector,
    pythonRuntimeManager,
    doctorService,
    modelManager,
    llamaCppForegroundServer,
    pythonRuntimeForegroundServer,
    foregroundProcess,
  };
}
