# Project Agent Notes

This repository also keeps the upstream project guidelines in `CLAUDE.md`.

## 本地特性文档

本地定制特性的说明写在本文件（`AGENTS.md`）的“本地特性保留原则”与“当前本地特性摘要”章节中。每次拉取或合并远程新代码时，都必须先阅读并保留这些章节记录的本地特性。

## 本地特性保留原则

- 合并上游时，优先保留本地已落地的体验：消息字体、字号、HTML 预览、Provider 配置清理、以及消息渲染相关行为。
- 若上游改动会覆盖这些本地行为，先做兼容合并，再决定是否删除；不要直接回退本地默认值、文案或交互。
- 如果本文件记录的本地特性与远程更新发生冲突，冲突消解时以本文件记录的本地特性为准，丢弃会破坏这些特性的远程变更。
- 处理冲突时，重点复核这些文件：`packages/client/src/components/hermes/chat/MarkdownRenderer.vue`、`packages/client/src/components/hermes/chat/MessageItem.vue`、`packages/client/src/components/hermes/chat/MessageList.vue`、`packages/client/src/components/hermes/models/ProviderFormModal.vue`、`packages/server/src/services/config-helpers.ts`、`packages/server/src/shared/providers.ts`、`packages/client/src/i18n/locales/*`。
- 删除或重构相关功能前，先确认是否影响本地特性；若要移除，必须同步补齐替代方案、文案和必要测试。

## 当前本地特性摘要

- 聊天阅读/排版体验：支持消息字体与聊天字号设置；加载本地 Literata 英文字体与 FZBoYaSong / 博雅宋中文字体；`App.vue` 通过 `html` 的 `data-*` 属性驱动全局样式切换。
- Markdown / HTML 预览：`MarkdownRenderer.vue` 支持 fenced `html` / `htm` 代码块和纯 HTML 文本的 iframe 预览，包含自动预览、下载、刷新、缩放与全屏能力。
- 消息渲染收敛：保留更轻量的运行状态条和直接的工具负载展示；不恢复旧的思考视频展示与已移除的复杂工具调用可见性开关。
- Provider / 配置清理：保留精简后的 provider 体系；不恢复 `fun-codex`、`fun-claude`、`xai-oauth`、`qqbot`、API Relay 入口、apikey.fun 推广入口等已移除内容，除非明确要求。
- 配置字段：保留 display 配置中的 `message_font`、`font_size`、`auto_html_preview` 字段及对应前后端读写逻辑。
- 本地化：新增或调整与上述本地特性相关的多语言文案时，要同步维护 `packages/client/src/i18n/locales/*`。
