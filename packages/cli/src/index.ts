import {
  anthropicMessages,
  builtinTools,
  runLoop,
  userMessage,
  type Context,
  type LoopEvent,
  type ModelProvider,
} from "@sesiting/ti-agent-core";
import { runTui } from "@sesiting/ti-agent-tui";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { CliUsageError, formatHelp, parseArgs } from "./args.js";

// 版本号的唯一真源是 package.json —— CLI 和发布 workflow 都从这里读。
// 相对路径在三种运行形态下都成立：tsx 跑 src/、node 跑 dist/、npm 装完跑 dist/。
const VERSION = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

const SYSTEM_PROMPT = `You are ti, a coding agent running in the user's terminal.

Working directory: ${process.cwd()}

Use the provided tools to inspect and modify files. Prefer reading a file before
editing it. Keep responses short — the user is reading them in a terminal.`;

interface Config {
  baseUrl: string;
  apiKey: string;
  model: string;
}

function loadConfig(): Config {
  const values = {
    TI_API_KEY: process.env.TI_API_KEY?.trim(),
    TI_BASE_URL: process.env.TI_BASE_URL?.trim(),
    TI_MODEL: process.env.TI_MODEL?.trim(),
  };
  const missing = Object.entries(values)
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    console.error(`missing required environment variables: ${missing.join(", ")}`);
    process.exit(1);
  }

  return {
    apiKey: values.TI_API_KEY!,
    baseUrl: values.TI_BASE_URL!,
    model: values.TI_MODEL!,
  };
}

const colorEnabled = Boolean(
  process.stdout.isTTY && !("NO_COLOR" in process.env),
);
const color = (code: number, s: string) =>
  colorEnabled ? `\x1b[${code}m${s}\x1b[0m` : s;
const dim = (s: string) => color(2, s);
const cyan = (s: string) => color(36, s);
const green = (s: string) => color(32, s);
const red = (s: string) => color(31, s);
const userPrompt = colorEnabled ? "\x1b[36m› " : "› ";
const resetColor = colorEnabled ? "\x1b[0m" : "";

function createRenderer(): (event: LoopEvent) => void {
  let streamedText = false;
  let streamLineOpen = false;
  let waiting = false;

  const clearWaiting = () => {
    if (!waiting) return;
    process.stdout.write("\r\x1b[2K");
    waiting = false;
  };

  const closeStreamLine = () => {
    if (!streamLineOpen) return;
    process.stdout.write("\n");
    streamLineOpen = false;
  };

  const startStreamLine = () => {
    clearWaiting();
    process.stdout.write(`${green("●")} `);
    streamedText = true;
    streamLineOpen = true;
  };

  return (event: LoopEvent): void => {
    switch (event.type) {
      case "turnStart": {
        streamedText = false;
        streamLineOpen = false;
        if (process.stdout.isTTY) {
          process.stdout.write(dim("  … waiting"));
          waiting = true;
        }
        break;
      }
      case "textStart":
        startStreamLine();
        break;
      case "textDelta":
        if (!streamLineOpen) startStreamLine();
        process.stdout.write(event.text);
        break;
      case "textEnd":
        closeStreamLine();
        break;
      case "assistant": {
        clearWaiting();
        closeStreamLine();
        if (streamedText && event.message.stopReason !== "error") break;
        const text = event.message.content
          .filter((part) => part.type === "text" && part.text.trim())
          .map((part) => part.type === "text" ? part.text : "")
          .join("\n");
        if (text) {
          const marker = event.message.stopReason === "error"
            ? red("●")
            : green("●");
          console.log(`${marker} ${text}`);
        }
        break;
      }
      case "toolStart": {
        clearWaiting();
        closeStreamLine();
        const preview = JSON.stringify(event.arguments);
        const short = preview.length > 120 ? `${preview.slice(0, 120)}…` : preview;
        console.log(dim(`  ⚙ ${event.name} ${short}`));
        break;
      }
      case "toolEnd": {
        if (event.result.isError) {
          const firstLine = event.result.text.split("\n")[0] ?? "";
          console.log(red(`  ✗ ${firstLine}`));
        }
        break;
      }
      case "done": {
        clearWaiting();
        closeStreamLine();
        const reason = event.reason === "stop" ? "" : ` (${event.reason})`;
        const { inputTokens, outputTokens } = event.usage;
        // 端点不报 usage 时全是 0，那就别占一行位置。
        const tokens =
          inputTokens + outputTokens > 0
            ? ` · ${inputTokens} in / ${outputTokens} out`
            : "";
        console.log(dim(`\n— ${event.turns} turns${reason}${tokens}`));
        break;
      }
    }
  };
}

const render = createRenderer();

async function runOneShot(
  context: Context,
  provider: ModelProvider,
): Promise<number> {
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log(dim("\n^C — aborting, press again to force quit"));
    controller.abort();
  };
  process.on("SIGINT", onSigint);

  try {
    const result = await runLoop(context, {
      provider,
      tools: builtinTools,
      signal: controller.signal,
      onEvent: render,
    });
    if (result.stopReason === "aborted") return 130;
    return result.stopReason === "error" ? 1 : 0;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function runInteractive(
  context: Context,
  provider: ModelProvider,
): Promise<number> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY,
  });
  let activeController: AbortController | undefined;
  let exitCode = 0;
  let inputClosed = false;

  rl.on("close", () => {
    inputClosed = true;
  });

  rl.on("SIGINT", () => {
    if (!activeController) {
      exitCode = 130;
      console.log(dim("\n^C"));
      rl.close();
      return;
    }
    if (activeController.signal.aborted) {
      exitCode = 130;
      rl.close();
      return;
    }
    console.log(dim("\n^C — aborting, press again to exit"));
    activeController.abort();
  });

  console.log(dim("输入 /exit 或 Ctrl-D 退出\n"));
  rl.setPrompt(userPrompt);
  rl.prompt();

  try {
    for await (const line of rl) {
      process.stdout.write(resetColor);
      const prompt = line.trim();
      if (!prompt) {
        if (!inputClosed) rl.prompt();
        continue;
      }
      if (prompt === "/exit" || prompt === "/quit") break;

      context.messages.push(userMessage(prompt));
      activeController = new AbortController();
      const result = await runLoop(context, {
        provider,
        tools: builtinTools,
        signal: activeController.signal,
        onEvent: render,
      });
      activeController = undefined;

      if (exitCode !== 0) break;
      if (result.stopReason === "aborted") {
        console.log(dim("turn aborted; conversation preserved"));
      }
      if (!inputClosed) rl.prompt();
    }
  } finally {
    process.stdout.write(resetColor);
    activeController?.abort();
    if (!inputClosed) rl.close();
  }

  return exitCode;
}

async function main(): Promise<number> {
  let command;
  try {
    command = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(`ti: ${err.message}\n运行 'ti --help' 查看用法。`);
      return err.exitCode;
    }
    throw err;
  }

  if (command.kind === "version") {
    console.log(VERSION);
    return 0;
  }
  if (command.kind === "help") {
    console.log(formatHelp(VERSION));
    return 0;
  }

  const prompt = command.prompt;
  const config = loadConfig();
  const provider = anthropicMessages({
    ...config,
    // 百炼返回的 thinking 不带 signature，但接受无签名回传。
    // 换成官方 Anthropic 端点时要关掉。见 scripts/probe.ts 的 [4] 项。
    allowUnsignedThinking: true,
  });

  const context: Context = {
    systemPrompt: SYSTEM_PROMPT,
    messages: [],
  };

  // TUI 自己画标题栏，别先往主屏写一行 —— 进 alt screen 后它会消失，
  // 退出时又会随主屏一起冒出来。
  if (command.tui) {
    // openTerminal 里也有这道检查（库级不变量），但那条路径抛异常、带堆栈。
    // 面向用户的提示归 CLI 管，所以在派发前先拦一次。
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("ti --tui 需要真实终端；管道或重定向下请用 ti 或 ti <prompt>");
      return 1;
    }
    return runTui(context, provider, prompt || undefined);
  }

  console.log(cyan(`ti · ${config.model}\n`));

  if (!prompt) return runInteractive(context, provider);

  console.log(`${cyan(`› ${prompt}`)}\n`);
  context.messages.push(userMessage(prompt));
  return runOneShot(context, provider);
}

main().then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (err) => {
    console.error(red(err instanceof Error ? err.stack ?? err.message : String(err)));
    process.exitCode = 1;
  },
);
