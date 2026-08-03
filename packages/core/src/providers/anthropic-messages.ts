import type {
  AssistantContent,
  AssistantMessage,
  Message,
  ModelEventHandler,
  ModelProvider,
  ModelRequest,
  StopReason,
  Usage,
} from "../types.js";

export interface AnthropicMessagesOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxTokens?: number;
  /** 额外请求头，用于 provider 特有的开关 */
  headers?: Record<string, string>;
  /**
   * 无 signature 的 thinking 块能否原样回传。
   *
   * 官方 Anthropic 端点强制要求签名，缺失会直接报错，所以默认 false
   * （降级成 text）。百炼兼容端点返回的 thinking 就不带签名，且接受
   * 无签名回传 —— 对它必须设为 true，否则模型的思考会被当成它自己
   * 说过的话再发回去。用 scripts/probe.ts 的 [4] 项确认端点行为。
   */
  allowUnsignedThinking?: boolean;
}

/**
 * Anthropic Messages 协议适配器。
 *
 * 同时用于官方 Anthropic 端点和兼容端点（如阿里云百炼
 * https://dashscope.aliyuncs.com/apps/anthropic）。
 *
 * 这一层承担内部模型与 wire 格式的全部差异，尤其是：
 * 连续的 toolResult 消息必须折叠进同一条 user message —— 这是 Anthropic
 * 协议的硬要求，内部的 role:"toolResult" 建模不受它影响。
 */
export function anthropicMessages(
  options: AnthropicMessagesOptions,
): ModelProvider {
  const maxTokens = options.maxTokens ?? 8192;

  return {
    name: `anthropic-messages:${options.model}`,

    async complete(
      request: ModelRequest,
      signal?: AbortSignal,
      onEvent?: ModelEventHandler,
    ) {
      const body: Record<string, unknown> = {
        model: options.model,
        max_tokens: maxTokens,
        messages: toWireMessages(
          request.messages,
          options.allowUnsignedThinking ?? false,
        ),
      };
      if (request.systemPrompt) body.system = request.systemPrompt;
      if (request.tools.length > 0) {
        body.tools = request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
        }));
      }
      if (onEvent) body.stream = true;

      const res = await fetch(`${options.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          accept: onEvent ? "text/event-stream" : "application/json",
          "content-type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": "2023-06-01",
          ...options.headers,
        },
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${res.statusText}\n${detail}`);
      }

      if (onEvent) return fromWireStream(res, onEvent);

      const json = (await res.json()) as WireResponse;
      return fromWireResponse(json);
    },
  };
}

// ---------- 内部 → wire ----------

interface WireMessage {
  role: "user" | "assistant";
  content: unknown[];
}

function toWireMessages(
  messages: Message[],
  allowUnsignedThinking: boolean,
): WireMessage[] {
  const out: WireMessage[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      out.push({
        role: "user",
        content: message.content.map((c) => ({ type: "text", text: c.text })),
      });
      continue;
    }

    if (message.role === "assistant") {
      out.push({
        role: "assistant",
        content: message.content.map((c) =>
          toWireAssistantBlock(c, allowUnsignedThinking),
        ),
      });
      continue;
    }

    // toolResult：折叠进前一条 user message，前提是它也是折叠出来的。
    // 这样一批并行工具的结果落在同一条 user message 里，符合协议要求。
    const block = {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      content: message.content.map((c) => ({ type: "text", text: c.text })),
      is_error: message.isError,
    };
    const prev = out[out.length - 1];
    if (prev && prev.role === "user" && isToolResultOnly(prev)) {
      prev.content.push(block);
    } else {
      out.push({ role: "user", content: [block] });
    }
  }

  return out;
}

function isToolResultOnly(message: WireMessage): boolean {
  return message.content.every(
    (b) => (b as { type?: string }).type === "tool_result",
  );
}

function toWireAssistantBlock(
  content: AssistantContent,
  allowUnsignedThinking: boolean,
): unknown {
  switch (content.type) {
    case "text":
      return { type: "text", text: content.text };
    case "thinking":
      if (content.signature) {
        return {
          type: "thinking",
          thinking: content.thinking,
          signature: content.signature,
        };
      }
      // 无签名：端点允许就原样发，否则只能降级成 text —— 语义有损
      // （思考被当成模型的可见输出），但总好过整个请求被拒。
      return allowUnsignedThinking
        ? { type: "thinking", thinking: content.thinking }
        : { type: "text", text: content.thinking };
    case "toolCall":
      return {
        type: "tool_use",
        id: content.id,
        name: content.name,
        input: content.arguments,
      };
  }
}

// ---------- wire → 内部 ----------

interface WireResponse {
  content?: Array<Record<string, unknown>>;
  stop_reason?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

interface StreamBlock {
  content: AssistantContent;
  emitsText: boolean;
  partialJson?: string;
  initialInput?: Record<string, unknown>;
}

async function fromWireStream(
  response: Response,
  onEvent: ModelEventHandler,
): Promise<AssistantMessage> {
  if (!response.body) throw new Error("stream response has no body");

  const blocks = new Map<number, StreamBlock>();
  let stopReason: StopReason = "stop";
  let usage: Usage | undefined;
  let messageStart: unknown;
  let messageDelta: unknown;
  let stopped = false;

  for await (const event of readSse(response.body)) {
    switch (event.type) {
      case "message_start": {
        messageStart = event.message;
        const message = asRecord(event.message);
        usage = mergeUsage(usage, asRecord(message.usage));
        break;
      }
      case "content_block_start": {
        const index = Number(event.index);
        const wire = asRecord(event.content_block);
        const type = String(wire.type ?? "unknown");

        if (type === "text") {
          const text = String(wire.text ?? "");
          blocks.set(index, {
            content: { type: "text", text },
            emitsText: true,
          });
          onEvent({ type: "textStart" });
          if (text) onEvent({ type: "textDelta", text });
          break;
        }

        if (type === "thinking") {
          blocks.set(index, {
            content: {
              type: "thinking",
              thinking: String(wire.thinking ?? ""),
              signature: wire.signature ? String(wire.signature) : undefined,
            },
            emitsText: false,
          });
          break;
        }

        if (type === "tool_use") {
          blocks.set(index, {
            content: {
              type: "toolCall",
              id: String(wire.id ?? ""),
              name: String(wire.name ?? ""),
              arguments: {},
            },
            emitsText: false,
            partialJson: "",
            initialInput: asRecord(wire.input),
          });
          break;
        }

        const text = `[unsupported block: ${type}]`;
        blocks.set(index, {
          content: { type: "text", text },
          emitsText: true,
        });
        onEvent({ type: "textStart" });
        onEvent({ type: "textDelta", text });
        break;
      }
      case "content_block_delta": {
        const block = blocks.get(Number(event.index));
        if (!block) break;
        const delta = asRecord(event.delta);

        if (delta.type === "text_delta" && block.content.type === "text") {
          const text = String(delta.text ?? "");
          block.content.text += text;
          if (text) onEvent({ type: "textDelta", text });
        } else if (
          delta.type === "thinking_delta" &&
          block.content.type === "thinking"
        ) {
          block.content.thinking += String(delta.thinking ?? "");
        } else if (
          delta.type === "signature_delta" &&
          block.content.type === "thinking"
        ) {
          block.content.signature =
            (block.content.signature ?? "") + String(delta.signature ?? "");
        } else if (
          delta.type === "input_json_delta" &&
          block.content.type === "toolCall"
        ) {
          block.partialJson =
            (block.partialJson ?? "") + String(delta.partial_json ?? "");
        }
        break;
      }
      case "content_block_stop": {
        const block = blocks.get(Number(event.index));
        if (block?.emitsText) onEvent({ type: "textEnd" });
        break;
      }
      case "message_delta": {
        messageDelta = event;
        const delta = asRecord(event.delta);
        stopReason = mapStopReason(
          delta.stop_reason === undefined
            ? undefined
            : String(delta.stop_reason),
        );
        usage = mergeUsage(usage, asRecord(event.usage));
        break;
      }
      case "message_stop":
        stopped = true;
        break;
      case "error": {
        const error = asRecord(event.error);
        throw new Error(
          `${String(error.type ?? "stream_error")}: ${String(error.message ?? "unknown error")}`,
        );
      }
      case "ping":
        break;
      default:
        // Anthropic 明确允许未来增加事件类型；未知事件忽略，不能打断流。
        break;
    }
  }

  if (!stopped) throw new Error("stream ended before message_stop");

  const content = [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, block]) => finalizeStreamBlock(block, stopReason));

  return {
    role: "assistant",
    content,
    stopReason,
    usage,
    // 不保留每个文本 delta，避免 raw 把完整回复再复制一遍。
    raw: { messageStart, messageDelta },
  };
}

function finalizeStreamBlock(
  block: StreamBlock,
  stopReason: StopReason,
): AssistantContent {
  if (block.content.type !== "toolCall") return block.content;

  const json = block.partialJson?.trim();
  if (!json) {
    block.content.arguments = block.initialInput ?? {};
    return block.content;
  }

  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("tool input must be a JSON object");
    }
    block.content.arguments = parsed as Record<string, unknown>;
  } catch (err) {
    // max_tokens 截断时参数本来就可能残缺；loop 会拒绝执行整批工具调用。
    if (stopReason === "length") {
      block.content.arguments = {};
    } else {
      throw new Error(
        `invalid streamed tool input for ${block.content.name}: ${errorText(err)}`,
      );
    }
  }
  return block.content;
}

async function* readSse(
  body: NonNullable<Response["body"]>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });

      while (true) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary || boundary.index === undefined) break;
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const event = parseSseBlock(block);
        if (event) yield event;
      }

      if (done) break;
    }

    const event = parseSseBlock(buffer);
    if (event) yield event;
  } finally {
    reader.releaseLock();
  }
}

function parseSseBlock(block: string): Record<string, unknown> | undefined {
  const lines = block.split(/\r?\n/);
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  // 百炼文档中的示例省略了 SSE 的 data: 前缀；兼容单个裸 JSON 块。
  const payload = data || block.trim();
  if (!payload || payload === "[DONE]" || !payload.startsWith("{")) {
    return undefined;
  }
  return JSON.parse(payload) as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object"
    ? value as Record<string, any>
    : {};
}

function mergeUsage(
  current: Usage | undefined,
  wire: Record<string, unknown>,
): Usage | undefined {
  if (Object.keys(wire).length === 0) return current;
  const next: Usage = {
    inputTokens: numberOr(wire.input_tokens, current?.inputTokens ?? 0),
    outputTokens: numberOr(wire.output_tokens, current?.outputTokens ?? 0),
  };
  const cacheRead = optionalNumber(
    wire.cache_read_input_tokens,
    current?.cacheReadTokens,
  );
  const cacheWrite = optionalNumber(
    wire.cache_creation_input_tokens,
    current?.cacheWriteTokens,
  );
  if (cacheRead !== undefined) next.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) next.cacheWriteTokens = cacheWrite;
  return next;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function optionalNumber(
  value: unknown,
  fallback: number | undefined,
): number | undefined {
  return typeof value === "number" ? value : fallback;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function fromWireResponse(json: WireResponse): AssistantMessage {
  const content: AssistantContent[] = [];

  for (const block of json.content ?? []) {
    switch (block.type) {
      case "text":
        content.push({ type: "text", text: String(block.text ?? "") });
        break;
      case "thinking":
        content.push({
          type: "thinking",
          thinking: String(block.thinking ?? ""),
          signature: block.signature ? String(block.signature) : undefined,
        });
        break;
      case "tool_use":
        content.push({
          type: "toolCall",
          id: String(block.id ?? ""),
          name: String(block.name ?? ""),
          arguments: (block.input ?? {}) as Record<string, unknown>,
        });
        break;
      default:
        // 未知块类型不丢弃、不报错，转成文本让模型和用户都能看见。
        content.push({
          type: "text",
          text: `[unsupported block: ${String(block.type)}]`,
        });
    }
  }

  return {
    role: "assistant",
    content,
    stopReason: mapStopReason(json.stop_reason),
    usage: mapUsage(json.usage),
    raw: json,
  };
}

function mapStopReason(reason: string | undefined): StopReason {
  switch (reason) {
    case "tool_use":
      return "toolUse";
    case "max_tokens":
      return "length";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    default:
      // 兼容端点可能返回自定义值。当作正常结束，靠 content 里有无 toolCall 驱动 loop。
      return "stop";
  }
}

function mapUsage(usage: WireResponse["usage"]): Usage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens,
    cacheWriteTokens: usage.cache_creation_input_tokens,
  };
}
