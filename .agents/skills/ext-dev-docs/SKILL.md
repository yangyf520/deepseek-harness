---
name: ext-dev-docs
description: 起草或修订交付工作的需求、设计或测试文档时使用。定义正式简练的章节模板，放置在 `.wiki/` 或产品仓库 docs/ 下；配合 llm-wiki 做知识轮次。不用于 DeepSeek Harness 产品文档（用 dsh-doc）。
---

# 开发文档

正式、简练的 **需求 / 设计 / 测试** 文档模板。无 Cordis 插件。
不用于 harness `docs/` 或 package README（那些用 `dsh-doc`）。

## 何时加载

- 用户要求写或更新 需求 / 设计 / 测试 / PRD / 验收 / 测试计划
- 编码后，用户要求把决策或测试记录写入文档（知识轮次）
- 纯 `dev-loop` 实现轮次中**不要**加载，除非用户明确要求在该轮做文档

## CRITICAL: 模板使用规则

**生成文档前必须先用 Read 工具读取对应模板文件，不要凭记忆生成。**
**不要修改模板的章节结构和元信息表——只替换 `<…>` 占位内容。**

| 文档类型 | 模板文件 | 用途 |
|---|---|---|
| 需求 | `req-template.md` | PRD、用户需求 |
| 设计 | `design-template.md` | 技术方案、ADR |
| 测试 | `test-template.md` | 测试计划、测试报告 |

## Style（必守）

| 原则 | 做法 |
|---|---|
| 正式 | 用语完整、可评审；少口语、无聊天语气 |
| 简练 | 一句说清一事；删空话与重复 |
| 好读 | **列表 / 表格优先**；长段拆成要点 |
| 好懂 | 有流程、关系、状态时 **必须配图**（见下） |
| 可验收 | 验收项可勾选、可测；避免模糊词（「尽快」「适当」） |
| 一文一事 | 用 `[[wikilink]]` 或相对路径互链 |
| 语言 | 业务文档默认中文；仓库 English-first 则跟仓库 |
| 禁止 | 聊天记录、完整 diff、密钥、未证实的 pass |

### 图（强制场景）

有下列任一情况时，至少放一张图（优先 Mermaid；复杂 UI 可用 ASCII 框）：

| 场景 | 推荐图类型 |
|---|---|
| 用户路径 / 业务步骤 | `flowchart` / `sequenceDiagram` |
| 系统边界 / 模块关系 | `flowchart` C4 风格或组件图 |
| 状态变迁 | `stateDiagram-v2` |
| 数据或调用链 | `sequenceDiagram` |
| 表结构 / 字段关系 | 表格 + 可选 ER（`erDiagram`） |

图旁用 1～3 条要点说明「读图要点」，不复述图中全部文字。

### 版式习惯

- 标题层级：`#` 文档名 → `##` 章节 → `###` 小节
- 元信息用表（状态、优先级、负责人、日期）
- 对比用表；步骤用有序列表；枚举用无序列表
- 每节先结论/要点，再细节；无内容的节写 `无` 或删节，勿留空壳占位废话

## 放置位置

| 类型 | 默认路径（知识轮次） | 备选 |
|---|---|---|
| 需求 | `.wiki/wiki/topics/<slug>-req.md` | 产品仓库 `docs/requirements/` |
| 设计 / ADR | `.wiki/wiki/topics/<slug>-design.md` | 产品仓库 `docs/design/<slug>.md` |
| 测试计划 / 报告 | `.wiki/wiki/topics/<slug>-test.md` | 产品仓库 `docs/design/agent-test.md` 或 `docs/design/<slug>-test.md` |

在 `.wiki/` 下写入时，通过 `llm-wiki` 写路径更新分支索引和 `_index.md`。
`dev-loop` 实现**代码**期间不写 `.wiki/`——先完成代码，再做文档轮次（或用户自己编辑）。

## 人工门禁

- 非琐碎改动：需求 **定稿** 后再大范围实现 — 先请用户确认。
- 测试表 **Result**：无命令输出或用户签字，不得标 pass。

## 超出范围

- 编码 / git / 分支 → `dev-loop` / `git-flow`
- Harness 文档站 / package README → `dsh-doc`
- 任意上传入库 → `llm-wiki`
