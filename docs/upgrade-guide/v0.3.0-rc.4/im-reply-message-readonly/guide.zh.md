---
kind: upgrade-guide
description: "私信代答现在除了既有的搜索、单聊、发送和表情权限外，还要求飞书用户身份权限 im:message:readonly。"
---

# 私信代答消息读取权限

[English](guide.md) | 中文

## 变更

私信代答要求已登录的飞书用户同时授予 `im:message:readonly`，以及 `search:message`、`im:message.p2p_msg:get_as_user`、`im:message.send_as_user` 和 `im:message.reactions:read`。飞书用户身份接口在返回私信正文时，会拒绝缺少 `im:message:readonly` 的授权。已有代答授权若不含该权限，会停止读取私信，直到主人重新授权。

## 迁移

1. 确认飞书应用已开通用户身份权限 `im:message:readonly`。
2. 打开个人设置，进入私信代答并重新授权，使新授权包含 `im:message:readonly`。
3. 确认设置页不再报告缺少必需权限，并且之后的私信可以生成审批卡片。
