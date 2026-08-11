/**
 * ti TUI 前端的公开边界。
 *
 * 只导出一个 runTui。packages/cli 保留唯一入口 —— argv 解析、配置加载、
 * systemPrompt、provider 组装都在那边完成，TUI 只接收装配好的对象。
 *
 * 这样 config 和 systemPrompt 在整个仓库里只有一份，两个前端不会各自演化出
 * 一套；代价只是 cli 依赖 tui 这条边（codex 的 cli crate 依赖 codex-tui，
 * 同样的分法）。
 */

export { runTui } from "./app.js";
