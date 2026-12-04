# audit-review — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `audit-review`、`ui-audit-review` |
| 相关包名 | `@deepseek-ai/dsh-audit-review`、`@deepseek-ai/dsh-client-ui-audit-review` |
| 配套插件 | [document-tools](document-tools.md)、[wiki-tools](wiki-tools.md) |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 文档审计闭环——模型按标准输出结构化发现项；人工逐项采纳或驳回；采纳项写回文件且全过程可在 Session 中回放。
- **设计约束：** 模型可见步骤须写入 Session 日志；锚点引文须在审计用文本中唯一锁定一段。

## 2. 决策摘要

Host 插件注册投影键 `audit`、工具 `audit_write`、Typert Remote（`decide`、`apply`、`editReplacement`）。Client 插件读取投影并驱动侧栏 UI。`audit_write` 前强制 `resolveAnchors` 校验 quote 唯一性。

## 3. 工作流程

```mermaid
flowchart LR
  Wiki["wiki_read"] --> Agent
  Doc["document_convert"] --> Agent
  Agent --> Write["audit_write"]
  Write --> Log["Session 事件"]
  Log --> Proj["投影 fold"]
  Proj --> UI["ui-audit-review"]
  UI --> Remote["decide / apply / editReplacement"]
  Remote --> Log
```

### Session 事件与投影

| 事件类型 | 写入方 | 投影 fold 行为 |
|---|---|---|
| `audit/write` | `audit_write` 工具 | 新 round：重置 `findings`，清空 `decisions` / 可选元数据 |
| `audit/decide` | Remote `decide` | 同 round：`decisions[id]=accept|reject`；`undo` 删除该项 |
| `audit/replacements` | Remote `editReplacement` | 同 round：合并 `replacements` 映射 |
| `audit/apply` | Remote `apply` | **不进入 fold**（仅日志留痕）；文件改写由 apply 逻辑直接执行 |

投影 schema：`auditFindingSchema`（与 `findingsFile` JSON 校验共用）。状态版本 `stateVersion: 1`。

### audit_write 契约

- 参数：`findings` 内联或 `findingsFile`（**文件优先**）。
- 每个 finding：`anchor.path`、`anchor.line`、`anchor.quote`（非空）、`issue`；`replacement` 空串表示删行。
- quote 在目标 UTF-8 文件中须**恰好出现一次**，否则整批拒绝并返回问题列表。
- 建议 >3 条时用 Python `json.dump` 写临时 JSON，避免内联丢字段。

### Remote 方法（`AuditReviewService`）

| 方法名 | 作用 |
|---|---|
| `decide` | 用户对单条 finding 采纳/驳回/撤销 |
| `editReplacement` | 在采纳前改写 replacement 文案 |
| `apply` | 将已采纳项按文本编辑写回 `documentPath`（用 `text-edits` 与 quote 定位） |

UI 仅通过上述 Remote 与投影消费状态，不调用 Host 私有 API。

## 4. 界面接缝

`ui-audit-review`：分屏、`documentHighlight` 按 quote 高亮、严重级别与规则辅助文案（`locales` / `regulation`）。与 turn 卡片、右侧 Sidebar 审查面板挂钩（patch `ui-audit-review`）。

## 5. 设计不变量

1. 模型输出 findings **必须**走 `audit_write`，禁止仅以纯文本充当审计结果。
2. 投影态为 UI 与 Remote 的**唯一**读源；改字段须同时改 schema、fold、UI。
3. `audit/write` 新 round 会清空决策；扩展多 round 并行须改 fold 的 round 守卫。
4. apply 写盘须与 session cwd / fs 沙箱一致；锚点文件应为 `work/*.txt` 等 UTF-8 文本。

## 6. 扩展清单

| 变更场景 | 涉及模块 |
|---|---|
| 新 finding 字段 | `types.ts`、`auditFindingSchema`、工具 schema、UI 卡片 |
| 新决策类型 | 事件判别式 + `foldAudit` + Remote |
| 批量导出 | Prefer 新 session 事件，避免仅内存态 |
| 非 docx 源 | 扩展 `document-tools`，审计仍锚定转换后的 `.txt` |

## 7. 影响评估

| 影响类型 | 详细说明 |
|---|---|
| 预期收益 | 人机闭环可回放、可验收 |
| 主要代价 | 锚点严格；大数组需 findings 文件 |

## 8. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 文档转换 | [document-tools](document-tools.md) |
| 准则库 | [wiki-tools](wiki-tools.md) |
| 目录索引 | [扩展层设计](README.md) |