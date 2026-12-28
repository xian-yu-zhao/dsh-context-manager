# 机制与细节

> [README](../README.md) 放安装、命令与上手场景；这里放外置的默认值、记录字段、恢复边界与已知瑕疵。所有 token 与收益数字都是启发式估算，不是实际账单。

![在上下文管理弹窗中选中一整轮对话并从模型上下文中移除](preview.svg)

插件只把选中的内容从**模型上下文**里卸载、变轻或局部压缩，改变的是后续发给模型的内容；原始会话日志与聊天记录仍留在本地会话文件里，**这不是安全擦除，也不是泄露处置手段**；不做跨会话记忆、全局阈值压缩，也不做会话迁移。

## Token 估算

- 列表里的 `≈N tok`、总计与 `clean` 排序都来自 `core.js` 的 `estimateMessageTokens`。ASCII 文本沿用 `dsh-token-meter` 的密度（4 字符 ≈ 1 token）；CJK / 全角字符按约 1 字符 1 token 计价——旧的 4 字符规则把中文低估约四倍。每个内容块 +4、每条消息角色开销 +4 不变，空内容（墓碑）仍为 0。
- Host 有 token-meter 时优先用 `ctx.tokenMeter.measure()` 的节点定价；没有时本地估算兜底，并用于 `clean` 排序、`≈N tok` 标签与总计。
- 仍只是启发式估算：密集 JSON 与混排文本依旧只是近似，实际省下的 token 可能与显示值有差异。

## 按预算清理（clean）

- 旧口径（1.7.0 起，单条规划；2.0.0 起由下方成组策略接管，旧 `planClean` 保留兼容）：`/ctxmgr clean 60000`（参数 `--min <n>` / `--protect <n>`；工具等价 `context_manager` + `clean`，对应 `minCandidateTokens` / `protectRecent`）把 `tool` / `assistant` 候选按估算 token 降序删除，达到预算即停止。用户消息与上下文消息永不入选，默认保护最近 3 条，候选默认 ≥100 tokens；删除复用同一套墓碑与持久队列，仍可恢复。
- 试运行：`/ctxmgr clean 60000 --dry-run`（别名 `-d` / `dryrun` / `预览`；工具 `action: 'clean'` + `dryRun: true`）列出确认执行时会移除的内容：候选池大小、将清理条数、预计释放 tokens，每条 `#序号 角色 ≈N tok · 预览`，外加 `确认执行：/ctxmgr clean <目标>` 行，候选池不够时给出差额提示。不删除任何消息、不写台账。预览与真实清理共用同一个 `planClean`，所以列出的序号就是确认清理会删掉的序号（表面未变的前提下）。

### 2.0.0：策略与成组计划

- 命令：`/ctxmgr clean <目标token> --strategy space|balanced|cache [--dry-run]`，默认 `space`（保持旧偏好）。旧的 `--min <n>` / `--protect <n>`、`--dry-run` 及其别名全部保留；工具 `context_manager` 的 `clean` 新增 `strategy` 参数。
- 成组：`planGroupedClean`（`core.js`）以「删除任一条时 `planDeletion` 会连带删除的工具调用闭包」为最小单位，再做超图连通分量合并——同一个 assistant 的所有 tool-call 块与结果、同一 `callId` 的 owner assistant、经共享 `callId` / 结果连通的整片节点都归为一组（一次并行工具调用及其结果同组）。组字段：`id`、`seq`（代表目标）、`targetSeqs`（按序执行目标，链式共享 `callId` 时可能多于一个）、`seqs`（按当前 surface 顺序，不是数值升序）、`runs`（合并后的连续段）、`members[{ seq, role, tokens, turn }]`、`count`、`tokens` / `freedTokens`（按唯一 seq 去重计量）、`roles`、`turns`、`span{ startSeq, endSeq }`、`firstIndex` / `lastIndex`（在当前 surface 上的位置）、`tombstones`、`preview`、`eligible`、`blocks`。
- 保护是整组级的并集：用户消息与 context / developer 消息、系统提示不在候选范围；最近 `protectRecent` 条（按当前可见消息列表尾部计数，默认 3）或 `pinnedSeqs` 中任一 seq 落入某组，整组即 blocked——`code` 为 `user` / `context` / `system` / `pinned` / `recent` / `below-min-tokens` / `unsupported`；整组唯一 token 低于 `minCandidateTokens`（默认 100）也不入选。不会先选一条、再被 `planDeletion` 扩大绕过保护；`chosen` 不含任何 blocked 组，`blocked` 带原因，`protection` 记录 `protectRecent` / `pinnedSeqs` / `minCandidateTokens`。
- 三种策略（都是纯估算读法，**预算不是实际账单**）：
  - `space`（默认，保持旧偏好，空间优先）：按组唯一估算 tokens 降序（同分 seq 升序），优先多省空间。
  - `balanced`（均衡）：把「组 `tokens / count`（组内每条受影响消息的平均释放 token）」的名次与「组最早 surface 位置靠后」的名次相加（两项同权，名次 1 最优），从和最小的组开始选；同分比密度、再比 tokens、最后 seq 升序。
  - `cache`（缓存优先）：按组在当前 surface 上的最早位置索引 `firstIndex` 降序（从最靠近受保护尾部的可删组往前选），让未变化的前缀尽量长、缩小提示缓存可能失效的范围。注意按 **surface 位置**而不是 seq 数值（恢复出的消息可能拿到更大的新 seq 却位于早期）。这只是基于删除位置的启发式，不估算真实账单或缓存命中率。
- 计划字段（`planGroupedClean` 返回）：`strategy, strategyLabel, targetTokens, chosen, groups, seqs（surface 顺序）, runs（合并连续段）, pricing[{seq,tokens}], groupCount, count, estimatedFreedTokens, totalTokens, remainingTokens, meetsTarget, candidates, blocked, impact, strategyNote, protection`。`impact` 含 `firstSeq/lastSeq`（按 surface 最早 / 最晚）、`turns/turnCount`、`tombstones`、`cachePrefixItems/cachePrefixTokens/cacheInvalidatedTokens`、`affectedTokens`、`remainingTokens`。
- 旧 `planClean` / `formatCleanPlan` / `planDeletion` 保留不变，供旧路径兼容。
- 预览与执行：dry-run 会返回 `plan:<计划编号>`；执行时带 `--expect <计划编号>` 会校验计划仍然匹配，预览过期或参数已变时报「预览已过期或参数已变化；请重新预览。」。排队中的 clean 重放在表面变化时以 `跳过` 收尾并提示重新预览。`compact` 的逻辑不变。

## 2.0.0：建议、固定与轻量化

### 清理建议（recommend）

- `/ctxmgr recommend`（工具 `context_manager` + `action: 'recommend'`）**只读**：`recommendCleanup(events, items, { protectRecent = 3, pinnedSeqs = [], minTextChars = 1 })` 与 `formatCleanupRecommendations` 都是纯函数，不删除、不写日志 / 台账 / 任何 plugin 记录。输出明确写「只读提示，不会自动删除；不会写入任何记录或台账」。
- 三条规则都只是提示（`autoDelete: false`），不会自动删除；受保护组（用户 / 上下文 / 最近 / pin）不出现在 hints 里；同一组只出一条主规则提示，优先级 `duplicate-tool-call` > `duplicate-text` > `same-file-coverage`，同组命中的其他 exact 规则记在 `alsoRules`；同文件读取覆盖规则独立（同参不同输出的 `read` 仍可单独命中 `same-file-coverage`，不并入 `alsoRules`）：

| 规则 | 提示什么 | 保留谁 |
|------|---------|--------|
| `duplicate-tool-call` | 工具名 + `arguments` 文本 + 该次调用的 `tool/result` 输出内容三者完全相同（按 surface 先后；缺少可见输出的调用不参与） | 保留较新，较早调用为可删候选 |
| `duplicate-text` | assistant 文本内容完全相同（长度阈值 `minTextChars` 默认 1） | 保留较新 |
| `same-file-coverage` | 同一文件路径（参数 `file_path` / `path` / `file` 等归一化）下，较新的读取半开区间覆盖较早读取区间（`offset/limit` 或 `start_line/end_line` 等；无区间参数视为全文），仅读工具 | 保留较新的读取 |

- 每条 hint 字段：`{ id, rule, label, seq, targetSeqs, targetSeq, seqs, tokens, freedTokens, count, keepSeq, relatedSeqs, reason（中文解释）, autoDelete: false, alsoRules? }`；`estimatedFreedTokens` 按组去重。建议是「可考虑清理」，不是 clean 计划；真要清理仍需显式执行 `clean` / `delete`。

### 固定与解锁（pin / unpin / pins）

- 命令：`/ctxmgr pin <seq,...>`、`/ctxmgr unpin <seq,...>`、`/ctxmgr pins`；工具 `context_manager` 同名 action `pin` / `unpin` / `pins`。作用域是当前会话，状态存只追加的 `plugin:context-manager/pin` 记录（`{ seqs, pinned }`），按记录顺序重放得到当前 pin 集合；plugin 记录不需要开放 turn/step。
- 只能锁定当前有效的上下文消息：必须仍在当前表面、不是墓碑、不是自动占位符，且类型为 `user/message` / `assistant/message` / `developer/message` / `tool/result`（`#<seq> 不是可锁定的当前上下文消息。`）。序号须为非负整数（`需要非负整数消息序号。`）。
- `/ctxmgr pins` 只列当前表面上仍有效的锁定消息：没有时输出「当前会话没有已锁定消息。」；有时输出「已锁定：#12、#13」并附机器可读的 `pins:12,13` 行。
- 保护范围：被 pin 的消息同时受以下操作保护——`clean`（组内任一成员被 pin 则整组不入选）、自动清理（auto-prune：被 pin 的 seq 及其 `callId` 进入 `pinnedCallIds`）、显式删除与整轮删除（`assertUnpinned` 报 `消息 #<n> 已锁定；请先解锁。`）、手动 `lighten`。需要先 `unpin` 解锁后才能操作。

### 单条轻量化（lighten）

- 命令：`/ctxmgr lighten <seq> [metadata|head|edges]`，默认 `metadata`；工具同名 action `lighten`（参数 `seqs` / `mode`）。只支持**尚未轻量化、非错误、纯文本**的当前 `tool/result`（内容为字符串，或全部是 text 块）。
- 三种模式（摘要都是与自动清理同款的占位头 `[ctxmgr auto-pruned · turn N · tool · X chars ≈ Y tok]`）：
  - `metadata`（默认）：只保留占位头，即工具 / 轮次 / 原始大小等元数据，不回显正文。
  - `head`：占位头后追加 `head:` 与开头最多 320 字符（更长时带 `…`）。
  - `edges`：占位头后追加 `head:` 与开头最多 160 字符、`…`、`tail:` 与末尾最多 160 字符。
- 若所选模式的摘要不比原文短（字符数或估算 tokens 未减少），直接拒绝：「选定模式不能减少这条工具结果的上下文占用。」错误结果、含非文本块的结果不能轻量化：「错误或含非文本块的工具结果不能轻量化。」；非当前 `tool/result` 或已轻量化：「只支持尚未轻量化的有效工具结果。」；不在表面：「#<seq> 已不在当前表面。」；已 pin：「消息 #<seq> 已锁定；请先解锁。」。
- 应用方式：在原位置追加一条同类型 `tool/result` 表面替换，只改 `message.content`，payload 其余字段原样保留；原始事件仍在只追加日志里。台账写 `op: 'lighten'`、`seqs: [原 seq]`、`tombstoneSeqs: [占位消息 seq]`、`count: 1`、`estimatedFreedTokens`、`result: 'applied'`。
- 排队与生效：目标属于更早步骤且当前有开放步骤时立即生效（`applyLighten`）；否则写 `plugin:context-manager/pending`（`op: 'lighten'`，带 `mode`），由下一次 `agent/request` 的排队重放尝试执行，返回「已排队轻量化 #<seq>，将在下一次请求前尝试执行。原始结果保留。」；已在队列中会提示「#<seq> 已在轻量化队列中。」。
- 恢复：`restore <占位消息 seq>`（轻量化后新占位消息的 seq，生效回复会给出）或 `undo-batch <批次号前缀>` 原位恢复。轻量化复用 `plugin:context-manager/auto` 记录保存占位消息 → 原始事件的对应关系与 `mode`，不新增记录类型；`restore` / `undo-batch` 走既有排队恢复路径。这些内部类型只是实现说明，使用 `/ctxmgr` 不需要记。

## 表面替换、排队与重放保护

- 删除是追加一条空 developer 消息，墓碑投影成空消息，会话日志只增不改、可重放。目标属于更早步骤且当前有步骤打开时，立即从模型上下文移除；会话空闲或目标含进行中步骤时，写入 `plugin:context-manager/pending` 记录，在下一个 `agent/request` 组装前应用——也就是「下次发消息时它就不在上下文里了」。
- 排队返回文案会讲清机制：DSH 要求墓碑 / 恢复记录写在回合步骤内，当前没有可安全写入的步骤，所以记录在下一回合开始时写入；转录的待生效卡与弹窗「待生效（下一回合）」区现在就能看到，写入后即成为可恢复记录。
- 恢复默认走队列——**例外**：1.11.0 起恢复被删的**用户消息**当场原位重建，会话空闲也立即生效，因为 `user/message` 是 DSH 唯一允许没有开放 turn/step 的表面类型；开发者消息、助手副本与工具组仍排到下一回合，返回文案会如实说明。
- 重放保护与兼容：队列存在会话日志里，重启不丢；应用完追加 `plugin:context-manager/ack`，已确认的排队记录不会再次应用；目标已消失则以 `skipped` 收尾。**入队后新增的锁定（pin）保护**：重放 `delete` / `clean` 时先按 `planDeletion` 展开目标闭包（含关联的 assistant/tool 组成员），若闭包含已 pin 的 seq，只把这一条目标 `ack` 为 `skipped` 并写 `result:'skipped'` 台账（注明被锁序号），同批次其余未锁目标照常执行；`clean` 允许闭包成为 `groupSeqs` 的子集（前序目标已移除部分成员），仅当闭包出现入队时不存在的新成员才按「清理组已并入新消息」跳过。重放 `delete-turn` 使用 `skipPinned:true` 逐个组跳过含锁组、删除其余未锁组（`partial` 生效时 ack `applied` 并在 detail/台账 `reason` 写明跳过的锁定序号；全部被锁则整轮 `skipped`）。重放 `lighten` 遇锁也记 `skipped` 并补写 skipped 台账，不再走 `failed`。
- 撤销与可撤销候选判定：批次是否可撤销以「当前有效墓碑集合」为准——`activeTombstoneSeqSet` 通过 `deletedFromSurface`（排除已有 `restored-assistant-<墓碑seq>-` 副本的墓碑，即使墓碑记录因追加式恢复仍留在表面）加仍是 `isAutoPlaceholder` 的占位符 seq 计算；再剔除处于未 ack `restore` 队列中的墓碑（`pendingRestoreSeqSet`），并用 `planRestore` 预检剔除残缺组。`op:'undo'` 台账的 `reason` 不再用于永久排除原批次。`restoreMessages` 与排队 `delete-turn` 在写任何记录或执行原位恢复之前先预检 `ensureAgentListener`，无可用 Agent 请求作用域时零副作用报错。旧版 `dsh-message-manager` 写入的墓碑（`kind: message-manager`）与排队记录（`plugin:message-manager/pending` / `ack`）仍被识别，升级无需清理日志。
- 整轮删除拆成逐个节点（或工具组）的独立墓碑，每条保有自己的恢复语义，已有墓碑不被覆盖。

## 恢复能力边界

用户消息与普通上下文消息恢复到原表面位置。助手纯文本消息追加到会话末尾（DSH 不允许 assistant 消息作为带 source 引用的表面替换）；助手工具调用组整组追加到末尾以保持合法工具生命周期；单独的工具结果、带工具变更的上下文消息、系统提示词不支持恢复。恢复助手消息会在聊天记录末尾新增内容副本，原删除记录仍留在日志里。恢复被删的用户消息是原位替换（见上节）。

## 审计台账与撤销

- 批次审计：每次删除、整轮删除与按预算清理都会生成 `batchId`，写进墓碑消息的 `source`：`{ kind: 'context-manager', batchId: '<uuid>' }`。`kind` 仍是唯一标记，因此旧墓碑没有 `batchId` 也照常识别与恢复。
- 台账：每次操作在会话日志追加一条 `plugin:context-manager/batch` 记录——`batchId`、`op`（`delete` / `delete-turn` / `clean` / `compact` / `undo`）、`seqs`、`tombstoneSeqs`、`estimatedFreedTokens`、结果（`applied` / `queued` / `skipped` / `failed`）与 `reason`。台账只增不改，随会话日志持久化，重启后仍可查，不写外部文件。
- 批次号也写进墓碑 `source`：`{ kind: 'context-manager', batchId: '<uuid>', recall: [...] }`；`kind` 仍是唯一标记，旧墓碑没有这些字段也照常工作。
- `/ctxmgr batches` 把这些记录按 `batchId` 归组、按批次一行显示：「先排队、后应用」的批次显示为 `排队中 → 成功` 一行，而不是两行、被误读成两次操作；批次与记录数不一致时表头显示 `共 N 个批次 / M 条记录`（`…另 N 个更早的批次未展开` 标记被显示上限折叠掉的更早批次）。日志本身仍只增不改，只有显示层分组；一个批次本来就可能有「排队」与「应用」两条记录。
- 批次行汇总的是**真正落地**的记录：条数与释放 tokens 只累加 `applied` 记录（排队批次按目标逐条重放，所以这样才能给出正确合计），`skipped` / `failed` 目标不贡献任何数字。进程内已读到的台账记录按会话缓存且只增不减，扫描抖动不会让 `/ctxmgr batches` 瞬间读成空台账。排队操作保留自己的 `op`（`clean` 仍是 `clean`），台账记的是用户实际执行的操作。
- 撤销：`/ctxmgr batches` 查看台账；`/ctxmgr undo-batch [batchId]` 撤销最近一次或按 batchId 前几位撤销指定批次（工具 `action=batches` / `action=undo-batch`）。撤销复用既有 restore 路径（持久队列 + ack 防重复应用），不是新的恢复机制，并会留下自己的 `op=undo` 台账记录。

## 召回指针与原文取回

- 每条墓碑的 `source` 是 `{ kind: 'context-manager', batchId, recall }`，其中 `recall` 最多 8 条 `{ seq, role, preview }`（`RECALL_MAX_ENTRIES = 8`），`preview` 截断到 80 字符（`RECALL_PREVIEW_LIMIT = 80`）。只存 seq、角色与一行摘要，不写消息全文；墓碑的 content 仍为空数组——墓碑必须投影成空消息。老墓碑没有这两个字段也照常工作。
- 取回原文：`recall` 里的 `seq` 就是原始事件的会话序号，可用 `@deepseek-ai/dsh-tool-session-query` 的只读工具 `session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read` 按关键字检索或读取完整未删节事件（JSON）；搜索会排除调用方会话、按工作区 `cwd` 授权。所以「删除」是从主上下文卸载到可检索存档，不是擦除——与 `dsh-context-redline`（迁移走）和压缩插件（摘要掉）区分开。
- 弹窗「已删除」行在拿不到原文时，用召回指针显示「可召回 #seq · 摘要」。

## 局部压缩（compact）

- `/ctxmgr compact <起序号> <止序号>`（工具 `context_manager` + `action=compact`，参数 `start` / `end`）调用官方 `ctx.compaction.compactRegion(start, end, agentCtx, signal)`。start / end 是表面位置序号，不是数值大小顺序，两端必须工具配对平衡，否则引擎报 unbalanced。
- 它只作用于用户选区，不做全局阈值压缩；需要环境加载压缩后端（如 `dsh-compaction-basic`），没加载时给明确中文提示并把失败写进台账。服务通过 `ctx.get('compaction')` 可选获取，插件不硬依赖；成功与失败都会在台账留一条 `op: 'compact'` 记录（含被遮蔽的节点数与 tokens）。
- 与 delete / clean 的区别：delete / clean 是移出上下文、可恢复且无摘要，compact 是把一段换成一条官方摘要、不能按消息恢复，但原始会话日志仍只增不改。2.0 起选区含锁定消息时不提交给压缩引擎。

## 自动清理（auto-prune，1.12.0 起默认开启）

**默认开启。** 可在补丁里用 `autoPrune.enabled: false` 全局关闭，或只关当前会话（`/ctxmgr auto off` / `/autoprune_off`）。

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    autoPrune:
      enabled: true               # 默认开；false 全局关闭
      keepRecentTurns: 1          # 最近一轮完整保留
      minChars: 1000              # 短于此长度的结果永不处理
      preserveErrors: true
      preserveNonText: true       # 含图片 / 非文本块的结果跳过
      excludedTools: [skill, write, edit, task]
      placeholderPreviewChars: 80 # 占位符里回显的开头预览字数
```

- 生效时机：在 `agent/request` 上注册的静默 pass，排在排队操作重放之后、请求派生之前、开放 step 内执行。`planAutoPrune` 读取当前表面，先找出所有 `turn < currentTurn` 且表面仍有 `tool/result`（含已生成的占位符）的已结束轮次，从新到旧保留前 `keepRecentTurns` 个作为保护集 `protectedTurns`（`cutoffTurn` 为保护集中最小轮号；`keepRecentTurns=0` 时保护集为空、`cutoffTurn=currentTurn`）。纯文字/空轮/中止轮不占名额，已清理的轮不会导致窗口往前滑。再挑出满足以下条件的 `tool/result` 节点：`turn < cutoffTurn` 且不在 `protectedTurns` 内、还不是占位符、未被 pin、不是错误结果（`preserveErrors` 时）、不含非文本块（`preserveNonText` 时）、工具未被豁免、长度 ≥ `minChars`。没有 `toolCallId`（恢复后无法固定）或解析不到工具名（无法执行豁免名单）的节点直接跳过——失败时保守不动。2.0.0 起 pin 参与跳过：`autoPinnedCallIds` 把被 pin 的 seq 上的 `callId` 与恢复过的 `auto-pin` 合并为 `pinnedCallIds`，被 pin 的工具结果或调用不会再被自动清理。
- 占位符：每条命中都追加一个 `tool/result` 表面替换，payload 其余字段原样保留，只把 `message.content` 换成 `[ctxmgr auto-pruned · turn N · tool · X chars ≈ Y tok]`（可带 `head:` 预览）——这正是 DSH 允许的重写方式（`@deepseek-ai/dsh-session-store/src/surface.ts:158`）。只改 `message.content`，所以工具调用配对、元数据和只追加的原始日志全都完好。
- 记录：每轮 pass 写一个台账批次（`op: 'auto-prune'`，单位「条工具结果」），每个占位符写一条 `plugin:context-manager/auto` 记录（`placeholderSeq → originalSeq / callId / tool / turn / charsBefore / tokensBefore / tokensAfter / freedTokens / batchId`）。自动批次走同一套台账。
- 恢复：`planRestore` 要求占位符前缀与对应 `auto` 记录同时命中（真实结果里恰好带该前缀不会被误判为占位符），读取原始 `tool/result` 事件并用原 content 重放（同样只改 `message.content`），随后追加 `plugin:context-manager/auto-pin`（按 `callId`），之后各轮自动清理都会跳过它。`/ctxmgr auto undo` 恢复最近一批仍有存活占位符的自动批次，自动跳过已离表的记录；直接 `restore` 单条也写 pin。
- 会话开关与轮数覆盖：`/ctxmgr auto on|off|toggle` 写会话级 `plugin:context-manager/auto-setting` 记录（`{ enabled }`，不需要开放 step），覆盖插件默认开关。`/ctxmgr auto turns <0-50>` 写 `{ keepRecentTurns }` 覆盖本会话保留轮数；`turns default` 写 `{ keepRecentTurns: null }` 恢复默认轮数；`/ctxmgr auto follow` 写 `{ enabledReset: true }` 让开关恢复跟随全局（不动自定义轮数）。`resolvedAutoConfig` 合并全局配置与会话覆盖，`autoPrunePass`、`auto preview`、`auto status` 与 `ui-status` 全部读取同一份合并结果。支持原生配置表单的宿主可在插件设置调整全局 `autoPrune`，保存后不重启插件；非法补丁值会被宿主拒绝，旧版中不规范的数值或布尔值需先修正。无原生配置时仍从补丁读取，非法值按旧逻辑告警并回退默认。
- 上限与失败处理：单次 pass 最多写 40 条占位符（`AUTO_MAX_PER_PASS`），老会话首次开启分摊到后续请求，不会一次写爆单个请求；单条失败或整轮失败都只记日志并跳过，不会抛进请求路径。
- 展示克制：不新增转录卡片、红点或通知；聊天里的简短占位保持不变。弹窗底部的「自动清理」只展开详情，详情里才提供独立的会话开关、只读预览和指定批次恢复。手动批次的撤销不与自动清理混用。
- 面板直连通信（2.2.0 起）：`remote.commands.execute` 按宿主契约强制写入 `command/run` / `command/done` 并在聊天流渲染为命令卡片，因此面板状态读取与按钮操作改走宿主认证通道上的 `POST /api/ctxmgr.panel`（`ctx.connection.fetch.register` 注册，Host 提供 `connection.fetch.register` 时才挂载）。路由内部与 `/ctxmgr` 斜杠命令共用同一个 `executeRaw(agent, rawInput)`，不写命令生命周期事件。客户端只读查询（`queryHost`）在该接口不可用时**绝不回退**斜杠命令（静默降级为本地折叠状态 + 「重试」按钮）；写操作（`executeCommand`）优先走直连接口，仅当 HTTP `404` 且响应体不是本插件的 `{ kind: ... }` JSON（即路由未挂载的旧 Host）才回退斜杠命令——一旦收到响应或发生网络异常绝不跨通道重发，防止删除等写操作被执行两次。召回卡上的恢复按钮同样走 `executeCommand`。
- 按钮配色兼容（2.2.0 起）：壁纸插件（如 `dsh-plugin-wallpaper-engine`）会把 `--dsw-alias-bg-base` 置为 `transparent !important`，因此危险实心按钮固定使用 `--dsw-static-red-600` 背景 + `--dsw-alias-label-on-color` 白字（深浅色主题均高对比）；主按钮使用官方配对的 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`（深色主题 `brand-primary` 为近白 `#f9fafb`，须配深黑前景字）。
- 状态与预览：`/ctxmgr auto status` 和面板区分原结果所属轮与实际执行轮／步骤；没有坐标的旧记录明确显示未记录。`brief` 仍提供单行状态；`preview` 与实际执行共用 `planAutoPrune`，不改动任何内容。
- 命令：`/ctxmgr auto status | brief | preview | on | off | follow | turns <0-50|default> | undo`（另有 `toggle`）。DSH 的命令注册表是扁平的（一个注册名一条，子命令只是 `rawInput`，无参数补全），所以常用动作另有顶层快捷指令：`/autoprune`（不带参数看状态，或带 `status | preview | on | off | undo`）、`/autoprune_on`、`/autoprune_off`、`/autoprune_preview`、`/autoprune_undo`。`context_manager` 模型工具不暴露 auto。
- 默认值依据（本机 216 份 DSH v4 会话日志，84,725 个事件、12,787 条工具结果）：工具结果占表面文本的 55.7%；1000 字以下的结果占调用次数的 63%，却只占工具结果字符的 6.4%，而 1000 字以上的占调用次数 37%、占字符 93.6%；光 `read` 一个工具就吃掉 44.8% 的字符。日志里工具结果本身不带 `toolName`，所以工具名是用 `toolCallId` 跟 `tool/call` 关联出来的；`skill` 默认排除，因为它返回的是指令而不是数据，清掉会出问题。策略模拟（真实 `usage.totalTokens` 校准）：`keep=1 / minChars=1000` 在多轮会话中约省 22.4% prompt token、清理 1859 条。

## 转录同步与两相召回卡（1.9.0 起默认开启）

- 转录跟随模型表面：被删的行、墓碑、原位恢复留下的重复项都隐藏，恢复时行会回到该在的位置。隐藏只作用于客户端渲染，会话日志、模型 surface、墓碑、持久队列、ack、台账与 `compact` 语义都未改。
- 轮视图状态与锁定：面板「按轮删除」的「进行中」标记以当前**未闭合轮（openTurn）**为准（本地折叠窗口内 `turn/start`、`turn/end`、`step/start`、`step/end` 事件优先，Host `ui-status` 的 `openStep` 仅作分页兜底），纯文字已闭合轮或刚结束但排在最后的轮不再误标进行中；`/ctxmgr turns` 的 `inProgress` 同样改为 `openTurnNumOf` 判定。含锁定消息（经 `expansionFor` 展开删除闭包后与 pin 集相交）的轮次复选框和删除按钮禁用并提示具体锁定序号，「全选」只选中无锁轮，提交 `deleteturn` 只包含无锁轮。
- 两相召回卡（1.10.0 起）：空闲时删除只写队列，墓碑要等下一回合才落地；现在先出「已排队」待生效卡（只读），墓碑落地后同一位置变成「已移出上下文 · N 条 · ↩恢复」，点一下就排队恢复。弹窗同时新增只读的「待生效（下一回合）」区，与卡同源。
- 一批一卡（1.11.0 起）：同 `batchId` 的墓碑折叠成**一张折叠卡**，展开看逐条明细，一条命令恢复其中所有可恢复项（`restorableSeqs` / `partial`）。**用户**消息恢复当场原位生效，会话空闲时也一样；助手 / 工具 / developer 记录仍排队并如实告知。
- 开关：用插件设置或补丁 `syncTranscript: false` 关闭。原生配置表单保存后，宿主更新各已打开会话的设置记录；客户端据该记录更新。只支持补丁的宿主在下一次插件启动时读入配置。
- 卡片属于转录同步的一部分（`syncTranscript: false` 就没有卡片），所以一张原位卡会把前后的 `process` 分组切成两段，更早的轮次也要等加载完才渲染。
- 已知瑕疵：失败的一轮可能留下一个空的 process 行（`llm/retry` 不带消息 UUID）；隐藏是行级的；切换会话时可能短暂沿用上一会话的隐藏集合；客户端只渲染已加载的事件窗口，更早的轮次往上滚 / 点「加载更早」才出现，窗口外的目标通过 `missingSeqs` 安全降级。
- 实现细节（节点形状、签名、keyed slot、组卡 data 契约、长会话分页等）见 [transcript-sync.md](transcript-sync.md)。

## 对话框

点标题栏的列表图标就是「上下文管理」。里面有：

- **清理工作台**：预算、策略（`space` 空间优先 / `balanced` 均衡 / `cache` 缓存优先）与**预览**（跑的也是同一套 dry run，结果取 Host 原文并带 `plan:` 计划编号）；执行必须基于最近一次预览，预算或策略变化后要重新预览。
- **规则建议**：只读拉取 `/ctxmgr recommend` 的原文，不会自动删除或写任何记录。
- **当前消息**：按角色、工具过滤与关键字搜索只影响显示；可按对话顺序或估算 token 升 / 降序排序；用户行受**保护**；每行可锁定 / 解锁，普通文本工具结果可直接轻量化（先选模式再确认）。**全选只选当前视图可见行**；已选但被过滤隐藏的行不受全选 / 清空影响，界面提示「另有 N 条已选不在当前视图」，并提供「清除隐藏选择」。用户消息与不可恢复的已删行维持原有的不可选 / 受保护逻辑，删除确认不削弱。
- 轮次
- 待生效（只读，「待生效（下一回合）」）
- 已删除（逐条恢复、批次号、召回兜底）
- footer 还有一行可点的灰字自动清理状态

**删除只改变之后的模型输入，不是安全擦除。**

## 安装、迁移与兼容

- 推荐从 npm 安装 `@xian-yu-zhao/dsh-context-manager@2.1.0`；省略版本号则使用 `latest`。也可以从 GitHub 默认分支安装（可能与 npm 不同版本）、用 `file:` 安装 `npm pack` 打出的 tgz，或用 `link:` 链接开发目录。选择一种来源即可。
- 装完刷新页面（F5）或重启，会话标题栏右边就会出现列表图标。
- 迁移：从旧包迁过来（`dsh-message-manager` 1.5.0，或不带作用域的 `dsh-context-manager` ≤1.7.4）先卸再装：`plugin_manager remove_bundle target=dsh-message-manager` → `plugin_manager remove_bundle target=dsh-context-manager` → `plugin_manager install_bundle target=@xian-yu-zhao/dsh-context-manager@<version>`。
- bundle id 仍是 `include:context-manager`，日志格式没动，所以旧墓碑（`kind: message-manager`）和排队记录（`plugin:message-manager/pending` / `ack`）照常识别，不需要清理任何日志文件。不带作用域的那个包已经在 npm 上标记废弃，`@xian-yu-zhao/` 这条线才是正式发布线（npm 不允许覆盖已发布版本，所以修 bug 一律换新版本号）。
- 环境要求：DSH `0.2.1-rc.2` 及以上（兼容沿革：1.12.0 曾在 `0.2.2-rc.5` 实测；当前本机运行 `0.3.0-rc.5`；2.0.0、2.1.0 已过本地自动化测试并在 `0.3.0-rc.5` 完成 UI 实机验收），且需要一个运行中的会话；局部压缩（`compact`）需要装一个已加载的压缩后端（例如 `dsh-compaction-basic`），其余功能不依赖它；全本地运行，不发网络请求，不上传任何数据。
- 关闭插件后标题栏入口、`/ctxmgr` 与工具消失，但已写入的删除记录保留。

## 其他行为限制

- 系统提示词与尚未落盘的消息（如正在流式生成）不可删；墓碑本身不能再当消息删除，请改用 `restore`。
- `foldSurface` 会忽略缺 `seq` 的畸形表面对象；需要会话处于运行状态。
- 模型也能调 `context_manager` 工具，`action` 取 `delete-turns` / `delete` / `clean` / `recommend` / `pin` / `unpin` / `pins` / `lighten` 等。工具描述里写明了**只在用户明确要求时使用**。
- 这些限制与 2.0.0 新增边界（见上）叠加生效。
