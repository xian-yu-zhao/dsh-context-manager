# 转录同步（Transcript sync）设计说明

> 适用版本：`@xian-yu-zhao/dsh-context-manager` 1.9.0
> 证据行号来自 DSH 0.2.2-rc.5 的 asar 源码（`@deepseek-ai/*`），只读引用；改版后若行号漂移，以函数/类型名为准。

## 1. 要解决的问题

1.8.x 的删除只作用于**模型表面（surface）**：墓碑是一条空 `developer/message` 的表面替换，模型请求不再包含它，但聊天转录（chat transcript）仍按历史事件渲染，所以「删掉的行还在眼前」。更糟的是两个具体瑕疵：

- 墓碑本身会被渲染成一行空的上下文（context）行；
- 恢复 developer 消息后，原位置出现「原始行 + 恢复副本」两行重复。

1.9.0 新增**转录同步**：把「已被删除 / 已被遮蔽」的行从聊天转录里一并隐藏，恢复后按语义重现。默认开启，可通过 patch 配置关掉回到 1.8.x 现状。

**边界：只改客户端渲染。** 会话日志、模型 surface、墓碑、持久队列、ack、台账、`compact` 语义全部不受影响——隐藏只是不显示，不改数据。

## 2. 为什么必须走 `exclusive` Definition

转录只渲染 `surfaceOp === 'append'` 的 append-origin 事件，不应用 `replace`（`dsh-session/src/surface.ts:78-93`）。所以标准 Definition 的 `match` 拿不到「我要隐藏」这种能力，只有官方 `ctx.uiConversation.events.register` 的 `exclusive` claim 能把事件从同一 target 的其他 Definition 与 fallback 手里夺走：

- 契约：`contract/conversation.ts:8-21`；分发：`assembler.ts:583-623`；注册（幂等 disposer、target + buildViewNode 必须同时声明）：`event-registry.ts:24-32,111-117`；`buildViewNode()` 返回 `null` 即不可见（`conversation.ts:272`）。
- claim 先于 acceptance，且与注册顺序无关；同 target 双 claim 抛错。
- **`match(event)` 既没有 sessionId，也没有 Context / history**（`contract/conversation.ts:210,217-222`；`SessionEvent` 形状 `dsh-session/src/types.ts:506-529`），Definition 注册表本身**全局唯一**（`assembly.ts:221-273`，所有会话共享）。⇒ 匹配**只能**按消息 UUID / 工具 callId，**绝不能按 seq**（seq 逐会话从 0 起，跨会话必然撞车）。

## 3. 隐藏键

隐藏集只有两个集合：

- `ids`：消息 UUID。位置——`user/message` → `data.id`；`developer/message`、`assistant/message`、`tool/result`、`system/message` → `data.message.id`（均为 `randomUUID`）。
- `callIds`：工具调用 id。`tool/call` → `data.callId`（全局唯一）；`tool/result` → `data.message.source.callId ?? data.message.toolCallId`；`tool/ptc-dispatch-start` / `tool/ptc-dispatch` → `data.rootCallId`。

`match` 只做集合查表，O(1)、零分配、绝不 throw；命中返回 `{ id: 该 UUID 或 callId, role: 'start', exclusive: true }`，kind 固定 `context-manager-transcript-hide`，target `chat`；`start` / `update` 返回平凡 state，`buildViewNode: () => null`。

## 4. 隐藏规则（lead 拍板的 P1「镜像模型 surface」）

1. **墓碑恒隐藏**：全日志扫描本插件墓碑（`isTombstone`，含 legacy `kind: message-manager`），其 `data.message.id` 进 `ids`。这同时修掉 1.8.x 的「空 context 行」瑕疵——墓碑是 `replace` 源，没有 append 过滤的 `developerMessageDefinition.match`（只看 `type === 'developer/message'`，`dsh-client-ui-chat/src/client/conversation-nodes/message.ts:162-173`）会把它渲染成空行。
2. **developer 恢复副本恒隐藏**：`replace`-origin、`startSeq === endSeq`、`sourceEventSeqs` 含某墓碑 seq 的 `developer/message`（`restoreOne` 的 developer 分支写入形状，见 `index.js` 的 `restoreOne`）。原位置因此只剩「原始行」一行。
3. **被遮蔽原始行**：只对**仍在 surface 上**的墓碑做，沿 `sourceEventSeqs` 链式解引用到 append-origin 行（`visited` 去环、`maxChainDepth = 8`，超限置 `uncertain`）：
   - `user/message` → `data.id` 恒进 `ids`（user 的 `messageDefinition.match` 有 append 过滤，`message.ts:85-92`，恢复副本天然不渲染）；
   - `developer/message` → `data.message.id` 恒进 `ids`；
   - `assistant/message` → `data.message.id` 进**候选**，受第 5 节整轮门控；
   - `tool/result` → callId 进**候选**，受第 6 节恢复释放。
   - 链式目标本身仍是 `replace`-origin（恢复副本 / 旧墓碑 / compaction）时继续下钻；目标不在 surface 上（无 `surfaceOp`）忽略；目标不在输入窗口记 `missingSeqs`。
4. **不隐藏**：user 恢复副本（宿主本就不渲染）、assistant 恢复副本（append-origin 新 UUID，末尾可见）、`assistant/live-chunk`、`llm/retry`、`step/start`、turn 边界、非本插件 kind 的空 developer 消息、compaction 写入的 `replace`。

## 5. assistant 整轮门控（R1 副作用的安全组合）

claim `assistant/message` 有真实副作用：assistant 行节点键是 `turn:step`（`assistant.ts:303-317`），`settleMessage` 用最后一条结算覆盖整行（`assistant.ts:173-188,271`）。整行被 claim 后 `state.final` 为空 ⇒ `turn-process` 的 `answerAnchorSeq = null`（`turn-process.ts:157-186`）会把整轮折叠成空壳「工作了 X 秒」，`turn-tail` 的 `closing = findLast(hasText)`（`turn-tail.ts:70-77`）还会把复制/反馈绑到更早的消息上。

因此候选 assistant UUID **只有整轮全覆盖**才进 `ids`：

- 对该 assistant 所属 `data.turn`，收集 window 内**全部** append-origin `assistant/message`；
- 当且仅当这些 UUID **全部**已在候选集里（即都被生效墓碑遮蔽）才隐藏该轮 assistant；否则该轮 assistant 全部保留可见（局部删 = 转录与 surface 有意不一致，零 glitch）；
- **截断守卫**：该 turn 的 `turn/start` 不在 window（`hasMore` 截断、turn 不完整）时保守跳过。

## 6. 工具组与 callId 释放

工具行的节点键是 `String(callId)`（`tool.ts:295-314`），`tool/call`、`tool/result`、`ptc-dispatch` 共享同一上下文；单独 claim `tool/result` 会留下「永远运行中」的行（`tool.ts:332-352`），所以必须 `call + result` 成对按 callId 认领。

恢复工具组时，末尾重放的 `tool/call` **复用原 callId**。一个 callId 可能由多个墓碑贡献（原始删除、恢复后再删、detached 等），故按「**任一贡献墓碑未被 assistant 恢复**则认领」聚合，而非只看首个来源墓碑：

```
candidateCallIds: callId → { tombstoneSeqs: Set<贡献墓碑>, toolSeqs }
finalCallIds = { callId | ∃ T ∈ tombstoneSeqs，T 未被 assistant 恢复
               （surface 上不存在 message.id 前缀 'restored-assistant-<T.seq>-' 的副本）}
```

「未被 assistant 恢复」既包括「仍在 surface」也包括「detached（被 compaction 等外层 replace 吞掉但无恢复证据）」——两者删除都仍生效，与第 7 节被遮蔽原始行的 detached 处理一致。只有当**所有**贡献墓碑都被 assistant 恢复时才释放 callId。释放后，原始事件与重放事件折叠成**一条**工具行（显示重放结果），不重复、不丢失。`tool/result` 的 UUID 不进 `ids`——工具行完全由 callId 认领覆盖。

## 7. 恢复语义（P1 核心）

「原始行隐藏与否，只取决于遮蔽它的墓碑是否仍在 surface 上」。实现里用两个证据集合：

- `restoredByCopy`：`T.seq` 其中 surface 上有 `assistant/message` 的 `parseRestoredTombstoneId(id) === T.seq`；
- `restoredInPlace`：`T.seq` 其中 surface 上有 `R` 满足 `replace` + `startSeq === endSeq === T.seq` + `sourceEventSeqs` 含 `T.seq`。

- restore user / developer → `restoredInPlace`，原始行原位重现（developer 副本被恒隐藏，故只见一行）；
- restore assistant text → `restoredByCopy`，末尾副本（新 UUID、append-origin）可见，**原始行仍隐藏**；
- restore 工具组 → `restoredByCopy`，callId 释放 ⇒ 工具行以重放事件重现一条。

**detached 墓碑**：墓碑已不在 surface 但**无恢复证据**（被 compaction 等外层 `replace` 吞掉）时删除仍然生效，其遮蔽目标继续隐藏；只有被原位恢复 / assistant 恢复的墓碑才释放。缺 `sourceEventSeqs` 的墓碑只自隐（`degradedTombstoneSeqs`），不猜。

## 8. 只监视活动会话

主视图一次只渲染一个会话，所以隐藏集只由**活动会话**（`ctx.uiSession.adapter.current`，HostObservable，`getSnapshot().key` 为 SessionId 或 undefined；`dsh-client-ui-session/src/client/index.ts:320-324,460-475,605-616`）的 window fold 得出。`sessions.binding(id)` 不延长生命周期（`contract/sessions.ts:163-168`），会话增删/切换靠 `sessions.list` 快照变化重解析。

- 切换会话：重新 fold 新活动会话 + 重注册 Definition。fork 子会话切过去时它的 fold 里没有墓碑 ⇒ 隐藏集空 ⇒ 行自然重现——**不需要** R2 提议的「多会话保守规则」（那会让父会话的删除被子会话在场阻塞）。
- 残余：切换瞬间旧隐藏集可能短暂作用于新会话窗口，re-fold + rebuild 后纠正；多视图同屏（当前产品没有）需未来重审。

## 9. 开关：`syncTranscript` + settings 记录通道

零依赖插件没有官方「宿主 config → 客户端」通道：remote 命名空间 codegen 硬编码、Settings 需要 Config schema、`dsh.client` 清单没有 config 字段。因此开关值走**会话日志 plugin 记录**：

- 类型 `plugin:context-manager/settings`，`data = { syncTranscript: boolean }`，与 pending / ack / batch 同款：`appendPluginRecord` 免 open turn/step，只增不改。
- 宿主读 patch config（`apply(ctx, config)` 第二参；无 Config schema 也能读），`syncTranscriptEnabled(config)`：**只有 `syncTranscript === false` 才关**，缺省 / 非法值一律开（非法值 `ctx.logger?.warn`）。
- 宿主写侧 `ensureSettingsRecord(ctx, session, enabled)`：写前扫该会话最新一条本类型记录，值相同则不写；再加 per-ctx `Map<sessionId, boolean>` 缓存，跨重载不重复打戳。触发点：`apply` 的 `ctx.effect` 对 `ctx.sessions.list()` 每个 live session 打戳 + `agent/created` 对新 session 打戳。
- 客户端 `readTranscriptSettings(entries)` 读**最新**（seq 最大）一条，兼容 legacy `plugin:message-manager/settings`；无记录 = 默认开；`false` ⇒ 不注册 / 注销 Definition；非法 `data` 忽略。
- 隐藏 helper `hiddenTranscriptEntries(input, options)` **完全不感知开关**（开关只决定是否 register）。改 patch 需宿主 entry 重载（`set_plugin` 禁用→启用）后重新打戳，客户端经同一 window 订阅在下次 append 时感知，无需刷新页面。
- 墓碑 / surfaceOp / 模型上下文 / 台账 / compact / 队列 / ack 语义完全不受开关影响。

## 10. 代码落点与漂移守卫

- 共享 region `// #region shared:hidden-transcript`：`core.js` 定稿并统一 `export`；`client.js` 逐字节内联同一 region（经典 script，region 内不能出现 `export`；客户端 bundle 只解析模块表，**不能** `import` / `require` core.js——`dsh-client-modules/src/client/system.ts:15-19,327-349`、`manifest.ts:383`）。
- `test/shared.test.mjs` 用逐字节比较钉住两份 region 相等，并钉住每个共享函数恰好一份、`core.js` 导出表、`package.json` 的 `dsh.client.inject` 与 `client.js` 的 `apply` inject。
- 宿主侧 `index.js` 只做两件事：import `isTombstone`（不再本地手写 duplicates）+ 写 settings 记录。墓碑、队列、ack、restore、compact、台账、`deleteMessages` / `deleteTurns` 逻辑一行未动。

## 11. 残余限制（如实写在 README 里）

- 失败的整轮（`llm/retry` 无消息 UUID，`match` 也没有 sessionId，按轮号认领会跨会话误伤）不认领，可能留一个空壳进程行；
- 隐藏是**行级**的：工具组的 callId 覆盖整行，不覆盖 step 粒度；
- 切换会话瞬间旧隐藏集短暂作用；
- fork 子会话要「切过去」才按自己的 fold 恢复；
- 不认领 `live-chunk`：插件队列闸门禁止删除正在流式的 step（`touchesOpenStep` → 排队到下次请求），墓碑落地时目标 step 早已结算、transient 已回收，闪现窗口实际不存在；
- 其它插件若也 claim 同一 target 会撞车：注册 try/catch 降级为「不隐藏 + warn」，不冒泡主插件（本机 profile 13 个插件目前零 `exclusive` 使用）。

## 12. 证据行号索引

| 结论 | 证据 |
|------|------|
| 转录只渲染 append-origin | `dsh-session/src/surface.ts:78-93` |
| developer match 无 append 过滤 | `dsh-client-ui-chat/src/client/conversation-nodes/message.ts:162-173` |
| user match 有 append 过滤 | 同上 `message.ts:85-92` |
| assistant 节点键 `turn:step` / 结算覆盖 | `assistant.ts:303-317`、`:173-188,271` |
| assistant → turn-process 空壳 / turn-tail 绑错 | `turn-process.ts:157-186`、`turn-tail.ts:70-77` |
| 工具节点键 = callId；toolDefinition.match | `tool.ts:295-314`、`:332-352` |
| 会话层强制 `toolCallId === source.callId` | `dsh-session/src/index.ts:377-385` |
| exclusive 契约 / 分发 / 注册 / null 视图 | `contract/conversation.ts:8-21`、`assembler.ts:583-623`、`event-registry.ts:24-32,111-117`、`conversation.ts:272` |
| match 无 sessionId / 无 history；Definition 全局唯一 | `contract/conversation.ts:210,217-222`、`assembly.ts:221-273` |
| rebuild 全窗口重放 | `assembly.ts:229-244,251-272`、`assembler.ts:383-386` |
| 客户端 bundle 不能 import core.js | `dsh-client-modules/src/client/system.ts:15-19,327-349`、`manifest.ts:383` |
| 活动会话权威源 | `dsh-client-ui-session/src/client/index.ts:320-324,460-475,605-616` |
| `sessions.binding(id)` 不延长生命周期 | `contract/sessions.ts:163-168` |
| window 元素形状 / 全量 history | `contract/events.ts:109-117,130-204`、`history.ts:174-189` |
| fork 复制源前缀事件（UUID/callId 保留） | `dsh-session/src/index.ts:1483-1500` |