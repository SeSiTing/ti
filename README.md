# ti

## 安装方式

`ti` 目前还没发布到 npm / Homebrew；当前推荐从源码安装。

要求：Node.js 20 或更高版本。

```bash
git clone git@github.com:SeSiTing/ti-agent.git
cd ti-agent
npm install
npm run build
cd packages/cli && npm link
```

完成后直接运行 `ti`，进入交互式多轮对话：

```bash
ti
```

```text
ti · qwen3.7-max

> 读一下 package.json，告诉我依赖有哪些
...
> 根据刚才的结果，更新 README
...
> /exit
```

同一次交互中的消息、工具调用和结果会保留在上下文里，因此可以继续追问。输入 `/exit`、`/quit` 或按 `Ctrl-D` 退出。

需要执行一次后退出时，直接把 prompt 放在命令后：

```bash
ti "读一下 package.json，告诉我依赖有哪些"
```

如果只想在仓库里临时跑一次，不需要 `npm link`：

```bash
npm run ti
npm run ti -- "读一下 package.json，告诉我依赖有哪些"
```

运行前配置模型环境变量。`BAILIAN_*` 可以直接用，`TI_*` 优先级更高：

| 变量 | 回退顺序 |
|---|---|
| key | `TI_API_KEY` → `BAILIAN_API_KEY` → `DASHSCOPE_API_KEY` → `ANTHROPIC_API_KEY` |
| base url | `TI_BASE_URL` → `BAILIAN_BASE_URL` → 百炼默认 |
| model | `TI_MODEL` → `BAILIAN_MODEL` → `qwen3.7-max` |

发布到 npm / Homebrew 之后，安装入口会是：

```bash
npm install -g @sesiting/ti
brew install SeSiTing/tap/ti
```

`ti` 是一个自研的 agent runtime。第一版是能跑通的最小骨架：一个 loop、三个工具、一个 provider。

## 一分钟理解

```mermaid
flowchart TB
    cli["packages/cli<br/><small>组装 context · 渲染事件</small>"]
    loop["loop.ts<br/><small>唯一的控制流</small><br/><small>不碰 HTTP 与文件系统</small>"]
    provider["ModelProvider<br/><small>承担全部 wire 差异</small>"]
    tools["Tool[]<br/><small>read / write / bash</small>"]
    endpoint(["百炼 / anthropic"])
    world(["文件系统 / 子进程"])
    result["LoopResult<br/><small>context 完整可续跑</small>"]

    cli -->|runLoop| loop
    loop <-->|"ModelRequest / AssistantMessage"| provider
    loop <-->|"toolCall / ToolResult"| tools
    provider --> endpoint
    tools --> world
    loop -->|没有 toolCall 时| result
```

整个设计只为回答两个问题：

- **换一个模型端点要动多少代码？** 只改 `providers/`，`loop.ts` 一行不动。
- **加一个工具要动多少代码？** 往 `builtinTools` 数组塞一个对象，`loop.ts` 一行不动。

`loop.ts` 里不出现 `fetch`，也不出现 `fs`。它只认识 `ModelProvider` 和 `Tool` 两个接口。这条边界一旦破了，后面加流式、加沙箱、加子 agent 都会变成到处改。

## 三条从第一天定死的纪律

**1. `StopReason` 五值是 loop 的退出契约** —— `stop` / `length` / `toolUse` / `error` / `aborted`。新增值必须检查 `loop.ts` 的所有分支。

**2. `toolResult` 是独立 role，不是 user message 的 content block。**

Anthropic 协议要求一批并行工具的结果折叠进同一条 `user` 消息。跟着协议建模最省事，但那样内部数据结构就被某一家 provider 绑架了 —— 换 OpenAI 格式时（每个结果是独立的 `tool` role）又要反着拆一遍。

所以内部一个工具结果就是一条消息，折叠只发生在 `providers/anthropic-messages.ts` 的 `toWireMessages()` 里。这是第一版唯一一处刻意的不对称，`selftest` 专门盯着它。

**3. `raw?: unknown` 逃生舱从第一版就留** —— provider 特有的字段走 `raw`，不进核心类型。这是防止 provider 细节渗透进 loop 的唯一闸门。

包边界：`packages/cli`（`@sesiting/ti`）只从 `packages/core`（`@sesiting/ti-agent-core`）的公开导出 import，不深入 `src/` 内部文件。

## 结构

```
packages/core/src/
  types.ts                      # Message / Content / Event / Tool
  loop.ts                       # agent loop + AbortSignal
  tools.ts                      # read_file / write_file / bash
  providers/anthropic-messages.ts
  index.ts                      # 包边界，唯一对外入口
packages/cli/src/index.ts       # CLI 入口
packages/cli/tsup.config.ts     # 打包成单文件 dist/index.js
scripts/selftest.ts             # 48 项自测，不碰真实 API
scripts/probe.ts                # 探测端点能力
```

## 打包

打包成可分发的单文件（纯 Node.js 执行，零运行时依赖）：

```bash
npm run build
```

产物是 `packages/cli/dist/index.js`，17.8 KB，`core` 直接 bundle 进去。装到 PATH 上之后命令就是 `ti`：

```bash
cd packages/cli && npm link
```

## 发布

推送 `packages/cli/package.json` 的版本号变更到 `main` 后，GitHub Actions 会自动：

1. 执行 typecheck、selftest 和 build。
2. 发布 `@sesiting/ti` 到 npm。
3. 生成并提交 `SeSiTing/homebrew-tap` 的 `Formula/ti.rb`。
4. 创建对应的 `vX.Y.Z` tag。

仓库 Actions 需要一次性配置 `NPM_TOKEN` 和 `HOMEBREW_TAP_TOKEN` 两个 secret。

发布 patch 版本：

```bash
npm version patch --workspace=@sesiting/ti --no-git-tag-version
git add packages/cli/package.json package-lock.json
VERSION=$(node -p "require('./packages/cli/package.json').version")
git commit -m "chore: release ti $VERSION"
git push origin main
```

发布成功后，用户安装：

```bash
brew install SeSiTing/tap/ti
```

npm 包用 scope 消除重名：`@sesiting/ti`。用户侧的产品名、formula 名和命令名统一为 `ti`；GitHub 仓库名用 `ti-agent` 明确表达项目类型。

走自建 tap 而不是 homebrew-core，是因为 core 有 [notability 门槛](https://github.com/Homebrew/brew/blob/master/docs/Package-Acceptance-Policy.md)（75 stars 或 30 forks/watchers，自荐还要翻三倍），自建 tap 零要求。

## 改完 loop 先跑这个

```bash
npm run selftest
```

48 项，零依赖，不消耗 token。覆盖的都是"改坏了不会立刻发现"的地方：多轮上下文是否连续、中断时 toolResult 是否配平、wire 折叠是否越界、错误如何变成 stopReason。happy path 反而测得最少 —— 它一坏就看得见。

## 探测端点

```bash
npm run probe
```

百炼的 Anthropic 兼容层是 DashScope 原生接口的子集，换端点或换模型后先跑一次。

**2026-07-27 对 `qwen3.7-max` 的实测结果：**

| 能力 | 结论 | 对代码的影响 |
|---|---|---|
| 并行 `tool_use` | ✅ 一次返回多个 | loop 的批量执行路径是活的，不是摆设 |
| `thinking` block | ⚠️ 返回，但**不带 signature** | 见下 |
| 无签名 thinking 回传 | ✅ 端点接受 | `allowUnsignedThinking: true` |
| `cache_control` | ✅ 真实命中（`cache_read_input_tokens` 有值） | 长 system prompt 可以走缓存 |

thinking 那两项是连着看的。官方 Anthropic 端点**强制要求**签名，缺失直接报错；百炼返回的就不带签名，但接受无签名回传 —— 两边行为相反，所以这不能硬编码，只能是 adapter 的一个开关（`AnthropicMessagesOptions.allowUnsignedThinking`）。默认 `false` 走官方语义，CLI 针对百炼开为 `true`。

关掉这个开关会发生什么：思考内容降级成 `text` 发回去，模型会把自己的思考当成说过的话。不报错，但行为会慢慢变怪 —— 这正是"不测就会花几天以为是自己 loop 写错了"的那类问题。

## 第一版不做

流式、持久化、沙箱、审批、MCP、子 agent、steering、上下文压缩。这些都需要先有一个稳定的 Turn 层作为地基，加早了会把接口定歪。

已知会先撞上的两个限制：

- `maxTurns` 耗尽时复用了 `stopReason: "length"`，和"模型输出被 max_tokens 截断"撞语义。调用方分不出是哪种。等真的需要区分时再拆。
- 工具串行执行。并行化时注意 `toolResult` 的 push 顺序必须与 `toolCall` 顺序一致，否则 adapter 的折叠会错位。
