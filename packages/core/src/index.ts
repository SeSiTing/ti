/**
 * ti core 的公开边界。
 *
 * 纪律：packages/cli 只能从这里 import，不得深入 src/ 内部文件。
 * 这条约束现在是零成本的，它保证了以后能把 core 作为嵌入式 runtime
 * 提供给别的程序，而不必先做一次拆包重构。
 */

export type {
  AssistantContent,
  AssistantMessage,
  Context,
  EventHandler,
  LoopEvent,
  Message,
  ModelEventHandler,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  StopReason,
  TextContent,
  ThinkingContent,
  Tool,
  ToolCallContent,
  ToolDefinition,
  ToolExecutionResult,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "./types.js";

export { text, userMessage } from "./types.js";

export { runLoop } from "./loop.js";
export type { LoopOptions, LoopResult } from "./loop.js";

export {
  builtinTools,
  bashTool,
  readFileTool,
  writeFileTool,
} from "./tools.js";

export { anthropicMessages } from "./providers/anthropic-messages.js";
export type { AnthropicMessagesOptions } from "./providers/anthropic-messages.js";
