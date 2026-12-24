# auth-gate — 设计

| 文档属性 | 说明 |
|---|---|
| 文档状态 | 已采纳 |
| Cordis 插件 id | `auth-gate` |
| 相关包名 | `@deepseek-ai/dsh-host-auth-gate` |
| 更新日期 | 2026-11-30 |

## 1. 问题背景

- **要解决的问题：** Web 部署需企业 OAuth 登录、全站 HTTP 门控，以及可供其他插件使用的请求身份接缝。
- **设计约束：** 角色由服务端 `adminUsers` 裁定；Cookie 格式仅本插件可解析。

## 2. 决策摘要

提供 OAuth 多渠道登录、签名身份 Cookie、`ctx.authIdentity` 服务，并在 `webserver/request` 瀑布中强制未登录访问跳转 `/auth`。与 [auth-tenant](auth-tenant.md) 配合：本插件只回答「谁在用浏览器」，不做过户隔离。

## 3. 架构设计

飞书登录申请 `contact:user.base:readonly`、`contact:contact.base:readonly`、`contact:user.employee_number:read`、`contact:user.department:readonly` 和 `contact:department.base:readonly`。网页登录回调须在发起浏览器内完成，使用同一主机名；新登录会替代该浏览器尚未完成的登录。服务端通过 `user_info` 取得组织和 Open ID。签名 Cookie 包含应用和组织，不包含访问令牌，也不包含工号和部门。`/auth/me` 返回的工号和部门由该账号已登记的飞书资料读取，未登记或读取失败时这些字段缺省。应用切换后需重新登录。个人设置的私信代答使用飞书设备授权页，见[个人设置](user-settings.md)。`/auth/login/feishu?reply=` 在没有身份 Cookie 时凭未过期的授权请求继续；若请求带有身份 Cookie，该身份必须与主人一致。完成后仍核对该飞书账号的 Open ID 和组织。未配置 `channels` 时，`OAUTH_APP_ID` 与 `OAUTH_APP_SECRET` 同时存在即启用飞书渠道，回调地址取 `OAUTH_REDIRECT_URI`，默认 `http://127.0.0.1:3080/auth/callback/feishu`。

```mermaid
flowchart LR
  Browser --> WebServer
  WebServer --> Gate["webserver/request"]
  Gate --> OAuth["/auth/*"]
  OAuth --> Cookie["dsh-identity"]
  Cookie --> Seam["ctx.authIdentity"]
```

### 路由与接缝

内置 OAuth 预设：`feishu`、`dingtalk`、`wecom`、`wechat-scan`（`OAUTH2_PRESETS`）。每渠道可覆盖端点 URL；密钥支持 `appSecret` 或 `appSecretRef`。

| 路由或接缝 | 职责说明 |
|---|---|
| `webserver/request` 瀑布 | 已配置渠道时：无身份 Cookie 且非 `/auth/*`、`/favicon.ico`、`/manifest.webmanifest` → 302 `/auth`；有身份但 browser-session 失效 → 同源文档导航到 `authenticatedUrl`（`stalledEntryRedirect`），以便随后请求带上 `SameSite=Strict` 会话 Cookie |
| `/auth` | 多渠道路由页；仅一渠道时客户端直达该渠道登录 |
| `/auth/login/:id` | 发起 OAuth state，重定向提供商 |
| `/auth/callback/:id` | 换票、拉 userinfo、签发 HMAC Cookie `dsh-identity`（含 `issuedAt`） |
| `/auth/me` | 当前 `GateIdentity` JSON，附该账号已登记飞书资料里的工号与部门；未登录 401 |
| `/auth/complete` | 已有身份 Cookie 时用同源文档导航带 launch token 重进应用；身份提供商回跳形成的重定向链上，303 不会带上 Strict 会话 Cookie |
| `/auth/logout` | 清除身份 Cookie，302 登录页 |
| `AuthIdentity` | `userOf`、`claimsIdentity`、`enforcing` |
| `webserver/index-inject` | `__DSH_IDENTITY__`（`loginHref`、`loginLabel`） |

角色解析：仅 `adminUsers` 匹配 `employeeId` 或 `userId`（不用 `displayName`）。

**强制登录：** `channels` 为空或无一完整 OAuth 配置时 `gateActive=false`，`enforcing()` 为 false（匿名可进 HTTP；与 auth-tenant 同开时 load warn）。

## 4. 配置说明

| 配置来源 | 配置键名 |
|---|---|
| 环境变量 | `AUTH_CHANNELS`，或 `OAUTH_*` / `LARK_*` + `SUPER_ADMIN_USERS` + `DSH_IDENTITY_SECRET` |
| `cordis.yml` | `channels`、`adminUsers`、`identitySecret`、`identityCookieMaxAgeSec`、OAuth 超时与 state 上限 |

## 5. 设计不变量

1. 其他插件**禁止**解析 `dsh-identity` 或自行授予 `admin`。
2. 展示名、英文名**不得**用于 `adminUsers` 匹配。

## 6. 扩展清单

| 变更场景 | 涉及模块 |
|---|---|
| 新增 OAuth 渠道 | `OAUTH2_PRESETS` + 渠道配置 + 回调 URL 注册 |

## 7. 相关链接

| 链接类型 | 目标链接 |
|---|---|
| 租户隔离 | [auth-tenant](auth-tenant.md) |
| 目录索引 | [扩展层设计](README.md) |
