# 私信代答

日期：2026-12-15
基线：`deepseek-harness` master
承载插件：`@deepseek-ai/dsh-dm-reply`（`packages/experimental/dm-reply/`）

## 1. 概述

同事发私信给主人，DSH 把这条私信投递到一个专用 IM 会话，让装了「代答 skill」的 agent 自己出草稿并调用 `dm_reply` 工具。工具内部：闲聊短回复直接以本人身份发出；其余走 `ctx.approval.request()`，等主人在 Web/Desktop 客户端点「允许」再发。

插件本身只做三件事：轮询、把私信喂给会话、把工具里的 draftText 通过 lark-cli 以 user token 发出。其它全部是 DSH 现有能力。

## 2. 直接消费的框架能力

本设计不重建以下任何东西，全部由 DSH 现有子系统提供：

| 需要的功能 | DSH 已提供 |
|---|---|
| 拟稿人设 + system prompt + 工具白名单 | `agentPresets` 注册一个 `dm-reply` preset |
| 每同事一个隔离上下文 | `ctx.im.sessions.ensure({ key: 'dm-reply:<peerOu>' })`；`ImSessionSpec.key` 注释即 owner-defined stable key（`conversation:<chatKey>`、`task:<id>`…），im-bundle 的共享单会话只是默认形态，按业务对象分会话是文档化用法 |
| 配置面 UI | 插件 Zod `Config` 自动被设置面板渲染成表单（`ctx.settings`，Schema-derived plugin configuration forms）；`provider`/`model`/`denyKeywords` 等字段零 UI 代码 |
| 同 peer 消息自动排队 | `ImDelivery.mode: 'followup'` + IM 会话 inbox |
| HITL 审批接缝与审计 | `ctx.approval.request()` + `approval/asked` `approval/decided` session 事件；PC 端卡片由 SDK 客户端 `approval/request` 通道现成渲染 |
| 飞书搜信/发信/卡片/按钮回调/本人身份 | lark-cli `lark-im` 与 `lark-shared`：send、search chat history、interactive cards、card callbacks、user versus bot identity；全部是 CLI 子命令，零 REST 手写 |
| 飞书按钮事件进 DSH | vendor adapter-lark 把卡片点击重 emit 为 `im/button` |
| 主人 ↔ bot 私聊与卡片送达 | `ctx.im` 宿主通道 + `dsh-feishu` 长连 adapter |
| 会话级工具围栏 | `ImComposition.restrict: ToolRestriction` |
| Skill 加载与开关 | `ctx.skills` 索引 + 通用 SKILL.md 格式 |
| 配置持久化（白名单、暂停、速率、账本） | `defineDomain` + `domainTable` + Zod |
| 定时器随插件卸载自动清理 | `ctx.effect` |
| 命令行入口 `/dm-reply ...` | `ctx.commands` 注册表 + `dsh-im-session-commands`：会话控制类命令（`/stop` `/clear` `/new` `/status`）与命令幂等回执（重投回放不重算）开箱即用 |
| 定时任务与静默时段 | `ctx.schedule`：持久化定时任务、投递历史、限速；静默/自关闭由模型或命令排 schedule 任务，零新增代码 |
| 模型侧的审批开关 | `ApprovalPolicy: 'ask' \| 'never'` + `setApprovalPolicy(session, ...)` |

扣除以上，插件自写的只剩三块薄胶水，全部落在框架扩展点上：poller（搜私信 + ensure/deliver）、飞书 approval answerer 桥（卡片 + 按钮回调 + TTL，约 50 行）、sendGate（发出前硬检查 + lark-cli 发信）。其余都是配置：preset、storage-domain 表 schema、SKILL.md、cordis.yml。

## 3. 功能范围

### 首期必做

| 编号 | 能力 | 落点 |
|---|---|---|
| C1 | 白名单 | storage-domain `whitelist` 表 + poller 硬过滤 |
| C2 | 用户身份读写 | lark-cli 的 user token；poller 与工具通过 subprocess 调 `lark-cli im ...` |
| C3 | 拟稿隔离 | `ensure` 一个专用 IM 会话 + `restrict.deny` 关掉除 `dm_reply` 外的工具 |
| C4 | 按需授权 | 复用 `dsh-feishu` account；缺 token 时命令给复制行 |
| C5 | 上下文拟稿 | poller 拉同聊最近 ~20 条拼进 deliver content |
| C6 | 按场景确认 | 工具参数里的 `classify`；`confirm` 走 `ctx.approval.request()`，`auto` 直接走 sendGate |
| C7 | 禁答词 | 词表在 cordis.yml；poller 预检 + skill 提示模型 |
| C8 | 不抢话 | sendGate 发出前查同聊最新消息，主人已回则拒发 |
| C9 | 泄密体检 | sendGate 正则（入站 outbound 各一次） |
| C10 | 命令边界 | `im/message` listener 判定 sender === owner 且 chatType === 'p2p' |
| C11 | 正文绑定 | `approval.request({ reason: draftText })` 的 reason 就是最终发送内容；主人所见即所批 |
| C12 | 陈旧拦截 | sendGate 发出前用 lark-cli 复查：入站之后同事有新发言则拒发并告知模型 |
| C13 | 速率上限 | storage-domain `rate` 表；工具入口检查 |
| C14 | 跳过非真人 | poller 过滤 `sender_type !== 'user'` |

### 增强同期

| 编号 | 能力 | 落点 |
|---|---|---|
| E1 | 暂停某同事 | storage-domain `paused` 表；`/dm-reply pause <peer>` 命令 |
| E2 | 附件 | poller 保留 wire，宿主下载至 `ctx.attachments`，观察块内引用 |
| E3 | 授权失败恢复 | poller 检测 `lark-cli auth status`；命令输出可复制 |
| E4 | 静默时段与定时自关闭 | `ctx.schedule` 排任务（持久化、限速、投递历史均已实现），无新代码 |
| E5 | 长期画像账 | compaction 摘要实测不够时再加 `profile` 表 + `peer_note` 工具（§10.3） |

### 可后置

Dashboard 只读列表（`dsh-session-query` / `experimental/session-search` 可直接承载）、已发出消息撤回。

## 4. 整体架构

```mermaid
flowchart TD
  Account["dsh-feishu · lark-cli account（user token）"]
  Poller["DmPoller · ctx.effect · 30s 一轮：白名单 / 去重 / 禁答词预检 / 上下文拼装"]
  Session["IM 会话 · key=dm-reply:peerOu · preset=dm-reply · restrict 只留 dm_reply"]
  Model["agent-loop 拟稿，输出 dm_reply 工具调用（三岔）"]
  Approval["ctx.approval.request() · answerer 弹卡：PC 端 SDK / 飞书卡片+按钮回调+TTL"]
  Gate["sendGate 九查：陈旧复查 / 泄露正则 / 限频 / 幂等"]
  Send["lark-cli im messages create --as user"]
  Owner["主人↔bot 私聊：回执或拒因"]

  Account --> Poller
  Poller -->|"ensure + deliver(followup)"| Session
  Session --> Model
  Model -->|"classify=auto"| Gate
  Model -->|"classify=confirm"| Approval
  Model -->|"拒绝代答：只输出说明"| Owner
  Approval -->|"allowed-once"| Gate
  Approval -->|"rejected / cancelled / 超时"| Model
  Gate -->|"通过"| Send
  Gate -->|"refused + reason（回注模型自纠）"| Model
  Send --> Owner
```

主链路逐步读：

1. dsh-feishu 完成 OAuth 建立 user token；lark-cli 复用该授权。
2. poller 每 30s 以 `--as user` 搜新私信，过白名单/去重/禁答词/静默预检后，为每位同事 `ensure` 专属会话并 `deliver`（mode=followup，id=消息 id）。
3. 会话按 `dm-reply` preset 拟稿，只能调 `dm_reply` 一个工具。
4. `classify=confirm` 先过 `ctx.approval`（主通道飞书卡片，主人点按钮经 `im/button` 回调 `decide`）；`auto` 直进 sendGate。
5. sendGate 复查原私信后以本人身份发出，结果作为工具返回值进入会话；失败只记日志与主人侧通知。

## 5. 拟稿人设预设

在插件里注册一个 preset：persona、组成插件、工具面都在这里声明；SKILL.md 只放知识性指引（如何读 lark-im guide 取上下文）。

```ts
// preset.ts
export const dmReplyPreset: PresetDefinition = {
  id: 'dm-reply',
  name: '私信代答',
  description: '根据同事私信为老板拟稿并按需以本人身份发出。',
  plugins: [
    { name: '@deepseek-ai/dsh-llm-deepseek' },
    { name: './persona' },        // ctx.systemPrompt.context 注入拟稿 persona 段，同 approval:policy 的写法
    { name: './tools' },          // dm_reply
    // 注意：故意不载入 bash/write/edit/im 消息类工具，也不载 ask-user——
    // 后台会话无人应答该工具，疑问应由模型写进卡片的 reason 交给主人。
  ],
}
```

SKILL.md 走插件的 `ctx.skills.registerProvider` 提供（feishu 插件同款），不占 preset 位；知识指引（如何读 lark-im guide）与 persona 分离。

会话创建时通过 `composition.restrict.deny` 兜住运行时；preset 只列白名单，restrict 兜住 preset 之外的默认工具集。

## 6. 私信轮询器

```ts
// poller.ts
export function startPolling(ctx: Context, cfg: ResolvedConfig): void {
  if (!cfg.enabled) return
  ctx.effect((on) => {
    const timer = setInterval(() => void tick().catch(reportTickError), cfg.pollIntervalMs) // 上报只带计数/peerOu/阶段，不带私信正文（§12.1）
    on('dispose', () => clearInterval(timer))
  })
}

async function tick(): Promise<void> {
  const cursor = await readCursor()
  const batch = await larkSearchMe(cursor) // lark-cli im search --as user
  for (const message of batch.items) {
    if (await skip(message)) continue
    const record = await ctx.im.sessions.ensure({
      key: `dm-reply:${message.senderOpenId}`,
      owner: 'dm-reply',
      composition: {
        agentPreset: 'dm-reply',
        cwd: workspaceDir,
        provider: cfg.provider,
        model: cfg.model,
        restrict: { deny: ['bash', 'pwsh', 'read', 'write', 'edit', 'web_fetch', 'web_search', 'im_send', 'im_reply', 'im_send_file'] },
      },
      bindings: [{ chat: ownerChatKey, writable: true }],
    })
    await ctx.im.sessions.deliver(record.sessionId, {
      id: message.messageId,          // 幂等由 IM 会话 inbox 保证
      mode: 'followup',
      content: buildPrompt(message, await larkContext(message.chatId)),
    })
  }
  await writeCursor(batch.latestCreateTime)
}
```

跳过条件（`skip`）：白名单外、非 user 发送者、命中 paused、命中 denyKeywords、已处理过的 messageId、入站体检不通过、本 tick 已有该 peer 更新的一条。

## 7. 代答工具契约

发出只给模型一个工具（§10.3 的画像记注属增强项，首期不存在）。

```ts
// tools.ts
export const dmReply = defineTool({
  name: 'dm_reply',
  description: '以本人身份把 draft_text 回复给指定同事。auto=闲聊直发；confirm=需要主人点确认。',
  parameters: {
    source_message_id: z.string(),
    draft_text: z.string().min(1).max(4000),
    classify: z.enum(['auto', 'confirm']),
  },
  output: {
    schema: z.object({ status: z.enum(['sent', 'refused', 'pending_or_cancelled']), reason: z.string().optional() }),
    render: (_args, value) => [{ type: 'text', text: summarize(value) }],
  },
  async execute({ source_message_id, draft_text, classify }, exec) {
    const peer = await resolvePeer(exec.agent.session, source_message_id)
    if (!peer) return { status: 'refused', reason: 'unknown_source_message' }
    if (classify === 'confirm') {
      const verdict = await ctx.approval.request({
        agent: exec.agent,
        toolName: 'dm_reply',
        reason: `代 ${peer.name} 私信发出：\n\n${draft_text}`,
        signal: exec.signal,
      })
      if (verdict !== 'allowed-once') return { status: 'pending_or_cancelled', reason: verdict }
    }
    const gate = await runSendGate({ peer, draftText: draft_text, sourceMessageId: source_message_id, classify })
    return gate
  },
})
```

模型只调这一个工具，其余交给框架。`classify` 由模型自己填，出错由 sendGate 兜住。

## 8. 出站发送闸门

`runSendGate` 是插件里最主要的自写安全闸，9 步：

1. 白名单 + 未暂停
2. `classify === 'auto'` 但 draft 含金额 / 时间承诺 / 明确"我给你确认"字样 → 降级为需要审批（重新走 approval 或直接拒）
3. 陈旧复查：lark-cli 拉同聊入站之后若同事又有新发言 → 拒发并返回 `refused: stale`，告知模型重新拟稿；主人已亲自回复 → 拒发并 paused
4. 出站泄密正则：路径、内部 id (`ou_` `om_` `oc_` `cli_`)、密钥形态、显式密钥词
5. `rate` 表：小时/日两级
6. 幂等 uuid = sha256(`${source_message_id}|${sha256(normalize(draft))}`)；已发过则直接返回 `sent`
7. 通过 `lark-cli im messages create --as user --receive-id-type open_id --receive-id <peerOu> --content <draft>` 发出
8. 记录 `sentAt` 与 `messageId` 到 storage-domain `sent` 表
9. 主人 ↔ bot 私聊里 `ctx.im.send` 一条简短回执："已代你回复 <名字>"

失败不部分发送；工具返回 `refused` + 原因；audit 完全走 `approval/decided` 与 session log。

## 9. 确认通道与陈旧防护

### 9.1 两条应答通道

`approval/request` 是 waterfall，可叠加多个 answerer，两条共用同一套审计与 outcome 语义：

1. **飞书端（主通道，需写桥）**：一个 answerer listener，收到请求后通过 `ctx.im.send` 向主人 ↔ bot 私聊发一张带按钮的卡片（lark-cli interactive card），监听 `im/button` 事件解析回 outcome，并用定时器 race 出 TTL。主人不在电脑前时在手机上就能批。
2. **PC 端（零代码，但有前提）**：SDK 客户端已实现 `approval/request` 双向通道；answerer 只应答客户端当前查看的会话，而代答会话是后台自建的，所以这条只在主人主动打开对应会话时生效——这正是飞书桥必须存在的原因。

### 9.2 陈旧防护的真实语义

`ImDelivery.mode: 'steer'` 的源码语义是把消息 splice 到下一个 step 边界，**不会中断进行中的工具调用**；因此不存在"新私信自动作废旧卡"的框架机制，防陈旧全部落在发出时刻：

- 审批等待期间同事又发言：approval 仍挂起；主人批准后、真正发出前，sendGate 第 3 步的 lark-cli 复查发现更新 → `refused: stale`，工具结果告知模型，当前 turn 内重新拟稿。旧卡自然被同一 turn 的新请求取代。
- 主人自己回了同事：同上，复查命中 → 拒发并写入 `paused`。
- 原消息撤回：poller 观察到 `deleted` → 写入 `paused`；已在途的请求由发出前复查兑现。
- 卡片 TTL：飞书 answerer 内部 race 一个超时，超时返回 `cancelled`；不依赖客户端连接状态。

代价是一次额外的 lark-cli 读请求，换来的是"发出那一刻的新鲜度"，比任何异步扫描器都强。

## 10. 配置与持久化

### 10.1 插件配置

```ts
interface DmReplyConfig {
  enabled: boolean
  pollIntervalMs?: number         // 默认 30000
  rateLimitPerHour?: number       // 默认 6
  rateLimitPerDay?: number        // 默认 50
  provider: string
  model: string
  agentPreset: string             // 默认 'dm-reply'
  denyKeywords: string[]          // 默认 []；部署可变，词表本体在这里
}
```

`enabled` 默认 false；`provider` / `model` / `agentPreset` 走 cordis.yml，不允许代码内写死。

### 10.2 持久存储表

```ts
export const dmReplyDomain = defineDomain({
  name: 'dm_reply',
  version: 1,
  tables: {
    whitelist: domainTable<string, { openId: string; name: string }>(z.object({ openId: z.string(), name: z.string() })),
    paused:    domainTable<string, { untilMs: number | null; reason: 'owner_replied' | 'manual' | 'recalled' }>(...),
    rate:      domainTable<'hour'|'day', { slotStartMs: number; count: number }>(...),
    sent:      domainTable<string, { sourceMessageId: string; sentAtMs: number; outgoingMessageId: string }>(...),
    cursor:    domainTable<'poll', { iso: string }>(z.object({ iso: z.string() })),
  },
})
```

草稿**不落表**——它是 session 事件。

### 10.3 每位同事的小账本

多同事并行时，每个同事的状态首期分两层承载，不用 per-peer 目录：

| 层 | 存什么 | 承载 |
|---|---|---|
| 对话账 | 往来历史、拟稿推理、审批结果、发出回执 | 该 peer 专属会话的 session log：`sessionPersistence` 重启重放，`compaction` 把久远对话压成摘要喂给模型。账本按人分册是 `key: dm-reply:<peerOu>` 分片的直接推论，隔离不靠约定 |
| 硬事实账 | 幂等键、速率计数、暂停、轮询位点 | §10.2 的表；只有 poller/sendGate 读，模型看不到 |

若运行后发现 compaction 摘要磨掉了反复需要的长期背景（同事偏好、历史承诺），再增强：加 `profile` 表（key=peerOu，值为模型维护的要点列表）+ `peer_note` 工具（无 key 入参，锁会话自身 peer），不放开文件写。`/new` 重置会话只清对话账，硬事实不受影响。

## 11. 会话命令面板

会话控制直接复用 `dsh-im-session-commands`：主人 ↔ bot 私聊绑定着 dm-reply 会话，`/stop`（中断拟稿 turn，连带取消在途 approval）、`/new`（重置拟稿上下文）、`/status`（队列与最后活动时间）开箱即用，命令回执已持久化。粒度限制如实声明：这些命令作用于绑定该 chat 的全部会话，多同事并行时 `/stop` 会停掉整组代答而非单人。插件只注册 `dm-reply` 前缀的业务子命令：

```text
/dm-reply on <邮箱|ou_…>  /dm-reply off
/dm-reply status          /dm-reply auth
/dm-reply pause <ou_>     /dm-reply resume <ou_>
/dm-reply keywords
```

禁答词本体走 cordis.yml 的 `denyKeywords` 配置（部署可变项的正确承载位），`keywords` 命令首期只展示生效列表；运行时增删留待增强。

`status` 输出最近一次 sendGate 失败原因与 pending approval 数量（`approval/asked`/`approval/decided` 事件对已能投影出未决项）；涉及私信摘要的内容一律截断脱敏。

## 12. 安全保证

### 12.1 防串台与保密

串台有三条攻击路径，每条对应一层不依赖模型自觉的防线：

| 攻击路径 | 防线 | 为什么堵得住 |
|---|---|---|
| 模型把 A 的内容写进给 B 的回复 | **上下文物理隔离**：每 peer 独立会话，agent 可见上下文就是自己那条 session log | B 的私信从未出现在 A 会话的请求里，不是"被告知别说"，是根本不知道；compaction 摘要与附件（`ctx.attachments`）同样按会话归属，不跨账本 |
| 模型伪造参数指错人 | **身份来自会话而非模型**：收件 peerChatId/peerOu 由会话 key `dm-reply:<peerOu>` 派生；`dm_reply` 校验 `source_message_id` 属于本会话已接入的私信集（从 session log 的 deliver 记录投影，无新增存储） | 模型能影响的只有 draft 正文；发送目标在工具内无入参可填，伪造即 `refused: unknown_source_message` |
| 拟好的正文夹带他人信息/内部数据 | **出站三查**：denyKeywords → sendGate 正则（路径、`ou_` `om_` 内部 id、密钥形态）→ 主人人工审批 | 前两条机器硬拒；最后一条"所见即所批即所发"，answerer 独立于模型 |
| 他人私信进运行日志 | **日志面约束**：poller 异常上报只允许结构化计数与错误类（条数、peerOu、失败阶段），禁止 dump lark-cli 原始响应——search 结果天然混着多人的私信摘要，这条路径不经模型 | 日志可被导出/随反馈上传，必须在写入点截断而不是消费点过滤 |
| 同实例其他登录用户看到代答会话 | **归属声明为约束而非默认**：dm-reply 会话必须落入既有的 owner-private 可见性类（受会话归属围栏约束），非 owner 租户在会话列表与详情均不可见 | 可见性是仓库已有机制，但多用户 `dsh web` 部署下必须显式配置并纳入验收，不能碰运行默认值 |

两条坦白的边界：私信正文会进入配置的模型 provider（任何 AI 代答的固有面，开 `enabled` 前需接受 provider 可信度）；session log 落盘在主人本机 DSH home，信任等级与主人自己的聊天记录相同。

### 12.2 其余威胁

| 威胁 | 机制 |
|---|---|
| 模型越权发消息 | 会话 `restrict.deny` 关掉 `im_send` 等；`dm_reply` 是唯一出口，工具内再跑 sendGate 与 approval |
| 模型自批 confirm | `classify` 由工具内部再判定一次；`confirm` 一定经过 `ctx.approval.request`，客户端 answerer 独立于模型 |
| 看 A 发 B | §12.1 第二层：目标由会话派生，`source_message_id` 不在本会话已接入的私信集内即拒 |
| 主人看到的与发送的不一致 | approval reason 里的 draft 与 sendGate 发送的是同一个字符串 |
| 等待期同事又发新私信 | sendGate 发出前复查 → `refused: stale`，同一 turn 内重新拟稿 |
| 主人自己回了 | poller 观察到本人在该 chat 已发言 → paused |
| 原私信撤回 | lark 搜索结果的 `deleted` 字段 → paused |
| 未开授权 | poller 启动检测，`/dm-reply auth` 给复制行 |
| 敏感词入站 | poller 直接跳过，只落一句主人可见说明 |
| 敏感词出站 | sendGate 正则；工具返回 `refused` 让 agent 重拟 |
| 狂发 | rate 表硬拒 + 每小时新私信拟稿上限 |

## 13. 验收用例

| 编号 | 场景 | 期望 |
|---|---|---|
| K1 | `classify: 'confirm'` 且主人在客户端点「允许」一次 | 飞书以 user 身份发出该 text |
| K2 | `classify: 'confirm'` 且主人点「拒绝」 | `pending_or_cancelled: rejected`；无飞书调用 |
| K3 | 等待 approval 期间同 peer 有新私信 | 主人批准后发出前复查命中 → `refused: stale`，当前 turn 内重新拟稿 |
| K4 | 同一 `source_message_id` 重复调用 `dm_reply` | 幂等 uuid 命中 → 返回 `sent`，无二次调用 |
| K5 | `classify: 'auto'` 但 draft 含"我确认给你 5 万" | sendGate 降级要求 approval |
| K6 | 一小时内第 7 次成功发送 | `refused: rate_hour` |
| K7 | 入站 bot 或非 user | poller 不投递 |
| K8 | 白名单为空 | poller 不启动 |
| K9 | draft 含 `/Users/xxx/` 或 `sk-...` | sendGate `refused: egress` |
| K10 | 模型在会话内调 `bash` | restrict.deny 硬拒 |
| K11 | 模型在会话内调 `im_send` | restrict.deny 硬拒 |
| K12 | lark-cli 未授权 | poller 跳过 + 一次 `/dm-reply auth` 提示；不崩溃 |
| K13 | 主人在同事↔主人 chat 里已亲自回复 | 下一条 poller tick 里该 peer 被写入 paused |
| K14 | 原私信被撤回 | 同上 |
| K15 | 拒答词命中 | poller 直接跳过；主人会话落一句 "已跳过 X 的私信（原因）"，无 agent turn |
| K16 | A 会话的模型把 B 的 `source_message_id` 传给 `dm_reply` | 不在本会话已接入的私信集（session log 投影）内 → `refused: unknown_source_message`，无 approval 无发送 |
| K17 | （启用画像增强后）模型尝试读 B 的画像 | `peer_note` 无 key 入参，结构上只能访问会话自身 peer |
| K18 | poller tick 抛错 | 日志行只含计数/peerOu/阶段，不含任何私信正文与原始响应 |
| K19 | 多用户 `dsh web` 实例，非 owner 用户查看会话列表/尝试访问 dm-reply 会话 | 会话归属 owner-private，列表不可见、详情越权拒绝 |

## 14. 落地阶段

| 阶段 | 交付 | 状态 |
|---|---|---|
| 文档 | 本设计定稿 | 当前 |
| 首期 | Poller + preset + `dm_reply` 工具 + sendGate + storage-domain + `/dm-reply` 命令 | 待实现 |
| 首期 | 飞书 approval answerer 桥（卡片 + `im/button` 回调 + TTL） | 待实现 |
| 增强 | 附件、静默时段（`ctx.schedule` 配置化） | 可选 |

## 15. 风险与限制

- 飞书 as_user 发信带「由应用发送」角标，属官方行为
- user-token 搜索有索引延迟；`pollIntervalMs` 越小越容易撞限流
- Poller 硬过滤前 user-token 搜索短暂可见更广结果，必须先过滤再拉正文
- 私信正文进入模型 provider；仅支持单 owner；多 owner 需另设计
- `approval.request` 等待期长（主人不在）会挂住 agent turn；飞书 answerer 的 TTL race 是主兜底，超时返回 `cancelled`

## 16. 名词说明

| 说法 | 指的是 |
|---|---|
| peer | 一位同事，用飞书 open_id 标识 |
| ownerChatKey | 主人 ↔ bot 私聊的 DSH `ImChatKey`（形如 `lark:cli_xxx\|oc_xxx`） |
| classify | 模型给工具的标注：`auto` 直发；`confirm` 走 approval |
| sendGate | `runSendGate`，插件自写的发出前检查清单函数 |
| user-token | 主人本人身份换取的飞书 access token；用于搜/读/发私信 |
| preset | DSH `AgentPreset`：agent 系统提示 + 组成插件的具名配置 |
