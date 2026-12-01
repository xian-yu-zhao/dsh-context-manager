# 转录同步（Transcript sync）设计说明

> 适用版本：`@xian-yu-zhao/dsh-context-manager` 1.10.0
> 证据行号来自 DSH 0.2.2-rc.5 的 asar 源码（`@deepseek-ai/*`），只读引用；改版后若行号漂移，以函数/类型名为准。

## 1. 要解决的问题

1.8.x 的删除只作用于**模型表面（surface）**：墓碑是一条空 `developer/message` 的表面替换，模型请求不再包含它，但聊天转录（chat transcript）仍按历史事件渲染，所以「删掉的行还在眼前」。更糟的是两个具体瑕疵：

- 墓碑本身会被渲染成一行空的上下文（context）行；
- 恢复 developer 消息后，原位置出现「原始行 + 恢复副本」两行重复。

1.9.0 新增**转录同步**：把「已被删除 / 已被遮蔽」的行从聊天转录里一并隐藏，恢复后按语义重现。默认开启，可通过 patch 配置关掉回到 1.8.x 现状。

**边界：只改客户端渲染。** 会话日志、模型 surface、墓碑、持久队列、ack、台账、`compact` 语义全部不受影响——隐藏只是不显示，不改数据。1.10.0 在同一 Definition 上补了**两相召回卡**（待生效卡 + 已移出卡，见第 8 节），同样只影响渲染，队列 / ack / 墓碑语义一行未改。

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
| `deleted`（已移出） | 仍在 `foldSurface.nodes` 的 `developer/message` 墓碑（`isTombstone`）且未被 assistant 副本恢复 | 墓碑落地后（空闲删除 = 下一回合） | 「已移出上下文 · N 条 · ↩恢复」 | 一键恢复（走 `/ctxmgr restore`，诚实排队） |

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
// deleted（cards 以墓碑 seq 为键，surface 顺序）
{ phase:'deleted', tombstoneSeq, count, restorable, pendingRestore, reason?:'appended'|'tool'|'missing'|'group', batchId? }
```

`count` 与弹窗 `deleted[].count` 同口径（墓碑 `sourceEventSeqs.length`）；`restorable` / `reason` 与 `deletedFromSurface` 分类一致，但**卡级粗判只用 region 原语**（`callIdOf` / `messageIdOf` 等），不把 `deletedFromSurface` 拖进 region——它的依赖在 `client.js` 是非 region 函数，拖进去会 const 重声明、`new vm.Script(client)` 直接红。

### 8.4 渲染器注册契约（官方 keyed slot）

```js
const RECALL_NODE_KIND = 'context-manager-recall'   // 命名空间化，防别的插件同名 key 覆盖
ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
  { name:'conversation.chat.node', key:RECALL_NODE_KIND, locale:NS,
    inject:(sessionId)=>({ recall:{ restore:(tombstoneSeq)=>manager.executeCommand(sessionId, '/ctxmgr restore '+tombstoneSeq) } }) },
  RecallCardNodeView))
```

- 注册放父 `apply` 里，用 `ctx.slots.inject` 自管生命周期（不套 effect）。
- **恢复唯一官方执行面**是 `manager.executeCommand` → `remote.commands.execute(sessionId, line, [], signal)`，结果 `result.kind/text`；渲染器禁止自拼命令、直调 `session.append` 或绕 `remote.commands`。
- 组件 `RecallCardNodeView`：props `{ node, t, recall }`，`data = node.data`，状态 `idle|busy|queued|error`。`phase='deleted'` 出「已移出上下文 · {count} 条」+ 恢复按钮，`disabled = restorable !== true || pendingRestore || busy`；`phase='pending'` 只读。样式走组件内 `<style>`（卸载即移除），类前缀 `dshmm-recall*`，只用 `--dsw-alias-*` token。
- locale 新增 `recallTitle` / `recallPending` / `recallQueued` / `recallRestore` / `recallUnrestorable`（zh + en）。

### 8.5 cards 进签名（防僵尸卡）

```js
// signatureOf: 空隐藏集 + 空卡集才返回 ''
if (hiddenIds.size === 0 && hiddenCallIds.size === 0 && cardSignature === '') return ''
return `${[...hiddenIds].sort().join('\0')}|${[...hiddenCallIds].sort().join('\0')}|${cardSignature}`

// cardSignature: 按 seq 升序，只拼必要字段，不塞 preview 长文本
`${phase}:${seq}:${count}:${restorable?1:0}:${pendingRestore?1:0}`
```

理由：assistant 恢复只 append 一条 `restored-assistant-<seq>-…` 副本，`ids` / `callIds` 完全不变——cards 不进签名就会留下一张 `restorable: true` 的僵尸卡。原位恢复把墓碑换离表面 ⇒ `surfacedRecallCards` 不再产出 ⇒ cards 变 ⇒ 重注册 ⇒ `buildViewNode` 返回 `null` ⇒ 卡消失。性能：卡集合变化会触发全窗口重放，量级与 ids 变化相同。

### 8.6 恢复排队语义

- 点恢复 → `remote.commands.execute` 立刻返回宿主排队文案（1.10.0 起该文案解释机制）；成功 ⇒ 卡显示「已排队 · 下一次请求生效」并禁用，**不乐观隐藏**，真正消失发生在下一回合重放后。
- 失败 ⇒ 就地显示宿主 `result.text`（例如墓碑已恢复、无可恢复记录），卡保持可点。
- 恢复语义不变：user / developer 原位恢复，assistant 末尾副本，工具组整组重放。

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
- 宿主侧 `index.js` 只做三件事：import `isTombstone`（不再本地手写 duplicates）+ 写 settings 记录 + 排队返回文案补机制说明（只改 `text` 字符串）。墓碑、队列、ack、restore、compact、台账、`deleteMessages` / `deleteTurns` / `restoreMessages` 逻辑一行未动。

## 12. 残余限制（如实写在 README 里）

- 失败的整轮（`llm/retry` 无消息 UUID，`match` 也没有 sessionId，按轮号认领会跨会话误伤）不认领，可能留一个空壳进程行；
- 隐藏是**行级**的：工具组的 callId 覆盖整行，不覆盖 step 粒度；
- 切换会话瞬间旧隐藏集短暂作用（卡片同理，重 fold 后纠正）；
- fork 子会话要「切过去」才按自己的 fold 恢复（卡片也只在活动会话的 window 里出现）；
- 不认领 `live-chunk`：插件队列闸门禁止删除正在流式的 step（`touchesOpenStep` → 排队到下次请求），墓碑落地时目标 step 早已结算、transient 已回收，闪现窗口实际不存在；
- 其它插件若也 claim 同一 target 会撞车：注册 try/catch 降级为「不隐藏 + warn」，不冒泡主插件（本机 profile 13 个插件目前零 `exclusive` 使用）；
- 卡片属于 Transcript sync：`syncTranscript: false` 时既不隐藏也不出卡；待生效卡一批次一张（同 batchId 折叠），空闲时 `location` 为 unresolved（独立根尾部）；keyed slot 若拒绝未知 kind 会兜底 `JsonBlock` 而非静默消失。

## 13. 证据行号索引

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