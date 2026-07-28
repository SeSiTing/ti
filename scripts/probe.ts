/**
 * 探测 Anthropic 兼容端点的实际能力。
 *
 * 百炼官方文档说明 DashScope 原生接口才是完整功能集，Anthropic 兼容层是子集。
 * 这三项任何一项不支持，都会在写 loop 时被误判成自己的 bug，所以先测掉。
 *
 *   npm run probe
 */

const BASE_URL =
  process.env.TI_BASE_URL ??
  process.env.BAILIAN_BASE_URL ??
  "https://dashscope.aliyuncs.com/apps/anthropic";
const API_KEY =
  process.env.TI_API_KEY ??
  process.env.BAILIAN_API_KEY ??
  process.env.DASHSCOPE_API_KEY ??
  process.env.ANTHROPIC_API_KEY ??
  "";
const MODEL = process.env.TI_MODEL ?? process.env.BAILIAN_MODEL ?? "qwen3.7-max";

if (!API_KEY) {
  console.error("missing api key: set TI_API_KEY or BAILIAN_API_KEY");
  process.exit(1);
}

async function call(body: Record<string, unknown>) {
  const res = await fetch(`${BASE_URL}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 2048, ...body }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 保留原始文本 */
  }
  return { ok: res.ok, status: res.status, json, text };
}

const pass = (s: string) => console.log(`\x1b[32m  ✓\x1b[0m ${s}`);
const fail = (s: string) => console.log(`\x1b[31m  ✗\x1b[0m ${s}`);
const info = (s: string) => console.log(`\x1b[2m    ${s}\x1b[0m`);

const echoTool = (name: string) => ({
  name,
  description: `Tool ${name}. Call it when asked.`,
  input_schema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
  },
});

async function probeParallelTools() {
  console.log("\n[1] 并行 tool_use");
  const r = await call({
    tools: [echoTool("alpha"), echoTool("beta")],
    messages: [
      {
        role: "user",
        content:
          'Call BOTH tools in one response: alpha with value "a", beta with value "b". Do not explain.',
      },
    ],
  });

  if (!r.ok) {
    fail(`HTTP ${r.status}`);
    info(r.text.slice(0, 300));
    return;
  }

  const blocks: any[] = r.json?.content ?? [];
  const toolUses = blocks.filter((b) => b.type === "tool_use");
  if (toolUses.length >= 2) {
    pass(`一次返回 ${toolUses.length} 个 tool_use — 支持并行`);
  } else if (toolUses.length === 1) {
    fail("只返回 1 个 tool_use — 不支持并行，loop 必须串行多轮");
  } else {
    fail("没有 tool_use — 工具调用可能不可用");
    info(JSON.stringify(blocks).slice(0, 300));
  }
  info(`stop_reason = ${r.json?.stop_reason}`);
}

async function probeThinking() {
  console.log("\n[2] thinking block");
  const r = await call({
    thinking: { type: "enabled", budget_tokens: 1024 },
    messages: [{ role: "user", content: "What is 17 * 23? Think it through." }],
  });

  if (!r.ok) {
    fail(`HTTP ${r.status} — thinking 参数被拒绝`);
    info(r.text.slice(0, 300));
    return;
  }

  const blocks: any[] = r.json?.content ?? [];
  const thinking = blocks.find((b) => b.type === "thinking");
  if (thinking) {
    pass("返回 thinking block");
    info(
      thinking.signature
        ? `带 signature（${String(thinking.signature).length} 字符），需原样回传`
        : "无 signature — 回传时要注意端点是否接受无签名思考块",
    );
  } else {
    fail("未返回 thinking block（参数被静默忽略）");
    info(`block types: ${blocks.map((b) => b.type).join(", ")}`);
  }
}

/**
 * 端点返回的 thinking 块若不带 signature，多轮对话时怎么回传？
 * 只有实测才知道该原样发回还是降级成 text —— adapter 的分支就压在这上面。
 */
async function probeThinkingRoundTrip() {
  console.log("\n[4] thinking 回传（无签名）");
  const r = await call({
    messages: [
      { role: "user", content: "What is 2+2?" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "2 plus 2 equals 4." },
          { type: "text", text: "4" },
        ],
      },
      { role: "user", content: "And 3+3?" },
    ],
  });

  if (r.ok) {
    pass("接受无签名 thinking 块 — adapter 可原样回传");
  } else {
    fail(`HTTP ${r.status} — 必须降级成 text 再回传（当前实现就是这么做的）`);
    info(r.text.slice(0, 200));
  }
}

async function probeCacheControl() {
  console.log("\n[3] cache_control");
  const filler = "The quick brown fox jumps over the lazy dog. ".repeat(200);
  const r = await call({
    system: [
      { type: "text", text: filler, cache_control: { type: "ephemeral" } },
    ],
    messages: [{ role: "user", content: "Reply with just: ok" }],
  });

  if (!r.ok) {
    fail(`HTTP ${r.status} — cache_control 被拒绝`);
    info(r.text.slice(0, 300));
    return;
  }

  const usage = r.json?.usage ?? {};
  const hasCacheFields =
    "cache_creation_input_tokens" in usage || "cache_read_input_tokens" in usage;
  if (hasCacheFields) {
    pass("usage 返回缓存字段 — 支持");
  } else {
    fail("usage 无缓存字段 — 被接受但忽略");
  }
  info(`usage = ${JSON.stringify(usage)}`);
}

async function main() {
  console.log(`\x1b[36mprobe\x1b[0m ${BASE_URL}  model=${MODEL}`);
  await probeParallelTools();
  await probeThinking();
  await probeThinkingRoundTrip();
  await probeCacheControl();
  console.log("");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
