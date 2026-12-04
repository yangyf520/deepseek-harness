# mcp-gateway — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `mcp-gateway` |
| 相关包名 | `@deepseek-ai/dsh-mcp-gateway` |
| 关联插件 | [auth-tenant](auth-tenant.md)（`memberMcpServers`） |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** 企业业务工具集中在 MCP 网关上，且需按用户 OAuth。员工以自然语言「问数」（如统计本月新客户、查询某地在招岗位），Agent 应通过网关虚拟服务取数，而非个人直连数据库。
- **设计约束：** 授权须存入 `ctx.credentials`；挂载状态须在凭证变更时统一 reconcile，而非各工具各自连接。

## 2. 决策摘要

每租户一份 OAuth grant（`TenantGrant` + credentials 作用域）；`credentials/record-updated` 触发按租户串行 `reconcile`，为各 live `Agent` 调用 `SessionMount.mount`。授权本身走 `ctx.authorization.registerFlow`，由工具 `mcp_gateway_connect` 或（可选）会话开始自动触发。

## 3. 架构设计

```mermaid
sequenceDiagram
  participant T as mcp_gateway_connect
  participant A as authorization
  participant G as TenantGrant
  participant C as credentials
  participant M as SessionMount
  T->>A: registerFlow / authorize
  A->>G: commit tokens
  G->>C: 持久化 grant
  C-->>M: record-updated → reconcile
  M->>M: 每 virtual server 一个 client
```

### 核心模块

| 对象名称 | 作用说明 |
|---|---|
| `TenantGrant` | 读写/续期/删除租户 grant；`acquire` 在过期前按 `renewalSkewMs` 刷新 |
| `SessionMount` | 对单 `Agent` 挂载/释放 MCP 客户端；`include` 正则过滤虚拟服务路径 |
| `byTenant` | `Map<tenantId, Set<Agent>>`，grant 变更时只 reconcile 已登记会话 |
| `reconciling` | 每租户 Promise 链，避免并发 reconcile 互抢 |
| `mountErrors` | 最近一次 mount 失败原因， surfaced 在 `GatewayReport.error` |

**租户 id：** `tenantOf(ctx, agent)` 先读 `tenantScope.tenantId()`，否则从 `agent.session.header.cwd` 经 `ownerOf` 解析。

### 授权流程

| 配置项名 | 行为 |
|---|---|
| `authorizeMethod: browser` | PKCE + 本地打开授权页；飞连等已登录场景可静默完成 |
| `authorizeMethod: device` | 展示 `verificationUri` + `userCode`，`pollDevice` 换票 |
| `connectSettleMs` | 工具若在窗口内未 settle，先返回 `url`/`code`，后台仍 `commit` grant |
| `autoAuthorizeOnSessionStart` | 仅 browser 模式；无 grant 时自动开授权（共享主机慎用） |

`GrantRejected`：网关拒绝 token → `grant.drop` → 再次 `record-updated` → 释放各 session 客户端。

### 工具与生命周期

- **`mcp_gateway_connect`：** 查询/触发连接；结合 `authorizing` Map 暴露 pending URL。
- **Agent 登记：** session 进入租户时加入 `byTenant`；dispose 时移除并 `mount.release`。
- **`credentials/record-updated`：** 仅处理 `grantKey` 作用域内变更，调用 `reconcile(tenantId)`。

### 与 auth-tenant 的交界

member 调用 MCP 工具名 `mcp__<server>__*` 时，`auth-tenant` pre-execute 要求 `<server>` ∈ `memberMcpServers`。管理员无此白名单限制。网关插件只负责挂载客户端，**不**替代租户侧工具名策略。

## 4. 配置说明

| 配置来源 | 配置键名 | 说明 |
|---|---|---|
| 环境变量 | `MCP_GATEWAY_URL`、`MCP_GATEWAY_CLIENT_ID` | patch 默认 |
| 环境变量 | `MCP_GATEWAY_AUTO_AUTH=1` | 映射 `autoAuthorizeOnSessionStart` |
| `cordis.yml` | `gatewayUrl`、`clientId`、`authorizeMethod`、各 timeout、`versionNegotiation`、`include` | 见 `Config` schema |

`versionNegotiation: auto` 时若网关对 `server/discover` 回 403，连接不会静默降级到 legacy（须在网关或配置侧对齐）。

## 5. 设计不变量

1. **禁止**在工具回调里直接 new MCP client 绕开 `SessionMount`。
2. grant 提交后**必须**依赖 `credentials/record-updated` 挂载，不得 session 内手动重复 mount 同一租户。
3. 同一租户 authorize 并发由 `authorizing` + `authorization` 接缝串行；扩展时保持每租户单 flow（`ensureFlow`）。
4. `reconcile` 在 renewal 失败但旧 token 仍可能可用时，不主动 release 全部 session（见 `reconcileNow` 分支）。

## 6. 扩展清单

| 变更场景 | 涉及模块 |
|---|---|
| 新虚拟服务 | 网关路由；可选 `include` 正则 |
| 新部署 OAuth 客户端 | 网关注册 + `clientId` |
| member 可用业务 MCP | `MEMBER_MCP_SERVERS` 与工具命名 `mcp__<server>__` |
| 自定义 grant 存储 | 扩展 `TenantGrant`，保留 `record-updated` 语义 |

## 7. 影响评估

| 影响类型 | 详细说明 |
|---|---|
| 预期收益 | 单点 reconcile；续期与多 session 一致 |
| 主要代价 | 依赖网关 OAuth 与虚拟服务协议；device 模式需用户操作 |

## 8. 企业问数验收

员工在 Harness 里用**口语**提问，与飞连/商汤问数桌面侧习惯一致；本插件负责 OAuth 与虚拟服务挂载，问句本身不写死在代码里。预发黄金话术与通过标准见 [agent-test.md — ENT-02](agent-test.md#ent-02-问数黄金话术预发必跑)，例如：

- 「这个月新增多少客户？」→ CRM 类虚拟服务
- 「上海有哪些岗位还在开放招聘？」→ 招聘类虚拟服务

成员仅能调用 `MEMBER_MCP_SERVERS` 内的服务名；答案须来自 `mcp__*` 工具链，不得回落到 patch 中默认禁用的 `tool-db`。

## 9. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 租户设计 | [auth-tenant](auth-tenant.md) |
| 验收话术 | [agent-test — ENT-02](agent-test.md#ent-02-问数黄金话术预发必跑) |
| 目录索引 | [扩展层设计](README.md) |