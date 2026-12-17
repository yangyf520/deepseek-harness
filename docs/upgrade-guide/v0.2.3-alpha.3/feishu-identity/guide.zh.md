---
kind: upgrade-guide
description: 缺少应用和组织标识的飞书登录 Cookie 无法继续使用。
---

# 飞书账号绑定

## 变更

Web 登录需要新 Cookie。英文名或工号相同不能在不同 Open ID 之间转移工作区。CLI 登录仅申请基础身份权限，不申请全部业务权限。

## 迁移

1. 在 OAuth 回调配置的主机上打开 `/auth` 重新登录，核对个人工作区。如果 Open ID 已变更，请管理员核实归属后再迁移文件。
2. 在个人设置中按需授权文档或私信代答。开启代答前核对账号。独立 CLI 工作流可用 `lark-cli auth login --scope <scopes>` 申请已获准的权限。
