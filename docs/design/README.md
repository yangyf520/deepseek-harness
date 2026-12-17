# 扩展层设计

面向维护者的设计说明：文件名与 `cordis.patch.yml` 中的 **插件 id** 一致（如 `audit-review.md` ↔ `id: audit-review`）。同目录下 [agent-test.md](agent-test.md) 为企业 Agent 验收用例。不替代 [docs/subsystems/](../subsystems/README.zh.md) 与各包 README。

## 文档范围

| 纳入范围 | 排除范围 |
|---|---|
| 下列插件的设计、组合关系与企业 E2E 用例 | 上游 Harness 核心插件（除非 patch 接线不同） |
| 重构与扩展检查清单 | 逐行走读源码 |

默认部署：`packages/bundle/web-app/cordis.patch.yml`（`DSH_MULTI_TENANT=false` 可关多租户）。

## 企业问题 ↔ 设计 ↔ 代码

阅读顺序：**验收场景**（[agent-test.md](agent-test.md) 的 `ENT-*`）→ **插件设计**（本目录各 `*.md` 的问题背景、接缝、不变量）→ **实现**（包入口 + patch 配置）。单插件文档第 1 节写企业侧「要解决什么」，第 3～5 节写 Cordis 接缝与配置键，与代码同构；细节走读以各包 `src/index.ts` 为准。

| 企业关切 | 验收场景 | 插件 id | 实现入口 | patch / 环境变量（摘录） |
|---|---|---|---|---|
| 公司账号登录、全站门控 | ENT-01、08 | `auth-gate` | [packages/host/auth-gate/src/index.ts](../../packages/host/auth-gate/src/index.ts) | `AUTH_CHANNELS` / `OAUTH_*`、`SUPER_ADMIN_USERS`、`DSH_IDENTITY_SECRET` |
| 员工数据互不可见、工具围栏 | ENT-03、04、07 | `auth-tenant` | [packages/host/auth-tenant/src/index.ts](../../packages/host/auth-tenant/src/index.ts) | `DSH_MULTI_TENANT`（默认开） |
| 口语问数（本月新客户、在招岗位等） | ENT-02 | `mcp-gateway` + `auth-tenant` | [packages/mcp/mcp-gateway/src/index.ts](../../packages/mcp/mcp-gateway/src/index.ts) | `MCP_GATEWAY_*`；话术见 agent-test Q1/Q2 |
| 合同/制度审计与人工采纳 | ENT-05 | `document-tools`、`wiki-tools`、`audit-review`、`ui-audit-review` | [document-tools](../../packages/tools/document-tools/src/index.ts)、[wiki-tools](../../packages/tools/wiki-tools/src/index.ts)、[audit-review](../../packages/audit/audit-review/src/index.ts) | patch 启用上述行；准则目录 `.wiki/` |
| 研发推送与 git 安全 | ENT-06 | `git-guard` + `auth-tenant`（Shell） | [packages/guard/git-guard/src/index.ts](../../packages/guard/git-guard/src/index.ts) | `protectedBranches`（包配置）；成员 Shell 见 auth-tenant `tools/pre-execute` |
| 可选 SQL 直连（与企业网关二选一） | — | `tool-db` | 见 [tool-db.md](tool-db.md) | patch **默认 disabled** |

完整场景步骤与 `EXT-*` 分解见 [agent-test.md §2、§2.1](agent-test.md)。

## 文档索引

| 文档（插件 id） | 类型 | 内容摘要 |
|---|---|---|
| [auth-gate](auth-gate.md) | 设计 | OAuth、HTTP 门控、`ctx.authIdentity` |
| [user-settings](user-settings.md) | 待飞书联调 | 头像面板、个人功能设置页、私信代答开关与飞书扫码授权 |
| [auth-tenant](auth-tenant.md) | 设计 | 租户目录、fs/session、Remote 与工具守卫 |
| [mcp-gateway](mcp-gateway.md) | 设计 | 企业 MCP 网关 OAuth 与虚拟服务挂载 |
| [audit-review](audit-review.md) | 设计 | 审计投影、`audit_write`、审查 UI |
| [git-guard](git-guard.md) | 设计 | Shell git 安全策略 |
| [tool-db](tool-db.md) | 设计 | 可选 SQL 工具（patch 默认禁用） |
| [wiki-tools](wiki-tools.md) | 设计 | `.wiki` 准则读写 |
| [document-tools](document-tools.md) | 设计 | docx 转换与分析 |
| [im-reply](im-reply.md) | 待飞书联调 | 按联系人范围代答、主人确认后以本人身份发出 |
| [knowledge](knowledge.md) | 待飞书联调 | Web 与私信共用的知识问答、飞书检索、资料发布权限与租户隔离 |
| [agent-test](agent-test.md) | **测试** | 企业场景 `ENT-*` + 技术用例 `EXT-*` |

测试分层：L1 包内单测、L2 `pnpm test --filter`、L3 见上表（手工）。改设计不变量时同步更新对应用例预期。

## 相关制品

| 相关制品 | 用途说明 |
|---|---|
| [cordis.patch.yml](../../packages/bundle/web-app/cordis.patch.yml) | 插件 id 与加载顺序 |
| [ext-dev-docs](../../.agents/skills/ext-dev-docs/SKILL.md) | 需求 / 测试文档模板 |

## 维护约定

设计页与 `packages/` 实现同步更新；单包配置细节以包 README 为准。