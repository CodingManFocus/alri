export function createManagedSubprocessEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const subprocessEnvironment = { ...environment };
  delete subprocessEnvironment.GITHUB_TOKEN;
  delete subprocessEnvironment.HF_TOKEN;
  return subprocessEnvironment;
}

export function createPythonServerEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const pythonServerEnvironment = { ...environment };
  delete pythonServerEnvironment.GITHUB_TOKEN;
  return pythonServerEnvironment;
}
