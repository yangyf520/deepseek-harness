# auth-tenant — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `auth-tenant` |
| 相关包名 | `@deepseek-ai/dsh-host-auth-tenant` |
| 依赖 | `auth-gate`（`inject: authIdentity`） |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 多用户共享 Host 时隔离文件系统、Session 索引、Remote 与工具执行面。
- **设计约束：** 身份从 `ctx.authIdentity` 读取；`DSH_MULTI_TENANT=false` 时整个插件行应禁用。

## 2. 决策摘要

`AsyncLocalStorage` 传播租户上下文；替换 `ctx.fs`、`sessionQuery`、`directoryPicker`；在 `gateway/call`、`connection/request`、`tools/pre-execute` 上实施准入。登录流程见 [auth-gate](auth-gate.md)。

## 3. 架构设计

```mermaid
flowchart TB
  Identity["ctx.authIdentity"] --> ALS["tenantAls"]
  ALS --> Gateway["gateway/call"]
  ALS --> Fs["TenantFileSystem"]
  ALS --> Tools["tools/pre-execute"]
```

### 租户目录与持久化

| 路径或文件 | 含义 |
|---|---|
| `$DSH_HOME/users/<tenantId>/` | 租户私有根 `userRoot` |
| `$DSH_HOME/shared/` | 共享空间根 |
| `$DSH_HOME/.tenants.json` | 目录名 ↔ `(provider, userId)` |
| `$DSH_HOME/.shares.json` | 共享空间元数据 |
| `shared/<name>/work/<tenantId>/` | 共享区内成员工作区 |

**租户 id（`tenantIdOf`）：** 已认领则用目录名；否则 `englishName` / `userId` 或 `tenant-<hash>`。

### 请求上下文

`connection/request`：`contextOfRequest` 成功 → `tenantAls.run`；失败且 `enforcing()` → **401**。`gateway/stream-iterate` 无上下文 → Remote 错误。

默认 `api-session/create-cwd`、`api-workspace/default-directory` → 当前租户 `userRoot`。

### gateway/call 准入

无租户：Cookie 无效 / 未登录错误文案区分。非 admin 禁止 `HOST_WIDE_NAMESPACES`（`settings`、`terminal`、`pluginManager`、`credentials` 等）。

`session/create`、`workspace/create`、裸 SessionId/path、`directoryPicker`、`TenantSessionQueryEngine` 过滤 — 见源码 `apply` 内 `gateway/call` 监听。

`AuthTenantScope.visible`：无 ALS 时 withhold 租户私有路径，避免泄露 Session 列表。

### 文件系统、选择器、共享

`TenantFileSystem` 读写围栏；`TenantBrowsePicker`；`installShareTools` 与 `.shares.json`。

### tools/pre-execute（member）

| 条件 | 决策 |
|---|---|
| 非 admin + `mcp__*` 且不在 `memberMcpServers` | deny |
| 非 admin + bash / terminal / `run_code` | deny |
| 非 admin + `plugin_manager` | deny |
| 无 subject + `grep` / `glob` / `lsp` | deny |
| 路径逃出 `workRoot` 或共享区搜到他人 `work/` | deny |

`MEMBER_MCP_SERVERS` 环境变量 → `memberMcpServers`；空数组 = member 禁用全部 MCP 工具名。

`systemPrompt` 注入租户路径与共享空间说明（`interpolate: false`）。

## 4. 配置说明

| 配置来源 | 配置键名 |
|---|---|
| 环境变量 | `DSH_MULTI_TENANT=false` 禁用本插件 |
| 环境变量 | `MEMBER_MCP_SERVERS` |
| `cordis.yml` | `sessionQuery`、`fs`、`directoryPicker` |

## 5. 设计不变量

1. 跨租户 Session / Workspace **必须**经 `gateway/call` 与窄化 `sessionQuery`。
2. member Shell / 未白名单 MCP 默认拒绝，不依赖写沙箱代替读隔离。
3. 共享空间写权限由 `access` 统一裁定。

## 6. 扩展清单

| 变更场景 | 涉及模块 |
|---|---|
| 新 Host 级 Remote 命名空间 | `HOST_WIDE_NAMESPACES` |
| member 可用 MCP | `memberMcpServers` + `mcp__<server>__` 命名 |
| 新工具整树读取 | `TREE_READ_TOOLS` + `escapingSearchRoot` |

## 7. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 登录门控 | [auth-gate](auth-gate.md) |
| MCP 挂载 | [mcp-gateway](mcp-gateway.md) |
| 目录索引 | [扩展层设计](README.md) |