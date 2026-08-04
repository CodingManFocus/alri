import { CliApplication } from "../application/cliApplication.js";
import { ModelCliCommand } from "../application/modelCliCommand.js";
import { PythonRuntimeServeCliCommand } from "../application/pythonRuntimeServeCliCommand.js";
import { RuntimeToolCliCommand } from "../application/runtimeToolCliCommand.js";
import { ServeCliCommand } from "../application/serveCliCommand.js";
import type { CliOutput } from "../cli/output.js";
import { createCoreServices } from "./createCoreServices.js";

export function createCliApplication(output: CliOutput): CliApplication {
  const services = createCoreServices();
  const modelCliCommand = new ModelCliCommand(output, services.modelManager);
  const pythonRuntimeServeCliCommand = new PythonRuntimeServeCliCommand(
    output,
    services.installationStore,
    services.pythonRuntimeForegroundServer,
  );
  const serveCliCommand = new ServeCliCommand(
    output,
    services.modelManager,
    services.installationStore,
    services.llamaCppForegroundServer,
    pythonRuntimeServeCliCommand,
  );
  const runtimeToolCliCommand = new RuntimeToolCliCommand(
    output,
    services.installationStore,
    services.foregroundProcess,
  );

  return new CliApplication(output, {
    llamaCppInstaller: services.llamaCppInstaller,
    llamaCppSourceInstaller: services.llamaCppSourceInstaller,
    llamaCppAutoBackendSelector: services.llamaCppAutoBackendSelector,
    pythonRuntimeManager: services.pythonRuntimeManager,
    installationStore: services.installationStore,
    doctorService: services.doctorService,
    modelCliCommand,
    serveCliCommand,
    runtimeToolCliCommand,
  });
}
