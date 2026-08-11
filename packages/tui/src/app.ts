/**
 * TUI 主循环。
 *
 * 契约（和 CLI 前端对齐，改这里之前先读 packages/tui/README.md）：
 * - 签名 runTui(context, provider) => Promise<number>，返回进程退出码
 * - 退出码 0 正常 / 1 error / 130 中断
 * - 只消费 core 公开的 LoopEvent，不向 core 索要新事件
 *
 * 和 CLI 的分工：argv、config、systemPrompt、provider 组装全部留在
 * packages/cli，这里只接收装配好的 Context 和 ModelProvider。
 */

import {
  builtinTools,
  runLoop,
  userMessage,
  type Context,
  type LoopEvent,
  type ModelProvider,
} from "@sesiting/ti-agent-core";

import { Editor } from "./editor.js";
import { decodeKeys, type Key } from "./keys.js";
import { createScreen, line, styles, type Line } from "./screen.js";
import { openTerminal } from "./terminal.js";
import { wrap } from "./width.js";

interface Block {
  text: string;
  style?: (s: string) => string;
  /** 换行结果缓存 —— 流式输出时每个 delta 都会触发重排，不缓存就是 O(全文) */
  cache?: { width: number; rows: string[] };
}

const PROMPT = "› ";

export async function runTui(
  context: Context,
  provider: ModelProvider,
  /** `ti --tui <prompt>`：进界面后立刻跑第一轮，之后照常交互 */
  initialPrompt?: string,
): Promise<number> {
  const term = openTerminal();
  const screen = createScreen(term);
  const editor = new Editor();

  const blocks: Block[] = [];
  const history: string[] = [];
  let historyIndex = 0;

  let scrollBack = 0; // 距底部的行数，0 = 跟随底部
  let running = false;
  let controller: AbortController | undefined;
  let status = "Ctrl-D 退出 · Alt-Enter 换行";
  let exitCode = 0;
  let exiting = false;

  let pendingInput: ((value: string | null) => void) | undefined;

  // ---------- 内容 ----------

  const push = (text: string, style?: (s: string) => string): Block => {
    const block: Block = { text, style };
    blocks.push(block);
    return block;
  };

  const blockRows = (block: Block, width: number): string[] => {
    if (block.cache && block.cache.width === width) return block.cache.rows;
    const rows = wrap(block.text, width);
    block.cache = { width, rows };
    return rows;
  };

  // ---------- 渲染 ----------

  const draw = () => {
    const { rows: termRows, cols } = term.size();
    const contentWidth = Math.max(1, cols);

    const ev = editor.view(Math.max(1, cols - PROMPT.length));
    const editorHeight = Math.min(Math.max(ev.rows.length, 1), 8);
    const transcriptHeight = Math.max(1, termRows - editorHeight - 1);

    // 抄本：把所有 block 摊平成行，再按 scrollBack 取一个窗口。
    // 骨架阶段每帧摊平全部 block；行数上万时要换成增量维护的行数组。
    const all: Line[] = [];
    for (const block of blocks) {
      for (const row of blockRows(block, contentWidth)) {
        all.push(line(row, block.style));
      }
    }

    const maxScroll = Math.max(0, all.length - transcriptHeight);
    if (scrollBack > maxScroll) scrollBack = maxScroll;
    const end = all.length - scrollBack;
    const start = Math.max(0, end - transcriptHeight);
    const window = all.slice(start, end);

    const frame: Line[] = [];
    // 内容不足时把抄本压在底部，让新输出贴着编辑器出现，而不是悬在屏幕顶端。
    for (let i = window.length; i < transcriptHeight; i += 1) frame.push(line(""));
    frame.push(...window);

    const scrollHint = scrollBack > 0 ? ` · ↑${scrollBack} 行（PageDown 回底部）` : "";
    frame.push(line(`  ${status}${scrollHint}`, styles.dim));

    for (let i = 0; i < editorHeight; i += 1) {
      const prefix = i === 0 ? PROMPT : "  ";
      frame.push(line(prefix + (ev.rows[i] ?? "")));
    }

    const cursorRow = transcriptHeight + 1 + Math.min(ev.cursor.row, editorHeight - 1);
    const cursorCol = PROMPT.length + ev.cursor.col;
    screen.render(frame, running ? undefined : { row: cursorRow, col: cursorCol });
  };

  // ---------- 事件 ----------

  let streaming: Block | undefined;

  const onEvent = (event: LoopEvent): void => {
    switch (event.type) {
      case "turnStart":
        streaming = undefined;
        status = `第 ${event.turn} 轮 · Ctrl-C 中断`;
        break;
      case "textStart":
        streaming = push("", undefined);
        break;
      case "textDelta":
        if (!streaming) streaming = push("", undefined);
        streaming.text += event.text;
        streaming.cache = undefined;
        break;
      case "textEnd":
        streaming = undefined;
        break;
      case "assistant": {
        // 已经流出来过就不重复渲染；只有出错或端点不流式时才补一条。
        if (streaming === undefined && event.message.stopReason !== "error") break;
        const text = event.message.content
          .filter((p) => p.type === "text" && p.text.trim())
          .map((p) => (p.type === "text" ? p.text : ""))
          .join("\n");
        if (text) {
          push(text, event.message.stopReason === "error" ? styles.red : undefined);
        }
        break;
      }
      case "toolStart": {
        const args = JSON.stringify(event.arguments);
        const short = args.length > 160 ? `${args.slice(0, 160)}…` : args;
        push(`  ⚙ ${event.name} ${short}`, styles.dim);
        break;
      }
      case "toolEnd":
        if (event.result.isError) {
          push(`  ✗ ${event.result.text.split("\n")[0] ?? ""}`, styles.red);
        }
        break;
      case "done": {
        const { inputTokens, outputTokens } = event.usage;
        const tokens =
          inputTokens + outputTokens > 0
            ? ` · ${inputTokens} in / ${outputTokens} out`
            : "";
        const reason = event.reason === "stop" ? "" : ` (${event.reason})`;
        push(`— ${event.turns} turns${reason}${tokens}`, styles.dim);
        break;
      }
    }
    draw();
  };

  // ---------- 输入 ----------

  const submit = () => {
    const value = editor.value().trim();
    if (!value) return;
    editor.clear();
    history.push(value);
    historyIndex = history.length;
    pendingInput?.(value);
    pendingInput = undefined;
  };

  const quit = (code: number) => {
    exiting = true;
    exitCode = code;
    pendingInput?.(null);
    pendingInput = undefined;
  };

  const onKey = (key: Key) => {
    // 运行中只放行中断和滚动 —— steering（运行中继续输入）是 README 里
    // 明确列出的当前边界之外的功能，不在骨架里偷偷实现一半。
    if (running) {
      switch (key.type) {
        case "ctrlC":
          if (controller && !controller.signal.aborted) {
            status = "中断中… 再按一次强制退出";
            controller.abort();
          } else {
            term.restore();
            process.exit(130);
          }
          break;
        case "pageUp":
          scrollBack += 5;
          break;
        case "pageDown":
          scrollBack = Math.max(0, scrollBack - 5);
          break;
      }
      draw();
      return;
    }

    switch (key.type) {
      case "char":
        editor.insert(key.text);
        break;
      case "enter":
        submit();
        break;
      case "newline":
        editor.newline();
        break;
      case "backspace":
        editor.backspace();
        break;
      case "delete":
        editor.deleteForward();
        break;
      case "left":
        editor.left();
        break;
      case "right":
        editor.right();
        break;
      case "home":
        editor.lineStart();
        break;
      case "end":
        editor.lineEnd();
        break;
      case "up":
        // 多行输入里先在行间移动，到顶了才翻历史 —— 否则多行编辑没法用。
        if (!editor.up() && historyIndex > 0) {
          historyIndex -= 1;
          editor.clear();
          editor.insert(history[historyIndex] ?? "");
        }
        break;
      case "down":
        if (!editor.down() && historyIndex < history.length) {
          historyIndex += 1;
          editor.clear();
          if (historyIndex < history.length) editor.insert(history[historyIndex] ?? "");
        }
        break;
      case "ctrlU":
        editor.killToLineStart();
        break;
      case "ctrlW":
        editor.deleteWordBefore();
        break;
      case "pageUp":
        scrollBack += 5;
        break;
      case "pageDown":
        scrollBack = Math.max(0, scrollBack - 5);
        break;
      case "ctrlC":
        if (editor.isEmpty()) quit(130);
        else editor.clear();
        break;
      case "ctrlD":
        if (editor.isEmpty()) quit(0);
        break;
    }
    draw();
  };

  term.onKey((chunk) => {
    for (const key of decodeKeys(chunk)) onKey(key);
  });

  term.onResize(() => {
    screen.invalidate();
    draw();
  });

  let seeded = initialPrompt;

  const readInput = (): Promise<string | null> => {
    if (seeded !== undefined) {
      const value = seeded;
      seeded = undefined;
      history.push(value);
      historyIndex = history.length;
      return Promise.resolve(value);
    }
    return new Promise((resolve) => {
      if (exiting) return resolve(null);
      pendingInput = resolve;
    });
  };

  // ---------- 主循环 ----------

  try {
    push(`ti · ${provider.name}`, styles.cyan);
    push("");
    draw();

    while (!exiting) {
      const input = await readInput();
      if (input === null) break;

      push(`${PROMPT}${input}`, styles.cyan);
      context.messages.push(userMessage(input));

      running = true;
      controller = new AbortController();
      draw();

      const result = await runLoop(context, {
        provider,
        tools: builtinTools,
        signal: controller.signal,
        onEvent,
      });

      running = false;
      controller = undefined;
      if (result.stopReason === "aborted") {
        push("turn aborted; conversation preserved", styles.yellow);
      }
      status = "Ctrl-D 退出 · Alt-Enter 换行";
      scrollBack = 0;
      draw();
    }
  } finally {
    controller?.abort();
    term.restore();
  }

  return exitCode;
}
