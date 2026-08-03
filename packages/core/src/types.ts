/**
 * ti 内核类型定义。
 *
 * 设计约束（改动前请先读）：
 * 1. StopReason 的五个值是 loop 的退出契约，新增值要检查 loop.ts 的所有分支。
 * 2. toolResult 是独立 role，不是 user message 的 content block。
 *    wire 层的差异（Anthropic 要求折叠进一条 user message）由 adapter 承担。
 * 3. 任何 provider 特有的字段都走 raw，不进核心类型。
 */

// ---------- Content ----------

export interface TextContent {
  type: "text";
  text: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  /** provider 原始签名，原样带回，内核不解释 */
  signature?: string;
}

export interface ToolCallContent {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type AssistantContent = TextContent | ThinkingContent | ToolCallContent;

// ---------- Message ----------

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface UserMessage {
  role: "user";
  content: TextContent[];
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  stopReason: StopReason;
  usage?: Usage;
  /** provider 原始响应，逃生舱。内核不读，adapter 之间也不共享语义 */
  raw?: unknown;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: TextContent[];
  isError: boolean;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export interface Context {
  systemPrompt?: string;
  messages: Message[];
}

// ---------- Tool ----------

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema */
  inputSchema: Record<string, unknown>;
}

export interface ToolExecutionResult {
  text: string;
  isError: boolean;
}

export interface Tool {
  definition: ToolDefinition;
  execute(
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolExecutionResult>;
}

// ---------- Provider ----------

export interface ModelRequest {
  systemPrompt?: string;
  messages: Message[];
  tools: ToolDefinition[];
}

/** provider 在完整消息返回前发出的可见文本增量。 */
export type ModelStreamEvent =
  | { type: "textStart" }
  | { type: "textDelta"; text: string }
  | { type: "textEnd" };

export type ModelEventHandler = (event: ModelStreamEvent) => void;

export interface ModelProvider {
  readonly name: string;
  complete(
    request: ModelRequest,
    signal?: AbortSignal,
    onEvent?: ModelEventHandler,
  ): Promise<AssistantMessage>;
}

// ---------- Event ----------
// 流式只增加事件，不改变 Message。provider 仍然在结束时返回一条完整的
// AssistantMessage，供上下文持久化、续跑和工具调用使用。
//
// turn 的定义：一次 assistant 响应，加上它引发的全部工具调用与结果。
// turnEnd 携带这一轮的完整产物 —— 压缩、持久化、撤销、成本归属都需要
// "指着某一轮说它产出了什么"这个锚点，光有轮次序号做不到。
// 唯一没有 turnEnd 的情况是中断落在模型调用里：那一轮没有 assistant 响应。

export type LoopEvent =
  | { type: "turnStart"; turn: number }
  | ModelStreamEvent
  | { type: "assistant"; message: AssistantMessage }
  | { type: "toolStart"; id: string; name: string; arguments: Record<string, unknown> }
  | { type: "toolEnd"; id: string; name: string; result: ToolExecutionResult }
  | {
      type: "turnEnd";
      turn: number;
      message: AssistantMessage;
      toolResults: ToolResultMessage[];
    }
  | { type: "done"; reason: StopReason; turns: number; usage: Usage };

export type EventHandler = (event: LoopEvent) => void;

// ---------- Helper ----------

export function text(s: string): TextContent {
  return { type: "text", text: s };
}

export function userMessage(s: string): UserMessage {
  return { role: "user", content: [text(s)] };
}
