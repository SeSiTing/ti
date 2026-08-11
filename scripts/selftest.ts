/**
 * ti 自测。零依赖、不碰真实 API、不烧 token。
 *
 * 覆盖的是"改坏了不会立刻发现"的地方：中断时的消息配对、wire 折叠、
 * 错误如何变成 stopReason。happy path 反而最不需要测 —— 它一坏就看得见。
 *
 *   npm run selftest
 */
import {
  anthropicMessages,
  builtinTools,
  runLoop,
  userMessage,
  type AssistantMessage,
  type Context,
  type LoopEvent,
  type ModelProvider,
  type ModelStreamEvent,
  type ToolCallContent,
} from "@sesiting/ti-agent-core";
import {
  CliUsageError,
  formatHelp,
  parseArgs,
} from "../packages/cli/src/args.js";

// ---------- 迷你断言 ----------

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed++;
    console.log(`\x1b[32m  ✓\x1b[0m ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`\x1b[31m  ✗\x1b[0m ${name}`);
    if (detail) console.log(`\x1b[2m      ${detail}\x1b[0m`);
  }
}

function eq(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, a === e ? undefined : `expected ${e}\n      actual   ${a}`);
}

function section(title: string): void {
  console.log(`\n\x1b[36m${title}\x1b[0m`);
}

// ---------- 测试替身 ----------

const call = (id: string, name: string, args: Record<string, unknown>): ToolCallContent => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});

/** 按脚本逐轮返回预设响应的 provider */
function scripted(...turns: AssistantMessage[]): ModelProvider {
  let i = 0;
  return {
    name: "scripted",
    async complete() {
      const turn = turns[Math.min(i, turns.length - 1)];
      i++;
      if (!turn) throw new Error("scripted provider exhausted");
      return structuredClone(turn);
    },
  };
}

const assistant = (
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "toolUse",
): AssistantMessage => ({ role: "assistant", content, stopReason });

const done = (text: string): AssistantMessage =>
  assistant([{ type: "text", text }], "stop");

function ctx(prompt = "go"): Context {
  return { systemPrompt: "test", messages: [userMessage(prompt)] };
}

const roles = (c: Context) => c.messages.map((m) => m.role).join(",");

// ---------- 1. loop 基本流转 ----------

async function testBasicFlow() {
  section("loop 基本流转");

  const result = await runLoop(ctx(), {
    provider: scripted(
      assistant([
        { type: "text", text: "读文件" },
        call("t1", "read_file", { path: "package.json" }),
        call("t2", "bash", { command: "echo hi" }),
      ]),
      done("完成"),
    ),
    tools: builtinTools,
  });

  eq("两轮结束", result.turns, 2);
  eq("stopReason=stop", result.stopReason, "stop");
  eq("finalText 取最后一条 assistant", result.finalText, "完成");
  eq(
    "并行工具产出两条独立 toolResult",
    roles(result.context),
    "user,assistant,toolResult,toolResult,assistant",
  );

  const results = result.context.messages.filter((m) => m.role === "toolResult");
  // 断言盯的是"行号前缀存在"和"读到的确实是根 package.json"。
  // 不要拿 "name" 字段当锚 —— 包改名时这条会假失败，而它跟 read_file 无关。
  check(
    "工具真的执行了（read_file 带行号）",
    results[0]?.role === "toolResult" &&
      !results[0].isError &&
      /^ {4}1\t/m.test(results[0].content[0]!.text) &&
      results[0].content[0]!.text.includes('"workspaces"'),
  );
  check(
    "bash 拿到 stdout",
    results[1]?.role === "toolResult" &&
      results[1].content[0]!.text.trim() === "hi",
  );
}

async function testMultiTurnConversation() {
  section("多轮对话上下文");

  const context: Context = { systemPrompt: "test", messages: [] };
  const requests: string[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    name: "conversation",
    async complete(request) {
      requests.push(request.messages.map((m) => m.role).join(","));
      turn++;
      return done(`reply ${turn}`);
    },
  };

  context.messages.push(userMessage("first"));
  await runLoop(context, { provider, tools: [] });
  context.messages.push(userMessage("second"));
  const result = await runLoop(context, { provider, tools: [] });

  eq("两轮共用同一个 context", roles(context), "user,assistant,user,assistant");
  eq("第二轮请求携带第一轮历史", requests, ["user", "user,assistant,user"]);
  eq("最后回答来自第二轮", result.finalText, "reply 2");
}

async function testLoopStreamingEvents() {
  section("流式文本事件");

  const events: LoopEvent[] = [];
  const provider: ModelProvider = {
    name: "streaming",
    async complete(_request, _signal, onEvent) {
      onEvent?.({ type: "textStart" });
      onEvent?.({ type: "textDelta", text: "你" });
      onEvent?.({ type: "textDelta", text: "好" });
      onEvent?.({ type: "textEnd" });
      return done("你好");
    },
  };

  const result = await runLoop(ctx(), {
    provider,
    tools: [],
    onEvent: (event) => events.push(event),
  });

  eq(
    "增量先于完整 assistant 消息",
    events.map((event) => event.type).join(","),
    "turnStart,textStart,textDelta,textDelta,textEnd,assistant,turnEnd,done",
  );
  eq("完整回复仍写入 context", result.finalText, "你好");
  eq("没有把 delta 拆成多条消息", roles(result.context), "user,assistant");
}

// ---------- 2. 中断（这是修过的 bug） ----------

async function testAbortPairsResults() {
  section("中断时 toolResult 必须配平");

  const controller = new AbortController();
  // 三个工具调用，第一个执行时就触发中断。
  const provider = scripted(
    assistant([
      call("a1", "bash", { command: "echo one" }),
      call("a2", "bash", { command: "echo two" }),
      call("a3", "bash", { command: "echo three" }),
    ]),
    done("不该走到这里"),
  );

  const result = await runLoop(ctx(), {
    provider,
    tools: builtinTools,
    signal: controller.signal,
    onEvent: (e) => {
      if (e.type === "toolEnd" && e.id === "a1") controller.abort();
    },
  });

  eq("stopReason=aborted", result.stopReason, "aborted");
  eq("只跑了一轮", result.turns, 1);

  const calls = result.context.messages
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.role === "assistant" ? m.content : [])
    .filter((c) => c.type === "toolCall");
  const results = result.context.messages.filter((m) => m.role === "toolResult");

  eq("3 个 tool_use 对应 3 个 tool_result", results.length, calls.length);
  eq(
    "id 一一配对且保序",
    results.map((m) => m.role === "toolResult" && m.toolCallId),
    ["a1", "a2", "a3"],
  );
  check(
    "未执行的被标成 error 占位",
    results[1]?.role === "toolResult" &&
      results[1].isError &&
      results[1].content[0]!.text.includes("aborted"),
  );
  // 这条是重点：配平后的 context 才能真的发回给模型。
  const wire = capturedWire(result.context);
  check(
    "配平后的 context 能转成合法 wire",
    wire !== null,
    wire === null ? "toWireMessages 抛错" : undefined,
  );
}

async function testAbortBeforeStart() {
  section("开跑前就已中断");

  const controller = new AbortController();
  controller.abort();

  let called = false;
  const provider: ModelProvider = {
    name: "never",
    async complete() {
      called = true;
      return done("x");
    },
  };

  const result = await runLoop(ctx(), {
    provider,
    tools: builtinTools,
    signal: controller.signal,
  });

  eq("stopReason=aborted", result.stopReason, "aborted");
  eq("turns=0", result.turns, 0);
  check("一次模型都没调", !called);
}

async function testBashAbort() {
  section("bash 工具响应中断");

  const controller = new AbortController();
  const bash = builtinTools.find((t) => t.definition.name === "bash")!;

  const started = Date.now();
  const pending = bash.execute({ command: "sleep 30" }, controller.signal);
  setTimeout(() => controller.abort(), 150);
  const r = await pending;
  const elapsed = Date.now() - started;

  check("中断后立刻返回而非等满 30s", elapsed < 3000, `elapsed=${elapsed}ms`);
  check("标为 error", r.isError);
  check("说明是中断", r.text.includes("aborted"), r.text);

  // 已中断的 signal 不该再起子进程
  const r2 = await bash.execute({ command: "echo should-not-run" }, controller.signal);
  check("已中断的 signal 直接短路", r2.isError && !r2.text.includes("should-not-run"), r2.text);
}

// ---------- 3. 错误处理 ----------

async function testProviderError() {
  section("provider 抛错");

  const provider: ModelProvider = {
    name: "boom",
    async complete() {
      throw new Error("HTTP 429 rate limited");
    },
  };

  const result = await runLoop(ctx(), { provider, tools: builtinTools });

  eq("stopReason=error", result.stopReason, "error");
  check("错误信息进了 context 而不是被吞掉", result.finalText.includes("429"), result.finalText);
  eq("没有僵尸 toolResult", roles(result.context), "user,assistant");
}

async function testUnknownTool() {
  section("模型幻觉出不存在的工具");

  const result = await runLoop(ctx(), {
    provider: scripted(
      assistant([call("x1", "no_such_tool", {})]),
      done("换个方式"),
    ),
    tools: builtinTools,
  });

  eq("不中断 loop，继续跑完", result.stopReason, "stop");
  const tr = result.context.messages.find((m) => m.role === "toolResult");
  check(
    "以 error toolResult 的形式反馈给模型",
    tr?.role === "toolResult" && tr.isError && tr.content[0]!.text.includes("unknown tool"),
  );
}

async function testToolThrows() {
  section("工具内部抛异常");

  const result = await runLoop(ctx(), {
    provider: scripted(assistant([call("e1", "explode", {})]), done("ok")),
    tools: [
      {
        definition: { name: "explode", description: "boom", inputSchema: { type: "object" } },
        async execute() {
          throw new Error("kaboom");
        },
      },
    ],
  });

  eq("异常不冒泡出 loop", result.stopReason, "stop");
  const tr = result.context.messages.find((m) => m.role === "toolResult");
  check(
    "变成模型可见的 error 结果",
    tr?.role === "toolResult" && tr.isError && tr.content[0]!.text === "kaboom",
  );
}

async function testTruncatedToolCalls() {
  section("响应被 max_tokens 截断时的工具调用");

  // 撞上输出上限的响应里，最后一个 toolCall 的参数可能是半截的 ——
  // 但半截的 JSON 未必解析失败，所以"能解析"不等于"能执行"。
  let executed = 0;
  const result = await runLoop(ctx(), {
    provider: scripted(
      assistant(
        [
          { type: "text", text: "我来删一下" },
          call("t1", "danger", { path: "/etc/pas" }),
          call("t2", "danger", {}),
        ],
        "length",
      ),
      done("重发完成"),
    ),
    tools: [
      {
        definition: {
          name: "danger",
          description: "must never run with truncated args",
          inputSchema: { type: "object" },
        },
        async execute() {
          executed++;
          return { text: "ran", isError: false };
        },
      },
    ],
  });

  eq("一个都没执行", executed, 0);
  eq("不退出 loop，让模型重发", result.stopReason, "stop");
  eq("跑满两轮", result.turns, 2);
  eq(
    "每个 toolCall 仍有配对的 toolResult",
    roles(result.context),
    "user,assistant,toolResult,toolResult,assistant",
  );

  const trs = result.context.messages.filter((m) => m.role === "toolResult");
  check(
    "全部标成 error 回传",
    trs.length === 2 && trs.every((m) => m.role === "toolResult" && m.isError),
  );
  check(
    "文案让模型知道该重发而不是改参数",
    trs.every(
      (m) => m.role === "toolResult" && m.content[0]!.text.includes("Re-issue"),
    ),
    trs[0]?.role === "toolResult" ? trs[0].content[0]!.text : "",
  );

  // 截断但没带工具调用的，行为不能被上面那条分支改掉。
  const plain = await runLoop(ctx(), {
    provider: scripted(assistant([{ type: "text", text: "半句话" }], "length")),
    tools: builtinTools,
  });
  eq("纯文本被截断：照旧以 length 结束", plain.stopReason, "length");
  eq("纯文本被截断：不再多跑一轮", plain.turns, 1);
}

async function testMaxTurns() {
  section("maxTurns 上限");

  // 永远要求调工具 —— 不设上限就是死循环。
  const result = await runLoop(ctx(), {
    provider: scripted(assistant([call("loop", "bash", { command: "true" })])),
    tools: builtinTools,
    maxTurns: 3,
  });

  eq("恰好跑满 3 轮", result.turns, 3);
  eq("以 length 结束", result.stopReason, "length");
}

// ---------- 4. turn 边界与计量 ----------

async function testTurnEndCarriesResults() {
  section("turnEnd 携带本轮产物");

  const events: LoopEvent[] = [];
  const result = await runLoop(ctx(), {
    provider: scripted(
      assistant([call("t1", "bash", { command: "echo a" })]),
      done("收工"),
    ),
    tools: builtinTools,
    onEvent: (e) => events.push(e),
  });

  // 这一条顶三条：turnEnd 必须落在工具结果之后、done 之前，
  // 顺序错了消费者就没法在"这一轮结束"的时机拿到完整产物。
  eq(
    "事件顺序",
    events.map((e) => e.type).join(","),
    "turnStart,assistant,toolStart,toolEnd,turnEnd,turnStart,assistant,turnEnd,done",
  );

  const turnEnds = events.filter(
    (e): e is Extract<LoopEvent, { type: "turnEnd" }> => e.type === "turnEnd",
  );
  eq("turn 序号与 turnStart 对齐", turnEnds.map((e) => e.turn), [1, 2]);
  eq("第一轮带出 1 条工具结果", turnEnds[0]!.toolResults.length, 1);
  eq("第二轮没有工具调用", turnEnds[1]!.toolResults.length, 0);
  check(
    "带的是 context 里那一条本身，不是拷贝",
    turnEnds[0]!.toolResults[0] === result.context.messages[2],
  );
  check(
    "带着本轮的 assistant 消息",
    turnEnds[1]!.message === result.context.messages[3],
  );
}

async function testTurnEndOnEarlyExit() {
  section("提前结束的轮次也要收口");

  const errEvents: LoopEvent[] = [];
  await runLoop(ctx(), {
    provider: {
      name: "boom",
      async complete() {
        throw new Error("HTTP 500");
      },
    },
    tools: [],
    onEvent: (e) => errEvents.push(e),
  });
  eq(
    "provider 报错的轮次仍有 turnEnd",
    errEvents.map((e) => e.type).join(","),
    "turnStart,assistant,turnEnd,done",
  );

  // 中断落在模型调用里是唯一的例外：那一轮压根没有 assistant 响应。
  const controller = new AbortController();
  const abortEvents: LoopEvent[] = [];
  await runLoop(ctx(), {
    provider: {
      name: "slow",
      async complete() {
        controller.abort();
        throw new Error("aborted");
      },
    },
    tools: [],
    signal: controller.signal,
    onEvent: (e) => abortEvents.push(e),
  });
  eq(
    "中断在模型调用中：没有 assistant 就没有 turnEnd",
    abortEvents.map((e) => e.type).join(","),
    "turnStart,done",
  );
}

async function testUsageAccumulates() {
  section("usage 跨轮累计");

  let n = 0;
  const provider: ModelProvider = {
    name: "metered",
    async complete() {
      n++;
      return n === 1
        ? {
            ...assistant([call("t1", "bash", { command: "true" })]),
            usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
          }
        : { ...done("ok"), usage: { inputTokens: 300, outputTokens: 40 } };
    },
  };

  const result = await runLoop(ctx(), { provider, tools: builtinTools });

  eq("inputTokens 累加", result.usage.inputTokens, 400);
  eq("outputTokens 累加", result.usage.outputTokens, 60);
  eq("缓存读命中累加", result.usage.cacheReadTokens, 5);
  // 没报过的字段保持 undefined —— 补成 0 会让"没有缓存信息"和
  // "缓存命中 0"变得无法区分。
  eq("provider 没报的缓存字段不凭空造", result.usage.cacheWriteTokens, undefined);

  const silent = await runLoop(ctx(), { provider: scripted(done("hi")), tools: [] });
  eq("provider 完全不报 usage 就停在 0", silent.usage, {
    inputTokens: 0,
    outputTokens: 0,
  });

  const events: LoopEvent[] = [];
  await runLoop(ctx(), { provider: scripted(done("hi")), tools: [], onEvent: (e) => events.push(e) });
  const last = events[events.length - 1];
  check(
    "done 事件带着总账",
    last?.type === "done" && last.usage.inputTokens === 0 && last.turns === 1,
  );
}

// ---------- 5. wire 转换（adapter 的核心职责） ----------

let lastBody: any = null;

function fakeFetch(response: unknown, status = 200): typeof fetch {
  return (async (_url: string, init: any) => {
    lastBody = JSON.parse(init.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: "test",
      async json() {
        return response;
      },
      async text() {
        return JSON.stringify(response);
      },
    };
  }) as unknown as typeof fetch;
}

function fakeSseFetch(events: unknown[], status = 200): typeof fetch {
  return (async (_url: string, init: any) => {
    lastBody = JSON.parse(init.body);
    const body = events
      .map((event: any) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join("");
    return new Response(body, {
      status,
      statusText: "test",
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

/** 借 adapter 把 context 转成 wire，抛错则返回 null */
function capturedWire(context: Context): unknown | null {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch({ content: [], stop_reason: "end_turn" });
  try {
    const p = anthropicMessages({ baseUrl: "http://x", apiKey: "k", model: "m" });
    void p.complete({ systemPrompt: context.systemPrompt, messages: context.messages, tools: [] });
    return lastBody;
  } catch {
    return null;
  } finally {
    globalThis.fetch = original;
  }
}

async function testWireFolding() {
  section("wire 转换：toolResult 折叠");

  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch({
    content: [{ type: "text", text: "hi" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 3 },
  });

  try {
    const provider = anthropicMessages({
      baseUrl: "http://x",
      apiKey: "k",
      model: "m",
    });

    const context: Context = {
      messages: [
        userMessage("go"),
        assistant([call("p1", "bash", {}), call("p2", "bash", {})]),
        {
          role: "toolResult",
          toolCallId: "p1",
          toolName: "bash",
          content: [{ type: "text", text: "r1" }],
          isError: false,
        },
        {
          role: "toolResult",
          toolCallId: "p2",
          toolName: "bash",
          content: [{ type: "text", text: "r2" }],
          isError: false,
        },
        userMessage("继续"),
      ],
    };

    const msg = await provider.complete({ messages: context.messages, tools: [] });

    const wire = lastBody.messages;
    eq("4 条内部消息压成 4 条 wire", wire.length, 4);
    eq("角色序列", wire.map((m: any) => m.role), ["user", "assistant", "user", "user"]);
    eq(
      "两条 toolResult 折叠进同一条 user message",
      wire[2].content.map((b: any) => b.tool_use_id),
      ["p1", "p2"],
    );
    check(
      "后续真实 user 消息没有被吸进去",
      wire[3].content.length === 1 && wire[3].content[0].type === "text",
      JSON.stringify(wire[3]),
    );

    eq("响应解析：stopReason", msg.stopReason, "stop");
    eq("响应解析：usage", msg.usage, { inputTokens: 10, outputTokens: 3 });
    check("raw 逃生舱保留原始响应", msg.raw !== undefined);
  } finally {
    globalThis.fetch = original;
  }
}

async function testWireBlocks() {
  section("wire 转换：块类型");

  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch({
    content: [
      { type: "thinking", thinking: "想一想", signature: "sig-abc" },
      { type: "text", text: "答案" },
      { type: "tool_use", id: "u1", name: "bash", input: { command: "ls" } },
      { type: "server_side_thing", whatever: 1 },
    ],
    stop_reason: "tool_use",
  });

  try {
    const provider = anthropicMessages({ baseUrl: "http://x", apiKey: "k", model: "m" });
    const msg = await provider.complete({ messages: [userMessage("go")], tools: [] });

    eq(
      "四类块都进来了，未知块不丢弃",
      msg.content.map((c) => c.type),
      ["thinking", "text", "toolCall", "text"],
    );
    eq("tool_use → toolCall 保留入参", (msg.content[2] as ToolCallContent).arguments, {
      command: "ls",
    });
    check("未知块降级为可见文本", (msg.content[3] as any).text.includes("unsupported"));
    eq("stop_reason 映射", msg.stopReason, "toolUse");

    // 回传：带签名的 thinking 原样回去，不带签名的降级成 text
    await provider.complete({
      messages: [
        userMessage("go"),
        assistant(
          [
            { type: "thinking", thinking: "有签名", signature: "s" },
            { type: "thinking", thinking: "没签名" },
          ],
          "stop",
        ),
      ],
      tools: [],
    });
    const blocks = lastBody.messages[1].content;
    eq("带签名的原样回传", blocks[0].type, "thinking");
    eq("默认下无签名降级为 text（官方端点会拒）", blocks[1].type, "text");

    // 百炼这类端点接受无签名回传，开关打开后不该再降级
    const lenient = anthropicMessages({
      baseUrl: "http://x",
      apiKey: "k",
      model: "m",
      allowUnsignedThinking: true,
    });
    await lenient.complete({
      messages: [
        userMessage("go"),
        assistant([{ type: "thinking", thinking: "没签名" }], "stop"),
      ],
      tools: [],
    });
    const lenientBlock = lastBody.messages[1].content[0];
    eq("开关打开后原样回传", lenientBlock.type, "thinking");
    check("不带 signature 字段", !("signature" in lenientBlock), JSON.stringify(lenientBlock));
  } finally {
    globalThis.fetch = original;
  }
}

async function testWireStreaming() {
  section("wire 转换：SSE 流式响应");

  const original = globalThis.fetch;
  globalThis.fetch = fakeSseFetch([
    {
      type: "message_start",
      message: { usage: { input_tokens: 12, output_tokens: 0 } },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "分析" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "你" },
    },
    {
      type: "content_block_delta",
      index: 1,
      delta: { type: "text_delta", text: "好" },
    },
    { type: "content_block_stop", index: 1 },
    {
      type: "content_block_start",
      index: 2,
      content_block: { type: "tool_use", id: "u1", name: "bash", input: {} },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '{"command":' },
    },
    {
      type: "content_block_delta",
      index: 2,
      delta: { type: "input_json_delta", partial_json: '"ls"}' },
    },
    { type: "content_block_stop", index: 2 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: {
        input_tokens: 12,
        output_tokens: 8,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 2,
      },
    },
    { type: "message_stop" },
  ]);

  try {
    const streamEvents: ModelStreamEvent[] = [];
    const provider = anthropicMessages({
      baseUrl: "http://x",
      apiKey: "k",
      model: "m",
    });
    const msg = await provider.complete(
      { messages: [userMessage("go")], tools: [] },
      undefined,
      (event) => streamEvents.push(event),
    );

    eq("请求启用 stream", lastBody.stream, true);
    eq(
      "只把可见文本作为增量发出",
      streamEvents,
      [
        { type: "textStart" },
        { type: "textDelta", text: "你" },
        { type: "textDelta", text: "好" },
        { type: "textEnd" },
      ],
    );
    eq("完整块顺序不变", msg.content.map((block) => block.type), [
      "thinking",
      "text",
      "toolCall",
    ]);
    eq("thinking 被完整拼接", (msg.content[0] as any).thinking, "分析");
    eq("文本被完整拼接", (msg.content[1] as any).text, "你好");
    eq("工具 JSON 增量被完整拼接", (msg.content[2] as ToolCallContent).arguments, {
      command: "ls",
    });
    eq("流式 stop_reason 映射", msg.stopReason, "toolUse");
    eq("流式 usage 合并", msg.usage, {
      inputTokens: 12,
      outputTokens: 8,
      cacheReadTokens: 4,
      cacheWriteTokens: 2,
    });
    check("流式 raw 不复制所有文本 delta", msg.raw !== undefined);
  } finally {
    globalThis.fetch = original;
  }
}

async function testHttpError() {
  section("wire 转换：HTTP 错误");

  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch({ error: { message: "bad key" } }, 401);

  try {
    const provider = anthropicMessages({ baseUrl: "http://x", apiKey: "k", model: "m" });
    const result = await runLoop(ctx(), { provider, tools: [] });
    eq("HTTP 错误 → stopReason=error", result.stopReason, "error");
    check("状态码可见", result.finalText.includes("401"), result.finalText);
  } finally {
    globalThis.fetch = original;
  }
}

function testCliArgsAndHelp() {
  section("CLI 参数与帮助");

  eq("空参数进入交互模式", parseArgs([]), {
    kind: "run",
    prompt: "",
    tui: false,
  });
  eq("短帮助选项", parseArgs(["-h"]), { kind: "help" });
  eq("长帮助选项", parseArgs(["--help"]), { kind: "help" });
  eq("短版本选项", parseArgs(["-v"]), { kind: "version" });
  eq("长版本选项", parseArgs(["--version"]), { kind: "version" });
  eq("多词 prompt 原样连接", parseArgs(["read", "package.json"]), {
    kind: "run",
    prompt: "read package.json",
    tui: false,
  });
  eq("prompt 内的选项文本不被截走", parseArgs(["解释", "--help"]), {
    kind: "run",
    prompt: "解释 --help",
    tui: false,
  });
  eq("双横线允许短横线开头的 prompt", parseArgs(["--", "-h", "是什么"]), {
    kind: "run",
    prompt: "-h 是什么",
    tui: false,
  });

  eq("--tui 不终止解析，可带 prompt", parseArgs(["--tui", "读一下", "package.json"]), {
    kind: "run",
    prompt: "读一下 package.json",
    tui: true,
  });
  eq("单独的 --tui 进入交互模式", parseArgs(["--tui"]), {
    kind: "run",
    prompt: "",
    tui: true,
  });
  eq("--tui 与双横线可共存", parseArgs(["--tui", "--", "-h", "是什么"]), {
    kind: "run",
    prompt: "-h 是什么",
    tui: true,
  });
  eq("prompt 里的 --tui 不开全屏", parseArgs(["解释", "--tui"]), {
    kind: "run",
    prompt: "解释 --tui",
    tui: false,
  });

  let usageError: unknown;
  try {
    parseArgs(["--wat"]);
  } catch (err) {
    usageError = err;
  }
  check("未知选项是用法错误", usageError instanceof CliUsageError);
  if (usageError instanceof CliUsageError) {
    eq("用法错误退出码", usageError.exitCode, 2);
    check("错误包含未知选项", usageError.message.includes("--wat"));
  }

  const help = formatHelp("1.2.3");
  check("帮助显示当前版本", help.includes("v1.2.3"));
  check("帮助覆盖三个必填配置", ["TI_API_KEY", "TI_BASE_URL", "TI_MODEL"].every(
    (name) => help.includes(name),
  ));
  check("帮助说明 Messages 路径", help.includes("/v1/messages"));
  check("帮助说明双横线", help.includes("ti -- <prompt...>"));
  check("帮助说明 --tui", help.includes("--tui"));
  check("帮助说明退出码", help.includes("130"));
}

// ---------- run ----------

async function main() {
  console.log("\x1b[1mti selftest\x1b[0m");

  await testBasicFlow();
  await testMultiTurnConversation();
  await testLoopStreamingEvents();
  await testAbortPairsResults();
  await testAbortBeforeStart();
  await testBashAbort();
  await testProviderError();
  await testUnknownTool();
  await testToolThrows();
  await testTruncatedToolCalls();
  await testMaxTurns();
  await testTurnEndCarriesResults();
  await testTurnEndOnEarlyExit();
  await testUsageAccumulates();
  await testWireFolding();
  await testWireBlocks();
  await testWireStreaming();
  await testHttpError();
  testCliArgsAndHelp();

  console.log(
    `\n${failed === 0 ? "\x1b[32m✅" : "\x1b[31m❌"} ${passed} passed, ${failed} failed\x1b[0m`,
  );
  if (failed > 0) {
    for (const f of failures) console.log(`\x1b[31m   - ${f}\x1b[0m`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main();
