/**
 * 终端控制与状态恢复。
 *
 * 这个模块唯一真正难的事是 restore()：进了 alt screen、关了回显、隐了光标之后，
 * 任何一条没走到 restore 的退出路径 —— 抛异常、未捕获 rejection、SIGTERM ——
 * 都会把用户的终端留在不可用状态。所以 restore 必须幂等，且挂在所有出口上。
 */

const ALT_ON = "\x1b[?1049h";
const ALT_OFF = "\x1b[?1049l";
const CURSOR_HIDE = "\x1b[?25l";
const CURSOR_SHOW = "\x1b[?25h";

export interface Size {
  rows: number;
  cols: number;
}

export interface Terminal {
  size(): Size;
  write(s: string): void;
  /** 光标移到第 row 行第 col 列（0-based） */
  moveTo(row: number, col: number): string;
  clearLine(): string;
  showCursor(visible: boolean): void;
  onKey(handler: (chunk: string) => void): void;
  onResize(handler: () => void): void;
  restore(): void;
}

export function openTerminal(): Terminal {
  const { stdin, stdout } = process;

  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("ti --tui 需要真实终端（stdin/stdout 都必须是 TTY）");
  }

  let restored = false;
  let keyHandler: ((chunk: string) => void) | undefined;
  let resizeHandler: (() => void) | undefined;

  const onData = (chunk: string) => keyHandler?.(chunk);
  const onResize = () => resizeHandler?.();

  const restore = () => {
    if (restored) return;
    restored = true;
    stdin.off("data", onData);
    stdout.off("resize", onResize);
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
    stdout.write(CURSOR_SHOW + ALT_OFF);
  };

  // 所有出口都兜住。exit 是最后一道 —— 它同步执行，能赶在进程消失前写完转义序列。
  const onExitSignal = () => {
    restore();
    process.exit(130);
  };
  process.once("exit", restore);
  process.once("SIGTERM", onExitSignal);
  process.once("SIGHUP", onExitSignal);
  process.once("uncaughtException", (err) => {
    restore();
    console.error(err);
    process.exit(1);
  });

  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  stdout.write(ALT_ON + CURSOR_HIDE);

  return {
    size: () => ({
      rows: stdout.rows || 24,
      cols: stdout.columns || 80,
    }),
    write: (s) => void stdout.write(s),
    moveTo: (row, col) => `\x1b[${row + 1};${col + 1}H`,
    clearLine: () => "\x1b[2K",
    showCursor: (visible) => void stdout.write(visible ? CURSOR_SHOW : CURSOR_HIDE),
    onKey: (h) => {
      keyHandler = h;
      stdin.on("data", onData);
    },
    onResize: (h) => {
      resizeHandler = h;
      stdout.on("resize", onResize);
    },
    restore,
  };
}
