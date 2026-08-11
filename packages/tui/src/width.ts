/**
 * 显示宽度与换行。
 *
 * 全屏 TUI 必须自己算宽度：终端按“列”排版，而 JS 的 string.length 数的是
 * UTF-16 code unit。CJK 占两列、组合符号占零列、emoji 占两列 —— 任何一处
 * 算错，光标位置和差分渲染就会整体错位，而且错位会一直累积。
 *
 * 这里只覆盖 East Asian Width 的 W/F 主区段，够 coding agent 的场景用。
 * 完整的 Unicode 表以后再说，别为了一张表引依赖。
 */

/** East Asian Wide / Fullwidth 主区段 */
const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2329, 0x232a],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  // emoji 的双宽区段是碎的，别只写 1F300-1F64F —— 🚀(1F680) 就落在洞里，
  // 漏一段的后果不是显示丑，是整行光标偏移。
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb],
  [0x1f900, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

/** 组合符号 / 变体选择子 / 零宽字符：不占列 */
const ZERO: ReadonlyArray<readonly [number, number]> = [
  [0x0300, 0x036f],
  [0x1ab0, 0x1aff],
  [0x200b, 0x200f],
  [0x20d0, 0x20ff],
  [0xfe00, 0xfe0f],
  [0xfe20, 0xfe2f],
];

function inRanges(
  cp: number,
  ranges: ReadonlyArray<readonly [number, number]>,
): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (!range) break;
    if (cp < range[0]) hi = mid - 1;
    else if (cp > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

export function charWidth(cp: number): 0 | 1 | 2 {
  // 控制字符不该走到渲染层；真漏过来按 0 处理，至少不会撑坏布局。
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (inRanges(cp, ZERO)) return 0;
  if (inRanges(cp, WIDE)) return 2;
  return 1;
}

export function stringWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0) ?? 0);
  return w;
}

/**
 * 按显示宽度截断。
 *
 * 注意：入参必须是纯文本，不能带 ANSI 转义 —— 本模块不解析转义序列。
 * 上层的纪律是“先按纯文本排版，最后整行上色”，见 screen.ts 的 Line。
 */
export function clipToWidth(s: string, max: number): string {
  if (max <= 0) return "";
  let w = 0;
  let out = "";
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > max) break;
    out += ch;
    w += cw;
  }
  return out;
}

/**
 * 硬换行到指定宽度。
 *
 * 只做宽度换行，不做按词换行 —— coding agent 的输出里路径和代码片段远多于
 * 散文，按词断行反而更难读。真要按词断，那是 markdown 渲染器的活。
 */
export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [""];
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine === "") {
      out.push("");
      continue;
    }
    let line = "";
    let w = 0;
    for (const ch of rawLine) {
      const cw = charWidth(ch.codePointAt(0) ?? 0);
      if (w + cw > width) {
        out.push(line);
        line = "";
        w = 0;
      }
      line += ch;
      w += cw;
    }
    out.push(line);
  }
  return out;
}
