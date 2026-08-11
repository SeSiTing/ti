# CLI 前端改造清单

## 目的

在**不进 alt screen**的前提下，把 `packages/cli` 的行式交互补到可用。

现在的痛点不是"没有全屏"，是输入太弱、流式输出和 prompt 会打架。这两件事在主屏
模式下就能解决。全屏那条线走 `packages/tui`，两条线并行，互不阻塞。

行数估计约 300～500 行，零新增依赖。

## 边界

- 只动 `packages/cli/src/index.ts`（必要时在 `packages/cli/src/` 下拆文件）
- **不动 `packages/core`**。和 TUI 那边同一条纪律：缺什么先在前端自己补，
  攒够一批再单独提一次 core 的改动
- 不动 `packages/tui`。两边唯一的交集是 `main()` 里的 `--tui` 分支
- 主屏模式做不到的事（粘性底栏、独立滚动区、鼠标命中）不要试，那是 TUI 的活

---

## 1. 多行输入

**现状：** [index.ts:211](packages/cli/src/index.ts:211) 用裸 `readline`，一行一提交。
贴一段多行代码或写长 prompt 都做不到。

**做法：** 不要为了多行去手写 raw mode —— 那等于在 CLI 里重造一个 TUI。用
readline 的续行约定即可：

- 行尾 `\` 表示续行，累积到 buffer，直到某行不以 `\` 结尾才提交
- 续行时 `rl.setPrompt()` 换成缩进提示符（比如 `  `），视觉上和首行区分
- `Ctrl-C` 在有累积 buffer 时清空 buffer 而不是退出（和 TUI 侧行为对齐）

**验收：** 粘贴一段三行 shell 脚本，三行都进同一条 user message。

## 2. 历史持久化

**现状：** readline 的 history 只在进程内。退出即失。

**做法：**

- 存 `~/.ti/history`，一行一条（含 `\n` 的条目用 JSON 转义，别用裸换行 ——
  否则多行输入会把历史文件切碎）
- 启动时读入，`createInterface({ history })` 直接喂给 readline
- 上限 1000 条，超出丢最旧的
- 写入用追加而不是全量重写；进程被 kill 也不会丢整个文件
- 目录不存在就建；**读失败一律降级为空历史，不要因为历史文件坏了就起不来**

**验收：** 退出重进，↑ 能翻到上次的输入。

## 3. 底部状态行

**现状：** [index.ts:160](packages/cli/src/index.ts:160) 的 `done` 分支只在一轮结束后
打一行 usage。跑的过程中屏幕上什么都没有，长工具调用时看着像卡死了。

**做法：** 用单行原地刷新（`\r\x1b[2K` + 重写），不要用多行 —— 主屏模式下多行
原地刷新会和终端自身的滚动打架。

- 内容：`⠋ 第 N 轮 · 12.3s · 1.2k in / 340 out · Ctrl-C 中断`
- 计时器 100ms 一跳，用 `setInterval`，**turn 结束和 abort 都要 `clearInterval`**
- 非 TTY 时整个状态行不输出（[index.ts:72](packages/cli/src/index.ts:72) 已有
  `colorEnabled` 的判断，把 TTY 检查抽出来复用）
- 和 [index.ts:89](packages/cli/src/index.ts:89) 现有的 `clearWaiting()` 合并 ——
  别搞出两套"擦掉临时行"的机制

**验收：** 跑一个 `bash sleep 5`，状态行秒数在动，结束后一行不留。

## 4. 工具调用的折叠渲染

**现状：** [index.ts:145](packages/cli/src/index.ts:145) 把入参 JSON 截断到 120 字符
糊成一行；[index.ts:153](packages/cli/src/index.ts:153) 的 `toolEnd` 只在出错时打
一行。成功的工具调用完全看不到结果，`write_file` 写了什么无从得知。

**做法：**

- 按工具定制单行摘要，而不是通用的 JSON 截断：
  - `read_file` → `⚙ read package.json`
  - `write_file` → `⚙ write README.md (+42 行)`
  - `bash` → `⚙ $ npm run build`
- `toolEnd` 成功时也打一行：`✓ 1.2s · 输出 84 行`
- 输出内容默认折叠，只显示前 3 行 + `… 还有 N 行`
- 错误时展开前 10 行（现在只有 1 行，排查不够）

**验收：** 一轮里连着三个工具调用，屏幕上是三组紧凑的两行，不是三坨 JSON。

## 5. 斜杠命令

**现状：** [index.ts:252](packages/cli/src/index.ts:252) 只认 `/exit` 和 `/quit`，
硬编码在循环里。

**做法：** 抽一张 `Record<string, (args: string) => void | Promise<void>>` 表：

- `/clear` 清空 `context.messages`（保留 systemPrompt）
- `/context` 打印当前消息条数与估算 token
- `/retry` 弹掉最后一条 assistant 消息重跑
- `/help` 从表本身生成，别再手写一份
- 未知命令提示而不是当成 prompt 发给模型

**注意：** 命令表将来 TUI 也要用。**但现在不要抽公共包** —— 等 TUI 真的需要时
再抽，那时才知道正确的接口形状。先接受这一份重复。

---

## 不做

| 项 | 理由 |
|---|---|
| 语法高亮 / markdown 渲染 | 主屏模式下值得做，但属于渲染增强，排在交互可用性后面 |
| 自动补全（文件路径、命令） | readline 的 completer 能做，但要先有命令表 |
| steering（运行中继续输入） | README 明确列在当前边界之外，两个前端都不做 |
| 抽公共包给 CLI/TUI 共享 | 见上，等第二个真实用例 |

## 版本策略提醒

AGENTS.md 要求每个 commit patch +1、四个 manifest 同步，CI 会拒绝跳号和重号。
CLI 和 TUI 两条线并行时这必然冲突，且 rebase 后每个 commit 都要重跑
`npm run version:patch`。

建议改成：功能分支上不跑 `version:patch`，合并到 `main` 时统一补一个版本 commit，
CI 只对 `main` 校验版本策略。这条改动本身要先落，否则并行开发第一天就会卡住。
