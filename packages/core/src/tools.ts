import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Tool, ToolExecutionResult } from "./types.js";

const MAX_OUTPUT = 30_000;

function truncate(s: string): string {
  if (s.length <= MAX_OUTPUT) return s;
  return `${s.slice(0, MAX_OUTPUT)}\n\n[truncated, ${s.length - MAX_OUTPUT} more chars]`;
}

function ok(text: string): ToolExecutionResult {
  return { text: truncate(text), isError: false };
}

function fail(text: string): ToolExecutionResult {
  return { text: truncate(text), isError: true };
}

export const readFileTool: Tool = {
  definition: {
    name: "read_file",
    description:
      "Read a text file from disk. Returns the full content with line numbers.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path" },
      },
      required: ["path"],
    },
  },
  async execute(args) {
    const path = String(args.path ?? "");
    if (!path) return fail("path is required");
    try {
      const content = await readFile(resolve(path), "utf8");
      const numbered = content
        .split("\n")
        .map((line, i) => `${String(i + 1).padStart(5)}\t${line}`)
        .join("\n");
      return ok(numbered);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const writeFileTool: Tool = {
  definition: {
    name: "write_file",
    description:
      "Write content to a file, creating parent directories as needed. Overwrites if it exists.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or relative file path" },
        content: { type: "string", description: "Full file content" },
      },
      required: ["path", "content"],
    },
  },
  async execute(args) {
    const path = String(args.path ?? "");
    const content = String(args.content ?? "");
    if (!path) return fail("path is required");
    try {
      const abs = resolve(path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
      return ok(`wrote ${content.length} chars to ${abs}`);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  },
};

export const bashTool: Tool = {
  definition: {
    name: "bash",
    description:
      "Run a shell command and return combined stdout and stderr. Runs unsandboxed in the current working directory.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run" },
        timeout_ms: {
          type: "number",
          description: "Timeout in milliseconds, default 120000",
        },
      },
      required: ["command"],
    },
  },
  execute(args, signal) {
    const command = String(args.command ?? "");
    const timeoutMs = Number(args.timeout_ms ?? 120_000);
    if (!command) return Promise.resolve(fail("command is required"));

    return new Promise<ToolExecutionResult>((resolvePromise) => {
      // 必须在 spawn 前拦截：已中断还起子进程是浪费，而且此时 error
      // 监听器尚未挂上，spawn 失败会变成无人处理的 error 事件打死进程。
      if (signal?.aborted) {
        resolvePromise(fail("[aborted]"));
        return;
      }

      const child = spawn("bash", ["-c", command], {
        cwd: process.cwd(),
        env: process.env,
      });

      let out = "";
      let settled = false;

      const settle = (result: ToolExecutionResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolvePromise(result);
      };

      const kill = () => {
        // SIGTERM 先，给子进程收尾机会；仍存活则 SIGKILL。
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      };

      const onAbort = () => {
        kill();
        settle(fail(`${out}\n[aborted]`));
      };

      const timer = setTimeout(() => {
        kill();
        settle(fail(`${out}\n[timed out after ${timeoutMs}ms]`));
      }, timeoutMs);

      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (out += d.toString()));
      child.on("error", (err) => settle(fail(err.message)));
      child.on("close", (code) => {
        const body = out.trim() || "(no output)";
        settle(
          code === 0
            ? ok(body)
            : fail(`${body}\n[exit code ${code}]`),
        );
      });
    });
  },
};

export const builtinTools: Tool[] = [readFileTool, writeFileTool, bashTool];
