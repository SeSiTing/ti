import type {
  AssistantContent,
  AssistantMessage,
  Message,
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

    async complete(request: ModelRequest, signal?: AbortSignal) {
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

      const res = await fetch(`${options.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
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
