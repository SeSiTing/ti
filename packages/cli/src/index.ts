import {
  anthropicMessages,
  builtinTools,
  runLoop,
  userMessage,
  type Context,
  type LoopEvent,
} from "ti-agent-core";
import { createRequire } from "node:module";

// 版本号的唯一真源是 package.json —— npm publish 认它，别处再抄一份必然不同步。
// 相对路径在三种运行形态下都成立：tsx 跑 src/、node 跑 dist/、npm 装完跑 dist/。
const VERSION = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;

const USAGE = `ti · 极简 coding agent

用法
  ti <prompt>       把 prompt 交给 agent，跑完退出
  ti --version      打印版本
  ti --help         打印本帮助

环境变量
  TI_API_KEY        API key（回退 BAILIAN_API_KEY / DASHSCOPE_API_KEY / ANTHROPIC_API_KEY）
  TI_BASE_URL       端点（回退 BAILIAN_BASE_URL，默认百炼）
  TI_MODEL          模型（回退 BAILIAN_MODEL，默认 qwen3.7-max）`;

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
  const apiKey =
    process.env.TI_API_KEY ??
    process.env.BAILIAN_API_KEY ??
    process.env.DASHSCOPE_API_KEY ??
    process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    console.error(
      "missing api key: set TI_API_KEY (or BAILIAN_API_KEY / DASHSCOPE_API_KEY / ANTHROPIC_API_KEY)",
    );
    process.exit(1);
  }

  return {
    apiKey,
    baseUrl:
      process.env.TI_BASE_URL ??
      process.env.BAILIAN_BASE_URL ??
      "https://dashscope.aliyuncs.com/apps/anthropic",
    model: process.env.TI_MODEL ?? process.env.BAILIAN_MODEL ?? "qwen3.7-max",
  };
}

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

function render(event: LoopEvent): void {
  switch (event.type) {
    case "assistant": {
      const parts = event.message.content;
      for (const part of parts) {
        if (part.type === "text" && part.text.trim()) {
          console.log(part.text);
        }
      }
      break;
    }
    case "toolStart": {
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
      const usage = event.reason === "stop" ? "" : ` (${event.reason})`;
      console.log(dim(`\n— ${event.turns} turns${usage}`));
      break;
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(VERSION);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return;
  }

  const prompt = argv.join(" ").trim();
  if (!prompt) {
    console.error(USAGE);
    process.exit(1);
  }

  const config = loadConfig();
  const provider = anthropicMessages({
    ...config,
    // 百炼返回的 thinking 不带 signature，但接受无签名回传。
    // 换成官方 Anthropic 端点时要关掉。见 scripts/probe.ts 的 [4] 项。
    allowUnsignedThinking: true,
  });

  const controller = new AbortController();
  let interrupted = false;
  process.on("SIGINT", () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    console.log(dim("\n^C — aborting, press again to force quit"));
    controller.abort();
  });

  const context: Context = {
    systemPrompt: SYSTEM_PROMPT,
    messages: [userMessage(prompt)],
  };

  console.log(cyan(`ti · ${config.model}\n`));

  const result = await runLoop(context, {
    provider,
    tools: builtinTools,
    signal: controller.signal,
    onEvent: render,
  });

  // 130 = 128 + SIGINT，Ctrl-C 的惯例退出码。脚本里 `ti ... || echo failed`
  // 要能分清"出错了"和"我自己按了 Ctrl-C"。
  if (result.stopReason === "aborted") process.exit(130);
  process.exit(result.stopReason === "error" ? 1 : 0);
}

main().catch((err) => {
  console.error(red(err instanceof Error ? err.stack ?? err.message : String(err)));
  process.exit(1);
});
