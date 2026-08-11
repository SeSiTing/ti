export type CliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "run"; prompt: string; tui: boolean };

export class CliUsageError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/**
 * 只在第一个 prompt 词之前解析选项。这样 prompt 里的 `-h`、`--version`
 * 不会被 ti 截走；prompt 自身以 `-` 开头时可用 `--` 明确结束选项解析。
 */
export function parseArgs(argv: readonly string[]): CliCommand {
  // --tui 是标志而不是终止解析的动作，所以要累积、继续往后看：
  // `ti --tui "读一下 package.json"` 需要同时拿到标志和 prompt。
  let tui = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === "--") {
      return { kind: "run", prompt: argv.slice(i + 1).join(" ").trim(), tui };
    }
    if (arg === "-h" || arg === "--help") return { kind: "help" };
    if (arg === "-v" || arg === "--version") return { kind: "version" };
    if (arg === "--tui") {
      tui = true;
      continue;
    }
    if (arg.startsWith("-")) throw new CliUsageError(`未知选项：${arg}`);

    return { kind: "run", prompt: argv.slice(i).join(" ").trim(), tui };
  }

  return { kind: "run", prompt: "", tui };
}

export function formatHelp(version: string): string {
  return `ti · 极简 coding agent · v${version}

用法
  ti                         进入交互式多轮对话
  ti <prompt...>             执行一次任务后退出
  ti --tui                   进入全屏终端界面
  ti -- <prompt...>          执行以短横线开头的 prompt

选项
      --tui                  使用全屏终端界面，需要真实 TTY
  -h, --help                 显示帮助并退出
  -v, --version              显示版本并退出
  --                         结束选项解析

模型配置
  以下环境变量在执行任务时全部必填；查看帮助和版本时不需要：

  TI_API_KEY                 API key
  TI_BASE_URL                Anthropic Messages 兼容端点
  TI_MODEL                   模型名称

  ti 会向 {TI_BASE_URL}/v1/messages 发送请求，不预设服务商、端点或模型。

交互控制
  /exit, /quit               退出当前会话
  Ctrl-C                     中断当前任务；空闲时退出
  Ctrl-D                     退出当前会话

内置工具
  read_file                  读取文件
  write_file                 创建或更新文件
  bash                       执行 shell 命令

示例
  ti
  ti --tui
  ti "总结这个项目的目录结构"
  ti "解释 --help 为什么出现在这句话里"
  ti -- "-h 是什么含义"
  ti -v

退出码
  0                          成功
  1                          配置、模型或运行错误
  2                          命令行用法错误
  130                        被 Ctrl-C 中断

项目主页
  https://github.com/SeSiTing/ti-agent`;
}
