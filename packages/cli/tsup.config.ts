import { defineConfig } from "tsup";

/**
 * 打包目标：一个能被 npm 直接装、用纯 node 执行的 dist/index.js。
 *
 * 为什么必须 bundle 而不是 tsc 转译：源码是 workspace 双包结构，
 * tsc 出来的 dist 里仍然是 `import ... from "@sesiting/ti-agent-core"`，
 * 那样发布就得把 core 也发出去。core 目前没有第二个使用方 ——
 * 按"抽象等到第二个用例"，先只发一个包，源码层的包边界纪律不受影响。
 *
 * 真要拆的那天，把 noExternal 去掉、core 去掉 private 即可，改动是加法。
 */
export default defineConfig({
  entry: ["src/index.ts"],
  outDir: "dist",
  format: ["esm"],
  platform: "node",
  target: "node20",
  clean: true,
  sourcemap: true,
  // 不 minify：agent 崩了要能从堆栈看出是哪一层，几十 KB 换可读性很划算。
  minify: false,
  noExternal: ["@sesiting/ti-agent-core", "@sesiting/ti-agent-tui"],
  banner: { js: "#!/usr/bin/env node" },
});
