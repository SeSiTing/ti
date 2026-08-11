<div align="center">

# ti

**一个从零构建的极简 coding agent**

一个 loop、三个工具、一个 provider。先把 agent runtime 的核心边界做对，再一点点长大。

[![CI](https://github.com/SeSiTing/ti-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/SeSiTing/ti-agent/actions/workflows/ci.yml)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](https://opensource.org/license/mit)
[![Runtime dependencies: 0](https://img.shields.io/badge/runtime_dependencies-0-blue.svg)](packages/cli/package.json)

[快速开始](#快速开始) · [工作原理](#工作原理) · [设计约束](#设计约束) · [参与开发](#参与开发)

</div>

> [!NOTE]
> `ti` 目前处于 `0.0.x` 学习阶段，已经可以流式完成多轮对话、读取和修改文件、执行命令，并通过 Homebrew 发布。

```text
$ ti

ti · qwen3.7-max

› 读一下 package.json，告诉我依赖有哪些
  ⚙ read_file {"path":"package.json"}
● 这个项目使用 TypeScript、tsx 和 tsup……

› 根据刚才的结果，更新 README
  ⚙ write_file {"path":"README.md", ...}
● README 已更新。
```

## 为什么做 ti

`ti` 不是一个功能齐全的 AI 编程产品，而是一个可以读懂、运行和持续演进的 agent runtime 学习项目。

- **小：** CLI 打包为单个 JavaScript 文件，零运行时 npm 依赖。
- **清晰：** loop 不接触 HTTP 和文件系统，协议与副作用留在边界。
- **可演进：** Turn、Context 和 Event 从第一版就有明确契约。

换模型端点只改 `providers/`，新增工具只扩展 `Tool[]`；核心 loop 不需要跟着变化。

## 快速开始

### 1. 安装

Homebrew 安装：

```bash
brew install SeSiTing/tap/ti
```

也可以从源码安装，需要 [Node.js](https://nodejs.org/) 20 或更高版本：

```bash
git clone https://github.com/SeSiTing/ti-agent.git
cd ti-agent
npm install
npm run build
cd packages/cli && npm link
```

### 2. 配置模型

以下三个环境变量都必须配置：

```bash
export TI_API_KEY="your-api-key"
export TI_BASE_URL="https://your-endpoint.example.com"
export TI_MODEL="your-model"
```

`TI_BASE_URL` 必须提供 Anthropic Messages 兼容接口。ti 不预设服务商、端点或模型，也不会回退读取其他服务商的环境变量。

### 3. 运行

```bash
# 交互式多轮对话
ti

# 执行一次后退出
ti "总结这个项目的目录结构"

# 全屏界面（需要真实 TTY）
ti --tui
ti --tui "总结这个项目的目录结构"

# 查看帮助和版本（长短选项等价）
ti -h
ti -v
```

交互模式会保留当前会话的消息、工具调用和结果，可以继续追问。输入 `/exit`、`/quit` 或按 `Ctrl-D` 退出。

`ti` 只在第一个 prompt 词之前解析选项，因此 prompt 中出现 `--help` 不会误触发帮助。prompt 本身以短横线开头时，用 `--` 结束选项解析：

```bash
ti -- "-h 是什么含义"
```

运行 `ti -h` 可以查看完整用法、必填模型配置、交互控制、内置工具、示例和退出码。

只想在仓库中临时运行、不安装全局命令时：

```bash
npm run ti
npm run ti -- "读一下 package.json"
```

## 能做什么

当前内置三个最小工具：

| 工具 | 能力 |
|---|---|
| `read_file` | 读取工作目录中的文件 |
| `write_file` | 创建或更新文件 |
| `bash` | 执行 shell 命令 |

同时支持：

- 基于 SSE 的真实文本流式输出
- `› 用户` / `● AI` 的终端角色区分
- 交互式多轮上下文与一次性任务
- 一次模型响应中的多个工具调用
- `AbortSignal` 中断和完整上下文收尾
- token usage 与 prompt cache usage 统计
- Anthropic Messages 协议适配

## 工作原理

```mermaid
flowchart LR
    cli["CLI<br/>组装上下文 · 渲染事件"]
    loop["Agent Loop<br/>唯一控制流"]
    provider["ModelProvider<br/>协议适配"]
    tools["Tool[]<br/>能力边界"]
    model(["模型端点"])
    system(["文件系统 / Shell"])

    cli --> loop
    loop <--> provider
    loop <--> tools
    provider <--> model
    tools <--> system
```

```text
packages/
├── cli/
│   └── src/index.ts                 # 参数、配置、行式交互与渲染
├── tui/                             # 全屏终端前端（ti --tui）
│   └── src/
│       ├── app.ts                   # 主循环：事件 → 抄本、按键、中断
│       ├── screen.ts                # 行级差分渲染
│       ├── terminal.ts              # raw mode / alt screen / 状态恢复
│       ├── editor.ts                # 多行输入缓冲
│       ├── keys.ts                  # 按键解码
│       └── width.ts                 # 显示宽度与换行
└── core/
    └── src/
        ├── types.ts                 # Message / Content / Event / Tool
        ├── loop.ts                  # agent loop + AbortSignal
        ├── tools.ts                 # read_file / write_file / bash
        ├── providers/
        │   └── anthropic-messages.ts
        └── index.ts                 # core 唯一公开入口

scripts/
├── selftest.ts                      # 离线自测
├── probe.ts                         # 模型端点能力探测
└── formula.ts                       # Homebrew Formula 生成器
```

`packages/cli` 和 `packages/tui` 都只从 `packages/core` 的公开入口导入，
不深入 core 的内部文件。两种前端共享同一套 loop、模型协议、工具和事件，
但各自维护输入与渲染代码。

`packages/cli` 保留唯一入口：argv、配置、`SYSTEM_PROMPT`、provider 组装都在
那边完成，`--tui` 只是把装配好的 `Context` 和 `ModelProvider` 交给
`runTui()`。所以依赖方向是 `cli → tui → core`，配置和 system prompt
在仓库里只有一份。TUI 侧的契约见 [packages/tui/README.md](packages/tui/README.md)。

## 设计约束

这些约束比当前功能更重要，它们决定项目以后会不会变成一团耦合代码。

### 1. loop 只认识两个接口

`loop.ts` 只依赖 `ModelProvider` 和 `Tool`。这里不允许出现 `fetch` 或 `fs`：模型协议由 provider 处理，真实副作用由 tool 处理。

### 2. 内部消息不服从某一家 provider

`toolResult` 在内部是一条独立消息。Anthropic 要求将一批工具结果折叠进同一条 `user` 消息，这个差异只在 adapter 的 `toWireMessages()` 中处理。

### 3. StopReason 是退出契约

`stop`、`length`、`toolUse`、`error`、`aborted` 五个值覆盖 loop 的退出状态。新增状态时必须检查所有控制流分支。

### 4. provider 特有数据留在 raw

核心类型通过 `raw?: unknown` 保留逃生舱。provider 的特殊字段可以原样保存，但不能渗透到 loop 的公共语义中。

## 参与开发

```bash
npm run ti          # 从源码运行 CLI
npm run typecheck   # 类型检查
npm run selftest    # 离线自测，不调用真实模型
npm run build       # 构建单文件 CLI
npm run probe       # 探测真实模型端点
```

改动 loop、消息类型或 provider adapter 后，至少运行：

```bash
npm run typecheck
npm run selftest
```

<details>
<summary><strong>百炼 Anthropic 兼容端点探测结果</strong></summary>

2026-07-27 对 `qwen3.7-max` 的实测：

| 能力 | 结果 | 代码中的处理 |
|---|---|---|
| 并行 `tool_use` | 支持，一次返回多个 | loop 按顺序执行并回传 |
| `thinking` block | 返回，但不带 signature | 百炼 CLI 开启 `allowUnsignedThinking` |
| 无签名 thinking 回传 | 接受 | adapter 保留显式开关 |
| `cache_control` | 可以真实命中 | usage 记录 cache read/write tokens |

官方 Anthropic 端点要求 thinking signature，百炼的行为不同，因此这个差异属于 provider 配置，不能硬编码进 loop。

</details>

## 当前边界

第一阶段刻意不做：持久化、沙箱、审批、MCP、子 agent、steering 和上下文压缩。它们会在核心抽象稳定后逐步加入。

当前已知限制：

- `maxTurns` 耗尽与模型输出被截断目前都使用 `stopReason: "length"`。
- 多个工具调用按顺序执行；以后并行化时仍需保持结果顺序稳定。

## 发布

版本号变更推送到 `main` 后，GitHub Actions 会自动完成：

```text
typecheck + selftest + build
        ↓
GitHub Release · ti_X.Y.Z.tar.gz
        ↓
SeSiTing/homebrew-tap · Formula/ti.rb
```

首次发布完成后，安装命令将是：

```bash
brew install SeSiTing/tap/ti
```

`ti` 不发布到 npm。仓库名使用 `ti-agent` 表达项目类型，用户侧产品名、Formula 和启动命令统一为 `ti`。

## License

[MIT](https://opensource.org/license/mit) © SeSiTing
