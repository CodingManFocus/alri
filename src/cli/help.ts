export const rootHelp = `ALRI — Auto LLM Runtime Installer

Usage:
  alri <command> [options]

Commands:
  runtimes               List supported runtimes
  install <runtime>      Install a runtime
  models <command>       Register, download, and list models
  serve <model>          Run a model server in the foreground
  server <command>       Manage background model servers
  doctor                 Inspect the local runtime environment
  version                Print the ALRI version
  help                   Show this help

Global options:
  --json                 Emit machine-readable JSON
  -h, --help             Show command help
  -v, --version          Print the ALRI version

Runtime names:
  llama.cpp              Stable; macOS, Linux, and Windows
  sglang                 Beta; Linux
  vllm                   Beta; Linux

Run "alri <command> --help" for command-specific help.

Install options:
  --version <tag>        Exact llama.cpp tag, or latest (default)
  --backend <name>       auto, cpu, metal, cuda, vulkan, rocm, openvino,
                         sycl, hip, or opencl
  --cuda-version <ver>   Windows CUDA runtime variant, such as 12.4
  --sycl-precision <p>   Linux SYCL precision: fp32 (default) or fp16
  --reinstall            Atomically replace an existing matching install
`;
