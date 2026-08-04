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

Automatic llama.cpp backend selection:
  Omitted/auto chooses a detected Metal, CUDA, ROCm, or Vulkan candidate when
  managed support exists, otherwise CPU. Installation still verifies the exact
  artifact and executable. ALRI never installs or modifies GPU drivers, CUDA,
  ROCm, Vulkan, or system SDKs.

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
  Hugging Face shortcut  owner/repository@quantization (for example @Q4_K_M)
  Hugging Face           hf://owner/repository/path/model.gguf?revision=main
  Registered name        A name previously added with "models add"

Options:
  --copy                 Copy a local GGUF into managed content storage
  --force                Replace an existing registered name
  --sha256 <digest>      Require an exact SHA-256 digest
  --json                 Emit machine-readable JSON
`;

export const serveHelp = `Run a model with a selected managed runtime

Usage:
  alri serve <model> [--runtime <runtime>] [options]
  alri serve <gguf> [llama.cpp options] [-- <llama-server arguments>]

Models:
  llama.cpp                      Registered name, local/HTTP GGUF, HF shortcut, or hf:// file
  SGLang/vLLM                    Hugging Face model ID or local model directory

Safe defaults:
  llama.cpp is the default runtime. Servers bind only to loopback by default:
  llama.cpp 127.0.0.1:8080, SGLang 127.0.0.1:30000, vLLM 127.0.0.1:8000.
  Non-loopback hosts require --allow-network.
  Managed llama.cpp serving requires an official b10250 or newer runtime.

Core options:
  --runtime <runtime>            llama.cpp (default), sglang, or vllm
  --host <host>                 Bind host (default: 127.0.0.1)
  --port <port>                 Override the runtime default port
  --allow-network               Authorize a non-loopback bind
  --startup-timeout <ms>        Model readiness timeout

llama.cpp options:
  --alias <name>                Served model alias
  --sha256 <digest>             Require the GGUF digest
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

SGLang/vLLM options:
  --tensor-parallel-size <n>    Number of tensor-parallel GPU workers
  --served-model-name <name>    Public OpenAI-compatible model name
  --dtype <type>                auto, bfloat16, float, float16, float32, or half
  --trust-remote-code           Explicitly allow model repository code

SGLang options:
  --context-length <n>          Maximum context length
  --memory-fraction-static <f>  Static memory fraction in (0, 1]
  --disable-cuda-graph          Disable CUDA graph capture

vLLM options:
  --max-model-length <n>        Maximum model context length
  --gpu-memory-utilization <f>  GPU memory fraction in (0, 1]
  --generation-config <value>   auto, vllm, or a config path

Python runtime passthrough arguments are intentionally disabled until upstream
option aliases can be constrained without weakening ALRI's bind policy.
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
