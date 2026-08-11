# TUI frontend

`ti --tui` 的全屏终端前端。零运行时依赖，不引入 React/Ink 一类的框架。

## 与 CLI 的边界

`packages/cli` 是唯一入口：argv 解析、配置加载、`SYSTEM_PROMPT`、provider 组装
全部在那边完成，本包只接收装配好的对象。这样 config 和 system prompt 在整个仓库
里只有一份，两个前端不会各自演化出一套。

依赖方向是 `cli → tui → core`。（codex 的 `codex-cli` crate 依赖 `codex-tui`，
同样的分法。）

## 契约

改动本包前先读这三条，它们是两个前端并行开发不打架的前提：

1. **签名固定为** `runTui(context, provider, initialPrompt?) => Promise<number>`，
   返回值是进程退出码，与 CLI 的 `runInteractive` 对齐。
2. **退出码** `0` 正常 / `1` error / `130` 中断。两个前端必须一致。
3. **只消费 core 已有的 `LoopEvent`，不向 core 索要新事件。** 这是唯一会让 TUI
   开发阻塞 CLI 开发的路径。缺什么先在本包内自己补（比如自己计时），攒够一批
   再单独提一次 core 的改动。

## 模块

| 文件 | 职责 |
|---|---|
| `app.ts` | 主循环：事件 → 抄本、按键分发、中断语义 |
| `screen.ts` | 行级差分渲染，只重画变化的行 |
| `terminal.ts` | raw mode、alt screen、**状态恢复** |
| `editor.ts` | 多行输入缓冲，按 code point 存 |
| `keys.ts` | 按键解码（raw mode 下 Ctrl-C 只是字节 `0x03`） |
| `width.ts` | 显示宽度与换行（CJK 双宽、组合符号零宽） |

`terminal.ts` 的 `restore()` 是这里最不能出错的东西：进了 alt screen、关了回显、
隐了光标之后，任何一条没走到 `restore()` 的退出路径都会把用户的终端留在不可用
状态。它必须幂等，且挂在 `exit` / `SIGTERM` / `SIGHUP` / `uncaughtException` 上。

## 已实现

流式渲染、工具调用显示、多行输入（Alt-Enter 换行）、历史（↑↓，到边界才翻）、
滚动（PageUp/PageDown）、Ctrl-C 两段式中断、resize、终端恢复。

## 尚未实现

- 单元格级差分。当前是行级，且抄本贴底渲染 —— 新增一行会让可见区整体上移，
  于是整屏都算“变化”。要真正省下重绘，得改成抄本增量维护 + 滚动区（`\x1b[r`）。
- 行内多色。`Line` 现在是整行一种 style，需要行内多色时改成分段 `Line`，
  排版逻辑不用变。
- markdown 渲染、语法高亮、鼠标、bracketed paste、跨 chunk 的转义序列缓冲。
- steering（运行中继续输入）。这是 README 里明确列出的当前边界之外的功能，
  不在这里偷偷实现一半 —— 运行中只放行中断和滚动。

## 版本

CLI、TUI、Core 版本锁步。每个 commit 在仓库根跑一次 `npm run version:patch`。
