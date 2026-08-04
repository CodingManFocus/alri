export const rootHelp = `ALRI — Auto LLM Runtime Installer

Usage:
  alri <command> [options]

Commands:
  runtimes               List supported runtimes
  install <runtime>      Install a runtime
  models <command>       Register, download, and list models
  serve <model>          Run a model server in the foreground
  run <runtime> [tool]   Run an installed runtime tool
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
  --version <version>    llama.cpp tag/latest, or exact Python package version
  --backend <name>       auto, cpu, metal, cuda, vulkan, rocm, openvino,
                         sycl, hip, or opencl
  --python <path>        Absolute CPython path for SGLang/vLLM
  --cuda-version <ver>   Windows CUDA runtime variant, such as 12.4
  --sycl-precision <p>   Linux SYCL precision: fp32 (default) or fp16
  --reinstall            Atomically replace an existing matching install
  --source               Build an exact llama.cpp tag from official source
  --jobs <n>             Parallel source build jobs
  --[no-]native          Toggle host-native compiler optimization
  --build-timeout <ms>   Source compilation timeout
  --cmake-definition <NAME=VALUE>
                         Repeat an additional non-managed CMake definition

SGLang/vLLM beta installs:
  Linux and NVIDIA GPUs only. ALRI creates an isolated managed venv and never
  modifies system Python, GPU drivers, or CUDA. Only auto/cuda backends and
  exact package versions are accepted.
`;

export const modelsHelp = `ALRI model management

Usage:
  alri models list [--json]
  alri models add <name> <reference> [options]
  alri models resolve <reference> [options]

References:
  Local GGUF             ./model.gguf, /absolute/model.gguf, ~/model.gguf
  HTTP(S)                https://example.com/model.gguf
  Hugging Face           hf://owner/repository/path/model.gguf?revision=main
  Registered name        A name previously added with "models add"

Options:
  --copy                 Copy a local GGUF into managed content storage
  --force                Replace an existing registered name
  --sha256 <digest>      Require an exact SHA-256 digest
  --json                 Emit machine-readable JSON
`;

export const serveHelp = `Run a GGUF with the selected llama.cpp installation

Usage:
  alri serve <model> [options] [-- <llama-server arguments>]

Safe defaults:
  The server binds to 127.0.0.1:8080 and disables the upstream web UI.
  Non-loopback hosts require --allow-network.

Core options:
  --host <host>                 Bind host (default: 127.0.0.1)
  --port <port>                 Bind port (default: 8080)
  --allow-network               Authorize a non-loopback bind
  --alias <name>                Served model alias
  --sha256 <digest>             Require the model digest
  --startup-timeout <ms>        Model readiness timeout
  --api-key-file <path>         llama.cpp API key file
  --offline                     Disable network access in llama.cpp

Inference options:
  --ctx-size <n>                Context size
  --gpu-layers <n|auto|all>     Layers to offload
  --threads <n>                 Generation threads
  --threads-batch <n>           Prompt/batch threads
  --parallel <n>                Parallel sequences
  --batch-size <n>              Logical batch size
  --ubatch-size <n>             Physical batch size
  --flash-attention <mode>      auto, on, or off
  --split-mode <mode>           none, layer, row, or tensor
  --tensor-split <values>       Comma-separated device proportions
  --device <device>             Repeat to select devices
  --[no-]mmap                   Toggle memory mapping
  --mlock                       Lock model memory
  --[no-]warmup                 Toggle warmup
  --[no-]cache-prompt           Toggle prompt cache reuse
  --metrics                     Enable metrics endpoint
  --[no-]slots                  Toggle slots endpoint
`;

export const runHelp = `Run an executable from the selected runtime installation

Usage:
  alri run llama.cpp             List installed llama.cpp tools
  alri run llama.cpp <tool> -- [upstream arguments]

Examples:
  alri run llama.cpp llama -- --help
  alri run llama.cpp quantize -- input.gguf output.gguf Q4_K_M

Arguments after -- are passed directly without a shell. ALRI still owns executable
selection and does not reinterpret upstream arguments.
`;
