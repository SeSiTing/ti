/**
 * 多行输入编辑器。
 *
 * 内部按 code point 存（string[][] 而不是 string[]）：按 UTF-16 单元做退格
 * 会把 emoji 和部分 CJK 从中间劈开，留下半个代理对，那是不可恢复的乱码。
 *
 * 不做的事：undo、kill ring、按词跳转、自动补全。它们各自都不难，但都属于
 * “编辑器功能”，不属于“TUI 能不能跑起来”。骨架先只保证输入是正确的。
 */

import { charWidth } from "./width.js";

export interface EditorView {
  /** 已按宽度换行的可见行 */
  rows: string[];
  /** 光标在 rows 里的位置 */
  cursor: { row: number; col: number };
}

export class Editor {
  private lines: string[][] = [[]];
  private row = 0;
  private col = 0;

  value(): string {
    return this.lines.map((l) => l.join("")).join("\n");
  }

  isEmpty(): boolean {
    return this.lines.length === 1 && (this.lines[0]?.length ?? 0) === 0;
  }

  clear(): void {
    this.lines = [[]];
    this.row = 0;
    this.col = 0;
  }

  private current(): string[] {
    return this.lines[this.row] ?? [];
  }

  insert(text: string): void {
    const cells = [...text];
    const line = this.current();
    line.splice(this.col, 0, ...cells);
    this.col += cells.length;
  }

  newline(): void {
    const line = this.current();
    const tail = line.splice(this.col);
    this.lines.splice(this.row + 1, 0, tail);
    this.row += 1;
    this.col = 0;
  }

  backspace(): void {
    if (this.col > 0) {
      this.current().splice(this.col - 1, 1);
      this.col -= 1;
      return;
    }
    if (this.row === 0) return;
    const line = this.lines.splice(this.row, 1)[0] ?? [];
    this.row -= 1;
    const prev = this.current();
    this.col = prev.length;
    prev.push(...line);
  }

  deleteForward(): void {
    const line = this.current();
    if (this.col < line.length) {
      line.splice(this.col, 1);
      return;
    }
    const next = this.lines[this.row + 1];
    if (!next) return;
    this.lines.splice(this.row + 1, 1);
    line.push(...next);
  }

  /** Ctrl-W：删到上一个词首 */
  deleteWordBefore(): void {
    const line = this.current();
    let i = this.col;
    while (i > 0 && (line[i - 1] ?? "").trim() === "") i -= 1;
    while (i > 0 && (line[i - 1] ?? "").trim() !== "") i -= 1;
    line.splice(i, this.col - i);
    this.col = i;
  }

  /** Ctrl-U：删到行首 */
  killToLineStart(): void {
    this.current().splice(0, this.col);
    this.col = 0;
  }

  left(): void {
    if (this.col > 0) {
      this.col -= 1;
    } else if (this.row > 0) {
      this.row -= 1;
      this.col = this.current().length;
    }
  }

  right(): void {
    if (this.col < this.current().length) {
      this.col += 1;
    } else if (this.row < this.lines.length - 1) {
      this.row += 1;
      this.col = 0;
    }
  }

  /** 返回 false 表示已经在首行/末行 —— 上层可以把上下键改派给历史记录 */
  up(): boolean {
    if (this.row === 0) return false;
    this.row -= 1;
    this.col = Math.min(this.col, this.current().length);
    return true;
  }

  down(): boolean {
    if (this.row >= this.lines.length - 1) return false;
    this.row += 1;
    this.col = Math.min(this.col, this.current().length);
    return true;
  }

  lineStart(): void {
    this.col = 0;
  }

  lineEnd(): void {
    this.col = this.current().length;
  }

  /**
   * 按宽度换行并给出光标位置。
   *
   * 换行和光标定位必须在同一次遍历里算 —— 分两次算就要求两处的断行规则
   * 完全一致，那是错位 bug 的经典来源。
   */
  view(width: number): EditorView {
    const rows: string[] = [];
    const cursor = { row: 0, col: 0 };

    for (let li = 0; li < this.lines.length; li += 1) {
      const cells = this.lines[li] ?? [];
      let buf = "";
      let w = 0;
      const startRow = rows.length;

      if (li === this.row && this.col === 0) {
        cursor.row = startRow;
        cursor.col = 0;
      }

      for (let ci = 0; ci < cells.length; ci += 1) {
        const ch = cells[ci] ?? "";
        const cw = charWidth(ch.codePointAt(0) ?? 0);
        if (w + cw > width) {
          rows.push(buf);
          buf = "";
          w = 0;
        }
        buf += ch;
        w += cw;
        if (li === this.row && this.col === ci + 1) {
          cursor.row = rows.length;
          cursor.col = w;
        }
      }
      rows.push(buf);
    }

    return { rows, cursor };
  }
}
