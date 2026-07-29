import type {
  AssistantMessage,
  Context,
  EventHandler,
  ModelProvider,
  StopReason,
  TextContent,
  Tool,
  ToolCallContent,
  ToolExecutionResult,
  ToolResultMessage,
} from "./types.js";

export interface LoopOptions {
  provider: ModelProvider;
  tools: Tool[];
  /** 上限保护。达到后以 stopReason "length" 结束 */
  maxTurns?: number;
  signal?: AbortSignal;
  onEvent?: EventHandler;
}

export interface LoopResult {
  context: Context;
  stopReason: StopReason;
  turns: number;
  /** 最后一条 assistant 消息的纯文本，便于调用方直接用 */
  finalText: string;
}

/**
 * ti 的 agent loop。
 *
 * 调模型 → 有 toolCall 就执行 → 追加 toolResult → 再调模型。
 *
 * 关于 abort：signal 同时贯穿模型调用和工具执行。中断不抛异常，
 * 而是以 stopReason "aborted" 正常返回 —— 调用方拿到的 context 始终是完整的，
 * 可以直接持久化或续跑。这是 stopReason 里有 "aborted" 的原因。
 *
 * 关于截断：stopReason "length" 意味着响应被 max_tokens 切断，此时带出来的
 * toolCall 参数不可信，一律拒执行（见下方分支），而不是照常跑。
 */
export async function runLoop(
  context: Context,
  options: LoopOptions,
): Promise<LoopResult> {
  const { provider, tools, signal, onEvent } = options;
  const maxTurns = options.maxTurns ?? 50;
  const toolMap = new Map(tools.map((t) => [t.definition.name, t]));
  const toolDefs = tools.map((t) => t.definition);

  let turns = 0;

  while (true) {
    if (signal?.aborted) return finish(context, "aborted", turns, onEvent);
    if (turns >= maxTurns) return finish(context, "length", turns, onEvent);

    turns++;
    onEvent?.({ type: "turnStart", turn: turns });

    let assistant: AssistantMessage;
    try {
      assistant = await provider.complete(
        {
          systemPrompt: context.systemPrompt,
          messages: context.messages,
          tools: toolDefs,
        },
        signal,
      );
    } catch (err) {
      if (signal?.aborted) return finish(context, "aborted", turns, onEvent);
      assistant = {
        role: "assistant",
        content: [{ type: "text", text: errorText(err) }],
        stopReason: "error",
      };
    }

    context.messages.push(assistant);
    onEvent?.({ type: "assistant", message: assistant });

    if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
      return finish(context, assistant.stopReason, turns, onEvent);
    }

    const calls = assistant.content.filter(
      (c): c is ToolCallContent => c.type === "toolCall",
    );

    if (calls.length === 0) {
      return finish(context, assistant.stopReason, turns, onEvent);
    }

    // 响应撞上 max_tokens 时，最后一个 toolCall 的参数很可能是残缺的 ——
    // 而残缺的 JSON 未必解析失败：少一个 key、路径只剩半截，照样能过 schema。
    // 没有一个是能安全执行的，所以全部标错回传，让模型重新发一遍完整的调用。
    // 不退出 loop：这是模型自己能纠正的情况，失控由 maxTurns 兜住。
    if (assistant.stopReason === "length") {
      for (const call of calls) {
        const result = truncatedResult(call);
        onEvent?.({
          type: "toolStart",
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
        onEvent?.({ type: "toolEnd", id: call.id, name: call.name, result });
        context.messages.push(toolResult(call, result));
      }
      continue;
    }

    // 第一版串行执行。并行化时注意：Anthropic wire 要求同一批 toolResult
    // 折叠进一条 user message，adapter 已按"连续 toolResult"折叠，
    // 所以这里改成 Promise.all 后仍需保持 push 顺序与 calls 顺序一致。
    //
    // 中断不能提前 return：协议要求每个 tool_use 都有配对的 tool_result，
    // 少一条这段 context 就永远发不回去了。所以剩下的 call 补占位结果再退出。
    let aborted = false;
    for (const call of calls) {
      if (aborted || signal?.aborted) {
        aborted = true;
        context.messages.push(toolResult(call, ABORTED_RESULT));
        continue;
      }

      onEvent?.({
        type: "toolStart",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      });

      const result = await executeTool(toolMap, call, signal);

      onEvent?.({ type: "toolEnd", id: call.id, name: call.name, result });
      context.messages.push(toolResult(call, result));
    }

    if (aborted || signal?.aborted) {
      return finish(context, "aborted", turns, onEvent);
    }
  }
}

const ABORTED_RESULT: ToolExecutionResult = {
  text: "[not executed: turn aborted]",
  isError: true,
};

/**
 * 截断响应里的 toolCall 一律标错。文案是写给模型看的 ——
 * 它需要知道"不是参数写错了，是被切断了，原样重发即可"。
 */
function truncatedResult(call: ToolCallContent): ToolExecutionResult {
  return {
    text:
      `[not executed: "${call.name}" came from a response that hit the output ` +
      `token limit, so its arguments may be incomplete. Re-issue the call with ` +
      `complete arguments.]`,
    isError: true,
  };
}

function toolResult(
  call: ToolCallContent,
  result: ToolExecutionResult,
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: result.text }],
    isError: result.isError,
  };
}

async function executeTool(
  toolMap: Map<string, Tool>,
  call: ToolCallContent,
  signal?: AbortSignal,
) {
  const tool = toolMap.get(call.name);
  if (!tool) {
    return { text: `unknown tool: ${call.name}`, isError: true };
  }
  try {
    return await tool.execute(call.arguments, signal);
  } catch (err) {
    // 工具失败是模型可以看见并纠正的信息，不是 loop 的错误。
    return { text: errorText(err), isError: true };
  }
}

function finish(
  context: Context,
  stopReason: StopReason,
  turns: number,
  onEvent?: EventHandler,
): LoopResult {
  onEvent?.({ type: "done", reason: stopReason, turns });
  return { context, stopReason, turns, finalText: lastText(context) };
}

function lastText(context: Context): string {
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const m = context.messages[i];
    if (m?.role !== "assistant") continue;
    return m.content
      .filter((c): c is TextContent => c.type === "text")
      .map((c) => c.text)
      .join("\n")
      .trim();
  }
  return "";
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
