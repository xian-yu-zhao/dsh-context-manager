# 转录同步（Transcript sync）设计说明

> 适用版本：`@xian-yu-zhao/dsh-context-manager` 1.11.0
> 证据行号来自 DSH 0.2.2-rc.5 的 asar 源码（`@deepseek-ai/*`），只读引用；改版后若行号漂移，以函数/类型名为准。

## 1. 要解决的问题

1.8.x 的删除只作用于**模型表面（surface）**：墓碑是一条空 `developer/message` 的表面替换，模型请求不再包含它，但聊天转录（chat transcript）仍按历史事件渲染，所以「删掉的行还在眼前」。更糟的是两个具体瑕疵：

- 墓碑本身会被渲染成一行空的上下文（context）行；
- 恢复 developer 消息后，原位置出现「原始行 + 恢复副本」两行重复。

1.9.0 新增**转录同步**：把「已被删除 / 已被遮蔽」的行从聊天转录里一并隐藏，恢复后按语义重现。默认开启，可通过 patch 配置关掉回到 1.8.x 现状。

**边界：只改客户端渲染。** 会话日志、模型 surface、墓碑、持久队列、ack、台账、`compact` 语义全部不受影响——隐藏只是不显示，不改数据。1.10.0 在同一 Definition 上补了**两相召回卡**（待生效卡 + 已移出卡，见第 8 节），同样只影响渲染，队列 / ack / 墓碑语义一行未改；1.11.0 把「已移出」相改成**按 batchId 折叠的组卡**（见第 13 节），并让**用户消息恢复可即时原位生效**（见第 14 节）——后者是宿主 `restoreMessages` 的写入时机变化，仍不动墓碑 / 队列 / ack 语义。长会话分页是宿主行为（见第 15 节），本插件只记录不改。

## 2. 为什么必须走 `exclusive` Definition

转录只渲染 `surfaceOp === 'append'` 的 append-origin 事件，不应用 `replace`（`dsh-session/src/surface.ts:78-93`）。所以标准 Definition 的 `match` 拿不到「我要隐藏」这种能力，只有官方 `ctx.uiConversation.events.register` 的 `exclusive` claim 能把事件从同一 target 的其他 Definition 与 fallback 手里夺走：

- 契约：`contract/conversation.ts:8-21`；分发：`assembler.ts:583-623`；注册（幂等 disposer、target + buildViewNode 必须同时声明）：`event-registry.ts:24-32,111-117`；`buildViewNode()` 返回 `null` 即不可见（`conversation.ts:272`）。
- claim 先于 acceptance，且与注册顺序无关；同 target 双 claim 抛错。
- **`match(event)` 既没有 sessionId，也没有 Context / history**（`contract/conversation.ts:210,217-222`；`SessionEvent` 形状 `dsh-session/src/types.ts:506-529`），Definition 注册表本身**全局唯一**（`assembly.ts:221-273`，所有会话共享）。⇒ 匹配**只能**按消息 UUID / 工具 callId，**绝不能按 seq**（seq 逐会话从 0 起，跨会话必然撞车）。

## 3. 隐藏键

隐藏集只有两个集合：

- `ids`：消息 UUID。位置——`user/message` → `data.id`；`developer/message`、`assistant/message`、`tool/result`、`system/message` → `data.message.id`（均为 `randomUUID`）。
- `callIds`：工具调用 id。`tool/call` → `data.callId`（全局唯一）；`tool/result` → `data.message.source.callId ?? data.message.toolCallId`；`tool/ptc-dispatch-start` / `tool/ptc-dispatch` → `data.rootCallId`。

`match` 只做集合查表，O(1)、零分配、绝不 throw；命中返回 `{ id: 该 UUID 或 callId, role: 'start', exclusive: true }`，kind 固定 `context-manager-transcript-hide`，target `chat`；`start` / `update` 返回平凡 state。`buildViewNode` 在 1.9.0 恒为 `null`（只隐藏）；1.10.0 起它先查卡表：命中待生效卡 / 墓碑卡就返回卡节点，否则 `null`——即同一 claim 既能「隐藏」也能「渲染成召回卡」，详见第 8 节。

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

## 8. 两相召回卡（1.10.0）

### 8.1 为什么要两相

删除**空闲**会话时只写 `plugin:context-manager/pending`，墓碑要等下一回合 `agent/request` 重放才落地（第 1 节、DETAIL 的「表面替换与生效时机」）。在那之前界面上没有任何痕迹：用户删完看不见「可恢复」，就以为没删掉。

1.10.0 让**队列期**也有可见事实：待生效卡即时出现，墓碑落地后由已移出卡接棒。同一节点两种相位（`phase`），避免「队列一套真相、墓碑一套真相」。

### 8.2 数据源与出现时机

| 相 | 数据源 | 出现时机 | 文案 | 操作 |
|---|---|---|---|---|
| `pending`（待生效） | 未被 ack 的 `plugin:context-manager/pending`（含 legacy `plugin:message-manager/pending`） | **即时**，会话空闲也立刻出现 | 「已排队 · N 条 · 下一次请求生效」 | 只读，无恢复按钮 |
| `deleted`（已移出） | 仍在 `foldSurface.nodes` 的 `developer/message` 墓碑（`isTombstone`）且未被 assistant 副本恢复；**1.11.0 起同 `batchId` 折叠成一张组卡**（见第 13 节） | 墓碑落地后（空闲删除 = 下一回合） | 折叠行「↩ 已移出 {totalCount} 条 · {groupCount} 处」 | 一键恢复整组（走 `/ctxmgr restore seq,seq,…`；`partial` 只恢复可恢复项） |

- ack 与宿主重放同口径：`plugin:context-manager/ack` 的 `data.pendingSeq` 删掉对应 pending 项。
- **离表墓碑不出卡**：原位恢复、compaction 吞并、链式删除（tomb→tomb2）后墓碑已不在 `nodes` 里，`surfacedRecallCards` 天然不产出。已被 assistant 副本恢复的墓碑同样跳过（`parseRestoredTombstoneId`）。
- 同 `batchId` 同 `op` 的连续 pending 折叠成一个组，**只有组首进卡表** ⇒ 一个批次一张卡，不刷屏。没有 `batchId` 的记录不折叠（否则先后两次无关操作会被并成一张卡）。
- `op='restore'` 的 pending **不单独出卡**：命中墓碑时回填该墓碑卡的 `pendingRestore: true`，按钮显示「↩已排队」并禁用（墓碑 seq 已存在，可以精确对应）。
- 畸形记录（缺 `targetSeq`、`op` 非法）不抛、不产卡；两个 helper 都是零依赖纯函数，吃裸数组或 `{type:'event',event}` 包装，丢 transient。
- 卡表由 window 的原始事件 fold 得出（与隐藏集同一个 window 订阅），因此重放/恢复/切换会话后会自然重算。

### 8.3 节点形状（8 个字段都要对）

| 字段 | 取值 | 理由 |
|---|---|---|
| `key` | `context.key` | assembler 校验视图节点 key 必须与 context key 一致，否则抛 `returned unstable key` |
| `kind` | `context-manager-recall` | `ChatNodeSeat` 用 `node.kind` 找 keyed slot 渲染器 |
| `target` | `'chat'` | 同上校验 |
| `id` | `tomb:<seq>` / `pending:<recordSeq>` | 与既有隐藏 key（UUID / callId）分离，防 Context 撞 key |
| `anchorSeq` | 记录自身 seq（pending 用 `recordSeq`，deleted 用墓碑 `seq`） | 卡出现在「动刀处」；用被删首行 seq 会把组边界拉偏 |
| `location` | `context.start.location ?? context.matches[0]?.location ?? { kind:'unresolved' }` | 空闲时是独立根、回合中归当前 turn |
| `visibility` | `'visible'` | `hidden` 会被 chat-snapshot-builder 过滤掉 |
| `groupTree` | `'turn'` | 不折进 process 组、不随整轮折叠消失 |
| `data` | 卡对象（见 8.4） | 组件的唯一输入 |

```js
// pending（cards 以组首 recordSeq 为键）
{ phase:'pending', op:'delete'|'clean'|'restore'|'delete-turn', recordSeq, targetSeqs:[...], count, batchId? }
// deleted（1.11.0 起是「一个批次」的组契约，cards 以 headSeq 为键，surface 顺序）
{ phase:'deleted', batchId?, headSeq, tombstoneSeqs:[升序], groupCount, totalCount,
  restorable, restorableSeqs, partial, pendingRestore, reason? }
// 1.10.0 的旧形状（单墓碑）：{ phase:'deleted', tombstoneSeq, count, restorable, pendingRestore, reason?, batchId? }
```

`count` 与弹窗 `deleted[].count` 同口径（墓碑 `sourceEventSeqs.length`）；组卡里 `totalCount = Σ sourceEventSeqs.length`、`groupCount = tombstoneSeqs.length`，两者不同——一次清理可能把「多条墓碑、每条只含 1 条原文」折叠成 `groupCount = M`、`totalCount = N`。`restorable` / `reason` 与 `deletedFromSurface` 分类一致，但**卡级粗判只用 region 原语**（`callIdOf` / `messageIdOf` 等），不把 `deletedFromSurface` 拖进 region——它的依赖在 `client.js` 是非 region 函数，拖进去会 const 重声明、`new vm.Script(client)` 直接红。

### 8.4 渲染器注册契约（官方 keyed slot）

```js
const RECALL_NODE_KIND = 'context-manager-recall'   // 命名空间化，防别的插件同名 key 覆盖
ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
  { name:'conversation.chat.node', key:RECALL_NODE_KIND, locale:NS,
    inject:(sessionId)=>({ recall:{ restore:(seqs)=>manager.executeCommand(sessionId,
      '/ctxmgr restore ' + (Array.isArray(seqs)?seqs:[seqs]).join(',')) } }) },
  RecallCardNodeView))
```

- 注册放父 `apply` 里，用 `ctx.slots.inject` 自管生命周期（不套 effect）。
- **恢复唯一官方执行面**是 `manager.executeCommand` → `remote.commands.execute(sessionId, line, [], signal)`，结果 `result.kind/text`；渲染器禁止自拼命令、直调 `session.append` 或绕 `remote.commands`。
- `recall.restore` 自 1.11.0 接受**数组**（或逗号串）并拼成逗号列表——宿主 `restoreMessages` 本就接受多 seq，所以「一键恢复整组」是一条命令、一个批次；组件只传 `restorableSeqs`，避免 `planRestore` 被组内单个不可恢复墓碑整批抛错。
- 组件 `RecallCardNodeView`：props `{ node, t, recall }`，`data = node.data`，状态 `idle|busy|queued|error`，另有 `expanded`（默认 `false`）。`phase='deleted'` 折叠成一行「↩ 已移出 {totalCount} 条」（`groupCount>1` 追加「· {groupCount} 处」）+ 恢复按钮 + chevron；`disabled = restorable !== true || pendingRestore || busy`；展开显示批次号前 8 位与各墓碑 `#seq · 可恢复性`。`phase='pending'` 只读、无按钮无 chevron。样式走组件内 `<style>`（卸载即移除），类前缀 `dshmm-recall*`，只用 `--dsw-alias-*` token。
- locale 新增 `recallTitle` / `recallPending` / `recallQueued` / `recallRestore` / `recallUnrestorable`，1.11.0 再加 `recallGroups` / `recallPartial` / `recallExpand` / `recallCollapse`（zh + en）。

### 8.5 cards 进签名（防僵尸卡）

```js
// signatureOf: 空隐藏集 + 空卡集才返回 ''
if (hiddenIds.size === 0 && hiddenCallIds.size === 0 && cardSignature === '') return ''
return `${[...hiddenIds].sort().join('\0')}|${[...hiddenCallIds].sort().join('\0')}|${cardSignature}`

// cardSignature: 按 seq 升序，只拼必要字段，不塞 preview 长文本
// 1.11.0 起用组卡字段（旧形状的 count 用 ?? 兜底）
`${phase}:${headSeq??recordSeq}:${groupCount??count}:${totalCount??count}:${restorable?1:0}:${pendingRestore?1:0}`
```

理由：assistant 恢复只 append 一条 `restored-assistant-<seq>-…` 副本，`ids` / `callIds` 完全不变——cards 不进签名就会留下一张 `restorable: true` 的僵尸卡。原位恢复把墓碑换离表面 ⇒ `surfacedRecallCards` 不再产出 ⇒ cards 变 ⇒ 重注册 ⇒ `buildViewNode` 返回 `null` ⇒ 卡消失。性能：卡集合变化会触发全窗口重放，量级与 ids 变化相同。

### 8.6 恢复排队语义

- 点恢复 → `remote.commands.execute` 立刻返回宿主文案（1.10.0 起解释机制）；成功 ⇒ 卡显示「已排队」并禁用，**不乐观隐藏**，真正消失发生在下一回合重放后（1.11.0 起，纯 user 组卡的恢复是即时原位替换，卡的消失与行重现都在命令返回时；按钮仍按「已排队 → 禁用」的保守路径处理，下一次 window 变化时卡自然消失）。
- 失败 ⇒ 就地显示宿主 `result.text`（例如墓碑已恢复、无可恢复记录），卡保持可点。
- 恢复语义不变：user / developer 原位恢复，assistant 末尾副本，工具组整组重放；1.11.0 起 user 可即时、其余仍排队（第 14 节）。

### 8.7 与隐藏规则的关系

待生效期间原始行仍在 surface 上 ⇒ 照常可见，只多一张卡，隐藏集不受影响。墓碑落地时，隐藏规则照旧把原始行藏掉；而墓碑自己的 claim 结果不再是无条件 `null`，而是「卡表命中 → 出卡，未命中 → `null`」。这就是 cards 必须和 ids 同住一个 Definition 的原因：**墓碑节点的渲染结果由卡表决定**。

### 8.8 风险与 F5 重点观察

1. **keyed slot 对未知 kind 的运行时接受度未实测**：若注册被拒，节点兜底为通用 `JsonBlock`（非静默消失）。首次打开会话即看 `data-chat-flow-kind`。
2. **keyed 重复 key 是覆盖语义**：别的插件用同名 key 会顶掉我们 ⇒ key 命名空间化并在 README 写明。
3. **节点形状漂移**：引擎只校验 `key` / `target`，漏 `anchorSeq` / `location` / `visibility` 会静默错位 ⇒ `test/client.test.mjs` 用 vm 断言 8 个字段。
4. **`groupTree: 'turn'` 会把所在 process 组一分为二**：原位本来就有 N 条空洞，可接受，文档说明。
5. **待生效卡 location**：空闲时 unresolved（独立根尾部），回合中归当前 turn；**勿设** `groupTree: 'input'`（会触发 `hasInterleavedInput` 强制展开）。
6. **assistant 整轮门控下卡仍显示**：期望行为——提示「这里删过」，即使该轮 assistant 行因门控保留可见。
7. **恢复排队**：成功即禁用 + 徽标，勿乐观隐藏；错误读宿主 `result.text`。
8. **性能**：卡集合变化触发全窗口重放，与 ids 变化同量级；`cardSignature` 只拼必要字段。

## 9. 只监视活动会话

主视图一次只渲染一个会话，所以隐藏集只由**活动会话**（`ctx.uiSession.adapter.current`，HostObservable，`getSnapshot().key` 为 SessionId 或 undefined；`dsh-client-ui-session/src/client/index.ts:320-324,460-475,605-616`）的 window fold 得出。`sessions.binding(id)` 不延长生命周期（`contract/sessions.ts:163-168`），会话增删/切换靠 `sessions.list` 快照变化重解析。

- 切换会话：重新 fold 新活动会话 + 重注册 Definition。fork 子会话切过去时它的 fold 里没有墓碑 ⇒ 隐藏集空 ⇒ 行自然重现——**不需要** R2 提议的「多会话保守规则」（那会让父会话的删除被子会话在场阻塞）。
- 残余：切换瞬间旧隐藏集可能短暂作用于新会话窗口，re-fold + rebuild 后纠正；多视图同屏（当前产品没有）需未来重审。

## 10. 开关：`syncTranscript` + settings 记录通道

零依赖插件没有官方「宿主 config → 客户端」通道：remote 命名空间 codegen 硬编码、Settings 需要 Config schema、`dsh.client` 清单没有 config 字段。因此开关值走**会话日志 plugin 记录**：

- 类型 `plugin:context-manager/settings`，`data = { syncTranscript: boolean }`，与 pending / ack / batch 同款：`appendPluginRecord` 免 open turn/step，只增不改。
- 宿主读 patch config（`apply(ctx, config)` 第二参；无 Config schema 也能读），`syncTranscriptEnabled(config)`：**只有 `syncTranscript === false` 才关**，缺省 / 非法值一律开（非法值 `ctx.logger?.warn`）。
- 宿主写侧 `ensureSettingsRecord(ctx, session, enabled)`：写前扫该会话最新一条本类型记录，值相同则不写；再加 per-ctx `Map<sessionId, boolean>` 缓存，跨重载不重复打戳。触发点：`apply` 的 `ctx.effect` 对 `ctx.sessions.list()` 每个 live session 打戳 + `agent/created` 对新 session 打戳。
- 客户端 `readTranscriptSettings(entries)` 读**最新**（seq 最大）一条，兼容 legacy `plugin:message-manager/settings`；无记录 = 默认开；`false` ⇒ 不注册 / 注销 Definition；非法 `data` 忽略。
- 隐藏 helper `hiddenTranscriptEntries(input, options)` **完全不感知开关**（开关只决定是否 register）。改 patch 需宿主 entry 重载（`set_plugin` 禁用→启用）后重新打戳，客户端经同一 window 订阅在下次 append 时感知，无需刷新页面。
- 墓碑 / surfaceOp / 模型上下文 / 台账 / compact / 队列 / ack 语义完全不受开关影响。

## 11. 代码落点与漂移守卫

- 共享 region `// #region shared:hidden-transcript`：`core.js` 定稿并统一 `export`；`client.js` 逐字节内联同一 region（经典 script，region 内不能出现 `export`；客户端 bundle 只解析模块表，**不能** `import` / `require` core.js——`dsh-client-modules/src/client/system.ts:15-19,327-349`、`manifest.ts:383`）。
- `test/shared.test.mjs` 用逐字节比较钉住两份 region 相等，并钉住每个共享函数恰好一份、`core.js` 导出表、`package.json` 的 `dsh.client.inject` 与 `client.js` 的 `apply` inject。
- 宿主侧 `index.js` 只做四件事：import `isTombstone`（不再本地手写 duplicates）+ 写 settings 记录 + 排队返回文案补机制说明（只改 `text` 字符串）+ 1.11.0 在 `restoreMessages` 里加 user 即时分流（`planRestore` / `restoreOne` / `appendPending` / ack / 墓碑 / 队列重放 / compact / 台账其它逻辑一行未动）。

## 12. 残余限制（如实写在 README 里）

- 失败的整轮（`llm/retry` 无消息 UUID，`match` 也没有 sessionId，按轮号认领会跨会话误伤）不认领，可能留一个空壳进程行；
- 隐藏是**行级**的：工具组的 callId 覆盖整行，不覆盖 step 粒度；
- 切换会话瞬间旧隐藏集短暂作用（卡片同理，重 fold 后纠正）；
- fork 子会话要「切过去」才按自己的 fold 恢复（卡片也只在活动会话的 window 里出现）；
- 不认领 `live-chunk`：插件队列闸门禁止删除正在流式的 step（`touchesOpenStep` → 排队到下次请求），墓碑落地时目标 step 早已结算、transient 已回收，闪现窗口实际不存在；
- 其它插件若也 claim 同一 target 会撞车：注册 try/catch 降级为「不隐藏 + warn」，不冒泡主插件（本机 profile 13 个插件目前零 `exclusive` 使用）；
- 卡片属于 Transcript sync：`syncTranscript: false` 时既不隐藏也不出卡；待生效卡一批次一张（同 batchId 折叠），空闲时 `location` 为 unresolved（独立根尾部）；keyed slot 若拒绝未知 kind 会兜底 `JsonBlock` 而非静默消失。
- 1.11.0：组卡只折叠**转录**，弹窗「已删除」区仍每墓碑一行（`cardOfTombstone` 只用于与 pending 批次去重）；`partial` 组卡只恢复 `restorableSeqs`，不可恢复项保持原状、不会因整批被拒而「恢复失败」。
- 1.11.0：即时恢复**仅限 user/message**（且排除 `compact-checkpoint`）；助记规则——看到 `developer` / `assistant` / 工具组就排队，写的时候没有开放 turn/step 会写坏日志格式。
- 只作用于**已加载窗口**（第 15 节）：长会话前几轮默认不渲染，滚上去 `prepend` 后才出现卡与隐藏；窗口外目标落 `missingSeqs`，不猜、不误藏。

## 13. 组卡折叠（1.11.0）

### 13.1 要解决的问题

10.0 的 `surfacedRecallCards` **每个墓碑一张卡**。一次 `clean` 或 `delete a,b,c` 会写同一 `batchId` 的 N 个墓碑，转录里就在原位置叠 N 行召回卡——批量清理长会话时几乎等于刷屏，而且每张卡都重复「已移出 + 恢复」。

### 13.2 折叠规则（core region，零依赖）

- 仍只对 `foldSurface().nodes` 里、`isTombstone`、未被 assistant 副本恢复（`parseRestoredTombstoneId`）的墓碑出卡；离表（原位恢复 / compaction 吞并 / 链式删除）天然不产出。
- **有 `batchId`**：同 `batchId` 的全部在表墓碑合并成一组，`headSeq = 组内最小 seq`（不是「首个遇到」的——批次可能跨过别的事件）；成员列表按 seq 升序稳定化。
- **无 `batchId`（1.10.0 之前的旧墓碑）**：自身即一组，`headSeq = 自身 seq`。
- `cards` 的键只有 `headSeq`；**非 head 墓碑不进 cards**，于是 `createTranscriptHideDefinition.buildViewNode` 对它返回 `null`——但它的 `match` 仍被 `tomb:${seq}` 认领（`exclusive: true`），所以宿主的 `developerMessageDefinition` 收不到它，不会渲染成空的 context 行（1.10.0 的隐藏收益不丢）。

### 13.3 组卡契约（`phase:'deleted'`）

| 字段 | 含义 | 备注 |
|---|---|---|
| `batchId?` | 产生这批墓碑的那次操作 | 旧墓碑无此字段 |
| `headSeq` | 组内最小墓碑 seq | `cards` 的键、节点 `anchorSeq` |
| `tombstoneSeqs` | 组内墓碑 seq，升序 | 展开明细的数据源 |
| `groupCount` | `tombstoneSeqs.length`（几处删除记录） | 决定是否显示「· N 处」与是否有 chevron 明细 |
| `totalCount` | `Σ sourceEventSeqs.length`（合计移出几条原文） | 折叠行的主数字 |
| `restorable` | `restorableSeqs.length > 0` | 组内至少一条可恢复 |
| `restorableSeqs` | 逐个用 `tombstoneRestorableOf` 粗判为可恢复的墓碑 seq | 恢复按钮**只传这些** |
| `partial` | `restorableSeqs.length < groupCount` | 行内提示「{done}/{total} 可恢复」 |
| `pendingRestore` | 组内任一墓碑命中未 ack 的 restore pending | 沿用 1.10.0 的自回填 |
| `reason?` | 组内首个非空 `reason`（`appended` / `tool` / `missing` / `group`） | 全部不可恢复时显示 |

纯函数、零依赖、不抛、不改输入；`bySeq` 仍返回 fold 原始 Map（隐藏集与下钻继续用它）。

### 13.4 渲染与恢复

- 默认**折叠一行**：「↩ 已移出 {totalCount} 条」（`groupCount>1` 时「· {groupCount} 处」）+ 恢复按钮 + `▸/▾` chevron。
- 展开：批次号前 8 位 + 每个墓碑 `#seq · 可恢复性`（可恢复 → 「↩ 恢复」，否则 `reason` 对应文案）；不塞长 preview。
- 恢复：`recall.restore(card.restorableSeqs)` → `/ctxmgr restore seq,seq,…` 一条命令排队整组；`partial` 只提交可恢复项，**避免 `planRestore` 因单条不可恢复把整批抛错**。成功仍显示「已排队」并禁用，不做乐观隐藏；失败就地显示宿主 `result.text`。
- `cardSignatureOf` 纳入 `headSeq` / `groupCount` / `totalCount`，cards 仍进 Definition 签名——组内成员变化（例如其中一条被原位恢复离表）会改变签名、触发重注册，`buildViewNode` 重新查表，不会留下过期的可恢复组卡。
- 弹窗**本轮不改**：`deleted` 区仍每墓碑一行（刷屏指的是转录），只是用 `cardOfTombstone` 把成员 seq 映射回批次卡，以便和 pending 批次去重、给行取可恢复性；「待生效」区不变。

## 14. user 消息即时恢复（1.11.0）

### 14.1 格式事实

| 表面类型 | 需要开放 turn+step？ | 证据 | 恢复方式 |
|---|---|---|---|
| `user/message` | **否**（唯一例外） | `dsh-session-format-v3-to-v4/src/relationships.ts:8` 的 `STEP_EVENT_TYPES` 不含 `user`；`:322-326` 的 user 分支接受无 turn/step 坐标的消息 | 可即时原位 `replace` |
| `developer/message` | 是 | 空墓碑 replace 必须在开放步骤内，否则加载时校验失败 | 排队到下一回合步骤 |
| `assistant/message`（恢复副本） | 是 | 副本要带 `current.turn/step` | 排队、追加到末尾 |
| 工具组 | 是 | `tool/call` + `tool/result` 成对重放 | 排队、末尾重放 |

结论：**只有 user 可以即时**。developer / assistant / 工具组在会话空闲时没有可安全写入的步骤，写入会写坏日志格式（加载时爆发），因此必须排队。

### 14.2 分流实现（index.js `restoreMessages`）

- `accepted` 收集完（含 `planRestore` 预校验）后取 `openStepOf(session)`，逐条看 `plan.kind`：
  - `kind === 'user'` 且**不是** `compact-checkpoint`（`plan.original.data.source.kind === 'compact-checkpoint'` 属于官方压缩引擎，必须与其开放 compaction span 一起重建）→ `instant`；
  - 其余 → `queued`。
- `instant` 逐条 `restoreOne(session, seq, open?.turn, open?.step)`（user 分支不读坐标，传 `undefined` 安全）并立刻 `appendBatchLedger({ op:'undo', result:'applied', … })`；**不写 pending、不 `ensureAgentListener`**。
- 只有 `queued` 走原 `appendPending('restore')` + `ensureAgentListener` 循环（`added` 只统计新入队项）。
- 返回 `{ instant, queued: boolean, count, text }`；文案拆两半（见 14.3）；`accepted` 为空仍抛「没有可恢复的删除记录」。
- 台账：`undoBatch` 不再写死 `applied`，改为 `result.queued ? 'queued' : 'applied'`——纯 user 批次的撤销即时落地记 `applied`，含助手/工具/开发者恢复的记 `queued`（`reason` 仍记被撤销的原批次）。
- 幂等：即时恢复后墓碑立刻离表，`planRestore:598` 的「已不在当前表面」检查自然拒绝二次恢复。

### 14.3 文案

- 纯 user 批次：「已即时恢复 N 条用户消息（原位替换）：用户消息是唯一不受「回合步骤」约束的类型，所以它们已经直接回到模型上下文，无需等到下一回合。」
- 混合批次：「已即时恢复 N 条用户消息（原位替换）；其余 M 条已加入恢复队列，下一回合生效（助手/工具/开发者消息须写在回合步骤内）。」——已入队的不重复入队时再补一句。
- 纯排队批次维持 1.10.0 的机制说明（不承诺即时）。

## 15. 长会话窗口分页（宿主行为，1.11.0 只记录不改）

### 15.1 客户端只加载最近事件窗口

DSH Web 客户端**不加载整条会话**：一次打开只拉尾部一页（`sessions/session.ts:419`「First open: pull the tail page」），窗口是「连续的一段最近事件」，用 `hasMore` 表示还有更早的历史（`contract/events.ts:109-114`）。

- `hasMore` 在窗口快照上（`contract/events.ts:111`，`windowSnapshot(:79-95)` 传入），首屏 `replace(entries, hasMore)`（`:148-151`），`hasMore=false` 表示已到历史开头。
- 更早的历史只能靠 `loadOlder`：它向宿主取**一页更早的连续事件**，再 `prepend` 到窗口（`contract/events.ts:153-161`「Prepend one older contiguous page」）；每页至少扩展 50 条消息与 2 个 turn start、最多 500 条消息（`contract/session.ts:132-140`）。
- 触发点在 UI：聊天流顶部有「加载更早」按钮（`dsh-client-ui-chat/src/client/chat/ChatView.tsx:253-271`，文案 `chat.loadOlder` = 「加载更早」/“Load earlier”，`locale.ts:94,308`）；滚到已加载窗口顶部也会自动触发（`use-chat-navigation.ts:145-198` 的 `checkHistory`：`input.hasMore` + `viewport.confirmHistoryStart()` → `input.loadOlder()`）。
- 装配层把 `prepend` 当作增量：`assembly.ts:109-121` 区分 `replaceWindow` / `prepend`，`assembler.ts:352-361` 把新页拼在实际转录前面。

**结论**：长会话的前几轮默认**不渲染**，往上滑动（或点「加载更早」）触发 `loadOlder` → `prepend` 后才显示更早轮次。

### 15.2 对本插件的影响（off-window 安全降级）

- 召回卡、隐藏集、弹窗列表都从 `binding.eventSource.getSnapshot()`（`client.js` `useSessionWindow`）的**已加载窗口** fold 出来，所以窗口外的墓碑/原始行既看不到、也不会被误处理。
- 窗口外的目标在隐藏集里落进 `missingSeqs`（`client.js:228,306,434`）：只记「原文不在窗口」，**不猜、不隐藏活消息**；窗口随 `prepend` 长大后重 fold，命中即可正常隐藏/出卡。
- 副作用：跨窗口边界的整轮 assistant 门控会保守跳过（`turn/start` 不在窗口就保持可见）；`prepend` 本身会改变窗口 revision → 重 fold，卡与隐藏集自然刷新，不需要额外监听。
- **本版不改宿主分页**：这是 DSH 客户端行为，插件只如实记录（「以后再看」）。想立刻看到更早轮次的卡片，就先往上滚加载。

## 16. 证据行号索引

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
| 视图节点只有 key/kind/id/target/data | `dsh-client-ui-conversation/contract/conversation.ts:140-146` |
| Chat builder 需 anchorSeq/location/visibility/groupTree | `dsh-client-ui-chat/contract/chat-nodes.ts:9-21` |
| assembler 校验 `key === context.key` 与 `target` | `assembler.ts:974-981` |
| `visibility: hidden` 被过滤 | `chat-snapshot-builder.ts:522-535` |
| `groupTree: 'turn'` 不进 process 组 / 不随整轮折叠 | `ChatNodeSeat.tsx:85-91`、`turn-process-presentation.ts:60-62`、`conversation-nodes/README.md:98,214` |
| keyed slot 契约（name/key/locale/inject 收 sessionId） | `dsh-client-ui-chat/contract/slots.ts:443-455`、`:293-294` |
| ChatNodeSeat 按 `node.kind` 找渲染器，未注册兜底 JsonBlock | `ChatNodeSeat.tsx:166-176` |
| 宿主 keyed 渲染器注册样例 | `register-node-renderers.ts:41-55,64-69` |
| 宿主 chatNode() 手拼节点样例 | `conversation-nodes/common.ts:52-74` |
| **user 是唯一免 turn/step 的表面类型** | `dsh-session-format-v3-to-v4/src/relationships.ts:8`（`STEP_EVENT_TYPES` 不含 user）、`:322-326`（user 分支接受无坐标消息） |
| 组卡折叠（本仓库实现） | `core.js:603-686`（`surfacedRecallCards`：按 batchId 分组 / headSeq 锚定 / restorableSeqs / partial）、`client.js:1482-1628`（`RecallCardNodeView` 折叠行 + 明细） |
| 首屏只拉尾部页 | `dsh-api-session-controller/src/client/sessions/session.ts:419-437`（`open()`「pull the tail page」、`loadOlder` 走 `events.prepend`） |
| `loadOlder` 每页界限 | `.../client/contract/session.ts:132-140`（≥50 条消息 + 2 个 turn start，上限 500 条） |
| `hasMore` / `replace` / `prepend` / `append` 语义 | `.../client/contract/events.ts:79-95,109-117,148-174`（`prepend` = 「one older contiguous page」，`hasMore` = 还有更早历史） |
| 装配层区分 `replaceWindow` / `prepend` | `dsh-client-ui-conversation/src/client/conversation/assembly.ts:109-121`、`assembler.ts:352-361` |
| 顶部「加载更早」按钮 | `dsh-client-ui-chat/src/client/chat/ChatView.tsx:253-271`；文案 `locale.ts:94`（加载更早）/`:308`（Load earlier） |
| 滚到窗口顶部自动加载 | `dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts:145-198`（`checkHistory`：`hasMore` + `confirmHistoryStart()` → `loadOlder()`） |