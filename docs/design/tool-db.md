# tool-db — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `tool-db` |
| 相关包名 | `@deepseek-ai/dsh-tool-db` |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 可选地让 Agent 只读探查关系库 schema 与数据。
- **设计约束：** 默认只读；无 `DATABASE_URL` 时不注册工具。

## 2. 能力说明

工具：`db_query`、`db_tables`、`db_schema`。驱动由 URL scheme 推断（postgres / mysql / sqlite / oracle / mssql）。

| 机制 | 说明 |
|---|---|
| `readOnly`（默认 true） | `db_query` 拒绝 mutation SQL |
| `tools/pre-execute` | 对 `db_query` 额外 deny `DROP`/`TRUNCATE` |
| `maxRows` / `queryTimeout` | 结果上限与超时 |

Web patch 默认 **disabled: true**，避免与 [mcp-gateway](mcp-gateway.md) 企业数据网关重复。

## 3. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 目录索引 | [扩展层设计](README.md) |