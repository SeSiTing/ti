/**
 * 差分渲染。
 *
 * 全屏 TUI 不能每帧重画整屏：流式输出时每秒几十帧，整屏重画会闪、会卡，
 * 在 ssh 上尤其明显。这里做最朴素的一档 —— 行级差分：只重画和上一帧不同的行。
 *
 * 单元格级差分（只重画变化的列）留到有实测需要再做。行级已经能把
 * “只有底部编辑器在变”这种最常见的情况从整屏降到一行。
 */

import { clipToWidth, stringWidth } from "./width.js";

/**
 * 一行的内容。
 *
 * 纪律：text 必须是纯文本，颜色只能通过 style 整行施加。
 * 这样排版（宽度、截断、换行）永远面对纯文本，不必解析 ANSI 转义。
 * 代价是一行只能一种颜色 —— 骨架阶段够用，需要行内多色时再引入
 * 分段 Line（segments: {text, style}[]），排版逻辑不用变。
 */
export interface Line {
  text: string;
  style?: (s: string) => string;
}

export const styles = {
  reset: "\x1b[0m",
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  inverse: (s: string) => `\x1b[7m${s}\x1b[0m`,
};

export const line = (text: string, style?: (s: string) => string): Line => ({
  text,
  style,
});

export interface Cursor {
  row: number;
  col: number;
}

export interface Screen {
  /** 提交一帧。frame 的长度不足会补空行，超出会截断。 */
  render(frame: Line[], cursor?: Cursor): void;
  /** 终端尺寸变了：丢弃上一帧缓存，下一帧整屏重画。 */
  invalidate(): void;
}

export interface ScreenTarget {
  size(): { rows: number; cols: number };
  write(s: string): void;
  moveTo(row: number, col: number): string;
  clearLine(): string;
  showCursor(visible: boolean): void;
}

export function createScreen(target: ScreenTarget): Screen {
  let previous: string[] = [];

  return {
    invalidate() {
      previous = [];
    },

    render(frame, cursor) {
      const { rows, cols } = target.size();
      const next: string[] = [];

      for (let i = 0; i < rows; i += 1) {
        const l = frame[i];
        if (!l) {
          next.push("");
          continue;
        }
        const clipped = clipToWidth(l.text, cols);
        next.push(l.style ? l.style(clipped) : clipped);
      }

      let out = "";
      let dirty = 0;
      for (let i = 0; i < rows; i += 1) {
        const nextLine = next[i] ?? "";
        if (previous[i] === nextLine) continue;
        out += target.moveTo(i, 0) + target.clearLine() + nextLine;
        dirty += 1;
      }

      if (dirty === 0 && !cursor) return;

      // 光标定位放在最后：中间过程里光标会被写操作带着到处跑，
      // 提前定位没有意义。整帧无变化时也要重定位 —— 光标本身可能移动了。
      if (cursor) {
        const col = Math.min(cursor.col, cols - 1);
        const row = Math.min(cursor.row, rows - 1);
        out += target.moveTo(row, col);
      }

      target.write(out);
      target.showCursor(Boolean(cursor));
      previous = next;
    },
  };
}

/** 供上层算光标列用：把编辑器里的字符偏移换成终端列。 */
export const columnOf = (text: string): number => stringWidth(text);
