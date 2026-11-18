# document-tools — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `document-tools` |
| 相关包名 | `@deepseek-ai/dsh-tool-document-tools` |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 将 docx 转为可审计文本/HTML，并做结构化字段抽取。
- **设计约束：** 转换通过 `ctx.shell` 在沙箱策略下执行。

## 2. 能力说明

| 工具名称 | 作用 |
|---|---|
| `document_convert` | 产出 `work/<name>.{html,txt,docx}` |
| `document_analyze` | 对文件做字段抽取 |

| 配置项名 | 说明 |
|---|---|
| `convertTimeoutMs` | 单次转换超时 |
| `convertStdoutMaxBytes` | 保留 stdout 尾部字节上限 |
| `enableConvert` / `enableAnalyze` | 独立开关 |

审计锚点通常针对 `document_convert` 生成的 `work/*.txt`（见 [audit-review](audit-review.md)）。

## 3. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 审计流程 | [audit-review](audit-review.md) |
| 目录索引 | [扩展层设计](README.md) |