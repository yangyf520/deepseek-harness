# git-guard — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `git-guard` |
| 相关包名 | `@deepseek-ai/dsh-git-guard` |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 防止 Agent 在 Shell 中执行危险的 git 操作（本地 init、强推、误推保护分支）。
- **设计约束：** 仅挂钩 `bash` / `pwsh` 的 `tools/pre-execute`；分类为 best-effort。

## 2. 架构设计

监听 `tools/pre-execute`，对 `command` 参数调用 `classifyGitShellCommand`。

| 策略结果 | 触发条件（摘要） |
|---|---|
| deny | `git init`；`push --force`（非 `--force-with-lease`）；`--mirror`/`--all`；`+refspec`；推送到 `protectedBranches` |
| ask | 其余 `git push` 且 `askPush=true` |
| allow | 其他 |

引号内文本在 `echo` 等首词命令下 blank，避免误报；`bash -c` 载荷不 blank。

## 3. 配置说明

| 配置项名 | 默认值 | 说明 |
|---|---|---|
| `protectedBranches` | `['prd']` | 禁止 push 的目标分支 |
| `askPush` | `true` | 非 deny 的 push 需用户确认 |

## 4. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 租户 Shell 策略 | [auth-tenant](auth-tenant.md) |
| 目录索引 | [扩展层设计](README.md) |