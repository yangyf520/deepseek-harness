# mcp-gateway — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `mcp-gateway` |
| 相关包名 | `@deepseek-ai/dsh-mcp-gateway` |
| 关联插件 | [auth-tenant](auth-tenant.md)（租户隔离；MCP 工具名不受其白名单约束） |
| 更新日期 | 2026-12-11 |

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
| `authorizeMethod: browser` | PKCE + 浏览器打开授权页；飞连等已登录场景可静默完成 |
| `authorizeMethod: device` | 右栏页展示 `verificationUri` 与 `userCode`，`pollDevice` 换票 |
| `browserTimeoutMs` | browser 方式等待回调的窗口，覆盖人工登录与飞连确认 |
| `egressSettleMs` | 业务授权页打开后按间隔重放原调用；窗口内成功同轮返回数据，未完成则返回提示，由下一次成功调用收尾 |
| `openExternalBrowser` | 默认 `false`，授权页走右栏并在结束后自关；置 `true` 改为开宿主机的系统浏览器（远程部署不可见用户） |
| `autoAuthorizeOnSessionStart` | 仅 browser 模式；无 grant 时自动开授权（共享主机慎用） |

`GrantRejected`：网关拒绝 token → `grant.drop` → 再次 `record-updated` → 释放各 session 客户端。

### 工具与生命周期

- **`mcp_gateway_connect`：** 查询/触发连接；结合 `authorizing` Map 暴露等待状态与确认码，页面由连接器账号操作自动打开。
- **Agent 登记：** session 进入租户时加入 `byTenant`；dispose 时移除并 `mount.release`。
- **`credentials/record-updated`：** 仅处理 `grantKey` 作用域内变更，调用 `reconcile(tenantId)`。

### 与 auth-tenant 的交界

成员可调用哪些 MCP 工具由本插件的挂载决定：`/api/virtual-servers` 按该用户的 OAuth token 返回其获授权的虚拟服务，只有这些服务被挂载并注册为 `mcp__<server>__*`。`auth-tenant` 的 pre-execute 不再维护工具名白名单，只拦 Shell、终端、程序执行与插件管理。

### 权限与授权分工

权限判定全在网关，本插件只挂载与呈现。12-05 以普通成员 token 实测：`/api/virtual-servers` 返回该成员组被放行的 4 条服务（联调入口 `/virtual/ehr-recruit` 不在内），`/virtual/sales-assistant` 的 `tools/list` 只返回组内 `tools` 列出的 4 个别名。

| 层次 | 网关侧配置 | 决定什么 |
|---|---|---|
| 可见服务 | 组 scope 的 `ui_permissions.list_virtual_server` | 本插件挂载哪几条 virtual server |
| 可调工具 | 组 scope 的 `server_access[].tools`，virtual 入口另加 `required_scopes` 与 `tool_scope_overrides` | 该用户能看到并调用哪些工具；经 virtual 调用需 virtual 与后端两道 grant 同时成立 |
| 上游身份 | per-server `egress_auth_mode` | 业务系统看到谁，从而决定行级可见数据 |

**egress 模式与成员侧现象**

| 模式 | 语义 | 成员侧现象 | 本插件要求 |
|---|---|---|---|
| `oauth_user` | 网关代管每用户的第三方 token（3LO），入 vault 并自动续 | 未见过的工具先只列出 `connect_mcpgw_<server>`；调用返回带 `/oauth2/egress/connect?server=…` 的失败文本 | 把该 URL 变成可达的授权入口，授权完成后重取该 server 的工具清单 |
| `pat` | 每用户提交自己的上游 token | 调用返回「提交 PAT」提示 | 需要输入位，不是浏览器跳转 |
| `obo_exchange` | 同 IdP 内按请求换受众 token，无交互 | 无授权步骤，失败即终态 | 只透传失败，不得回退共享凭据 |
| `service_account`、`none` | 网关或客户端持一份共享凭据 | 全员同权 | 仅限与用户无关的服务；业务数据系统禁用 |

共享凭据等于把该账号的权限发给全体 DSH 用户，是越权通道（[DEF-013](agent-test.md)）。

### 授权页生命周期

问数触发的两次人机步骤共用一条通道：Host 把待办发布为连接器账号操作，客户端在右侧栏 Browser 标签打开页面，操作结果到达时关闭该标签。页面内不调用 `window.close()`，iframe 自关会把文档释放成空白。

| 授权阶段 | 触发条件 | 承载页面 | 结束方式 |
|---|---|---|---|
| 网关登录 | 业务工具缺失，或 `mcp_gateway_connect` 发现无可用 grant | 网关授权端；browser 方式下飞连会话有效时直接完成 | attempt 结束即提交 grant 并关闭页面；`connect` 随后 reconcile，同一轮返回已连接 |
| 业务系统授权 | 工具返回 `Connect your custom account` 与 `/oauth2/egress/connect` | 该业务系统的网关授权页 | 原调用重放成功即关闭页面，数据作为本次工具结果回给模型 |

发布与归属遵循四条规则：每个租户同一时刻只发布一个待办操作；业务系统按工具名 `mcp__<server>__` 归属，地址里的 `server` 参数只用于核对是否同一 server；重复失败按请求标识去重，已有页面不重开，地址更新时替换原标签；多个 server 排队，当前页所属 server 成功后发布下一页，登录待办优先于业务授权。

关闭只由结果触发：对应 server 的工具真正成功时才清理该待办并结束操作，还有下一个 server 时重新发布，页面逐次弹出、逐次关闭。用户停止本轮不关闭页面，授权可能仍在进行，下一次成功调用会收尾。

工具描述与结果只说授权页已在右栏打开，任何分支都不把地址交给模型。

| 前置条件 | 当前表现 | 目标状态 |
|---|---|---|
| egress 会话 Cookie | `oauth2_temp_session` 为 `SameSite=lax`，跨站 iframe 回跳不带，回调返回 400 | 网关改为 `SameSite=None; Secure` |
| 允许嵌入的源 | 只放行 `localhost:3080` 与 `127.0.0.1:3080` | 加入实际访问 DSH 的源 |
| 远程浏览器回调 | 只接受回环 redirect_uri | 保持 device 方式，或注册 DSH 域名的回调地址 |

前置条件未满足时，egress 页退化为系统浏览器顶层打开，授权完成后自动关闭，用户无需复制地址。不以宿主机反向代理替代：登录页的绝对地址、静态资源与脚本跳转需要逐类改写，Host 也会变成外部请求通道。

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
5. 本插件**不维护** per-用户的服务或工具权限表：可见集合只来自该用户 token 在网关的返回。`include` 是部署级排除（联调入口、面向其他客户端的聚合服务），不是权限面。
6. egress 授权缺失或失败时，只呈现网关给出的授权入口或原样报错，**不得**回落到共享凭据、预写 grant 或本地代管的上游 token。
7. 授权状态只由 Host 发布；客户端不得从工具文本推断授权进度，也不得自行打开页面。
8. 授权页不得在 iframe 内自关；关闭只由连接器账号操作的结果触发。
9. egress 待办按工具名归属到具体 server；只有该 server 的调用成功才关闭其页面，不得因其他 server 成功而误关。

## 6. 扩展清单

| 变更场景 | 涉及模块 |
|---|---|
| 新虚拟服务 | 网关路由；可选 `include` 正则 |
| 新部署 OAuth 客户端 | 网关注册 + `clientId` |
| member 可用业务 MCP | 网关侧按用户授权；本插件只挂载 token 能列出的服务 |
| 成员自助完成 egress 授权 | `mcp-gateway` 的 `tools/execute` 识别 `Connect your custom account` 与 `/oauth2/egress/connect`，按 server 发布授权页，再用一次独立执行重放原调用并返回其结果；`tools/result` 按 server 关页并推进队列。页面承载与前置条件见授权页生命周期 |
| 非网关 MCP 的 OAuth 自动发起 | `mcp-client` 已有授权尝试与回调，但只在插件页点击连接时 `start()`；工具失败不会自动发起，操作也没有 `autoOpen` |
| 改用动态注册（DCR）拿网关 token | `auth.ts` 的端点发现已走 RFC 9728 → RFC 8414；去掉 `clientId` 即可注册即拿票，grant 存储与 `include` 语义不变 |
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

成员只能调用其 OAuth grant 授权、因而被挂载的虚拟服务；答案须来自 `mcp__*` 工具链，不得回落到 patch 中默认禁用的 `tool-db`。

## 9. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 租户设计 | [auth-tenant](auth-tenant.md) |
| 验收话术 | [agent-test — ENT-02](agent-test.md#ent-02-问数黄金话术预发必跑) |
| 目录索引 | [扩展层设计](README.md) |