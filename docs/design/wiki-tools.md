# wiki-tools — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `wiki-tools` |
| 相关包名 | `@deepseek-ai/dsh-tool-wiki-tools` |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 在固定目录内读写准则 / 参考文档，供 [audit-review](audit-review.md) 等流程使用。
- **设计约束：** 所有路径必须落在 `wikiDir` 下。

## 2. 能力说明

工具：`wiki_read`、`wiki_write`。`resolveWikiTarget` 用 `ctx.fs.contains(wikiRoot, target)` 拒绝越界。

| 配置项名 | 默认值 |
|---|---|
| `wikiDir` | `.wiki` |
| `enableRead` / `enableWrite` | `true` |

共享空间内 `.wiki` 编辑权受 [auth-tenant](auth-tenant.md) `access` 规则约束。

## 3. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 审计流程 | [audit-review](audit-review.md) |
| 目录索引 | [扩展层设计](README.md) |