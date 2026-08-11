/**
 * 按键解码。
 *
 * raw mode 下 stdin 是字节流，不再有行的概念，也不再有 SIGINT ——
 * Ctrl-C 只是字节 0x03，必须自己识别。这是 TUI 和 readline 前端最大的
 * 语义差异：CLI 那边 `process.on("SIGINT")` 的写法在这里完全不生效。
 *
 * 这里只解码 ti 当前需要的键。缺什么就补什么，不预先铺一张完整的
 * xterm 表 —— 那张表 pi 写了 1400 行，不是骨架阶段该背的成本。
 */

export type Key =
  | { type: "char"; text: string }
  | { type: "enter" }
  | { type: "newline" } //  Alt-Enter / Shift-Enter：软换行，不提交
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "left" }
  | { type: "right" }
  | { type: "up" }
  | { type: "down" }
  | { type: "home" }
  | { type: "end" }
  | { type: "pageUp" }
  | { type: "pageDown" }
  | { type: "ctrlC" }
  | { type: "ctrlD" }
  | { type: "ctrlU" }
  | { type: "ctrlW" }
  | { type: "escape" };

const CSI: Record<string, Key["type"]> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
};

const CSI_TILDE: Record<string, Key["type"]> = {
  "1": "home",
  "3": "delete",
  "4": "end",
  "5": "pageUp",
  "6": "pageDown",
  "7": "home",
  "8": "end",
};

/**
 * 把一个 stdin chunk 解成按键序列。
 *
 * 一次 chunk 可能含多个按键（粘贴、或按键连发），所以返回数组而不是单个 Key。
 * 不做跨 chunk 的状态机：转义序列被切断的概率低，且骨架阶段引入
 * 缓冲状态会让中断路径难推理。真出现再补 stdin-buffer 层。
 */
export function decodeKeys(chunk: string): Key[] {
  const keys: Key[] = [];
  let i = 0;

  while (i < chunk.length) {
    const c = chunk[i];
    if (c === undefined) break;
    const code = c.charCodeAt(0);

    // ---- ESC 开头：转义序列 ----
    if (code === 0x1b) {
      const next = chunk[i + 1];

      // ESC [ ...
      if (next === "[") {
        let j = i + 2;
        let params = "";
        while (j < chunk.length) {
          const ch = chunk[j];
          if (ch === undefined) break;
          if (ch >= "@" && ch <= "~") break;
          params += ch;
          j += 1;
        }
        const final = chunk[j];
        if (final === undefined) {
          // 序列被切断，丢弃剩余部分，不猜。
          i = chunk.length;
          break;
        }
        if (final === "~") {
          const t = CSI_TILDE[params.split(";")[0] ?? ""];
          if (t) keys.push({ type: t } as Key);
        } else {
          const t = CSI[final];
          if (t) keys.push({ type: t } as Key);
        }
        i = j + 1;
        continue;
      }

      // Alt-Enter：软换行。终端对 Shift-Enter 的编码不统一，
      // Alt-Enter 是各家最一致的那个，先只认它。
      if (next === "\r" || next === "\n") {
        keys.push({ type: "newline" });
        i += 2;
        continue;
      }

      keys.push({ type: "escape" });
      i += 1;
      continue;
    }

    // ---- 控制字符 ----
    switch (code) {
      case 0x03:
        keys.push({ type: "ctrlC" });
        i += 1;
        continue;
      case 0x04:
        keys.push({ type: "ctrlD" });
        i += 1;
        continue;
      case 0x15:
        keys.push({ type: "ctrlU" });
        i += 1;
        continue;
      case 0x17:
        keys.push({ type: "ctrlW" });
        i += 1;
        continue;
      case 0x0d:
      case 0x0a:
        keys.push({ type: "enter" });
        i += 1;
        continue;
      case 0x7f:
      case 0x08:
        keys.push({ type: "backspace" });
        i += 1;
        continue;
    }

    if (code < 32) {
      i += 1;
      continue;
    }

    // ---- 可打印字符 ----
    // 按 code point 前进，别按 UTF-16 单元 —— 否则 emoji 和部分 CJK
    // 会被从中间劈开，写进 buffer 就是永久的乱码。
    const cp = chunk.codePointAt(i);
    const ch = cp === undefined ? c : String.fromCodePoint(cp);
    keys.push({ type: "char", text: ch });
    i += ch.length;
  }

  return keys;
}
