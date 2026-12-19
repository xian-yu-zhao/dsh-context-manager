![在上下文管理弹窗中选中一整轮对话并从模型上下文中移除](preview.svg)

- 回退到某一轮的开始：`/ctxmgr turns` 查看轮号，`/ctxmgr deleteturn 5` 把该轮整体移出上下文，然后重新提问。
- 清除废物信息：`/ctxmgr list` 找到序号，`/ctxmgr delete 12,13,14` 按条清掉报错日志与试错指令。
- 让模型忘掉过时的中间结论：删掉被推翻的方案所在的轮次，避免它反复引用旧结论。
- 止损边界：只移出模型上下文，原始会话日志与聊天记录仍留在本地会话文件里，本插件不是擦除工具。

- token 估算：列表里的 `≈N tok`、总计与 `clean` 排序都来自 `core.js` 的 `estimateMessageTokens`。ASCII 文本沿用 `dsh-token-meter` 的密度（4 字符 ≈ 1 token）；CJK / 全角字符按约 1 字符 1 token 计价——旧的 4 字符规则把中文低估约四倍。每个内容块 +4、每条消息角色开销 +4 不变，空内容（墓碑）仍为 0。
- Host 有 token-meter 时优先用 `ctx.tokenMeter.measure()` 的节点定价；没有时本地估算兜底，并用于 `clean` 排序、`≈N tok` 标签与总计。
- 仍只是启发式估算：密集 JSON 与混排文本依旧只是近似，实际省下的 token 可能与显示值有差异。
- 按预算清理：`/ctxmgr clean 60000`（参数 `--min <n>` / `--protect <n>`；工具等价 `context_manager` + `clean`，对应 `minCandidateTokens` / `protectRecent`）把 `tool` / `assistant` 候选按估算 token 降序删除，达到预算即停止。用户消息与上下文消息永不入选，默认保护最近 3 条，候选默认 ≥100 tokens；删除复用同一套墓碑与持久队列，仍可恢复。
- 试运行：`/ctxmgr clean 60000 --dry-run`（别名 `-d` / `dryrun` / `预览`；工具 `action: 'clean'` + `dryRun: true`）列出确认执行时会移除的内容：候选池大小、将清理条数、预计释放 tokens，每条 `#序号 角色 ≈N tok · 预览`，外加 `确认执行：/ctxmgr clean <目标>` 行，候选池不够时给出差额提示。不删除任何消息、不写台账。预览与真实清理共用同一个 `planClean`，所以列出的序号就是确认清理会删掉的序号（表面未变的前提下）。

- 批次审计：每次删除、整轮删除与按预算清理都会生成 `batchId`，写进墓碑消息的 `source`：`{ kind: 'context-manager', batchId: '<uuid>' }`。
- `kind` 仍是唯一标记，因此旧墓碑没有 `batchId` 也照常识别与恢复。
- 台账：每次操作在会话日志追加一条 `plugin:context-manager/batch` 记录——`batchId`、`op`（`delete` / `delete-turn` / `clean` / `undo`）、`seqs`、`tombstoneSeqs`、`estimatedFreedTokens`、结果（`applied` / `queued` / `skipped` / `failed`）与 `reason`。
- 台账只增不改，随会话日志持久化，重启后仍可查，不写外部文件。
- `/ctxmgr batches` 把这些记录按 `batchId` 归组、按批次一行显示：「先排队、后应用」的批次显示为 `排队中 → 成功` 一行，而不是两行、被误读成两次操作；批次与记录数不一致时表头显示 `共 N 个批次 / M 条记录`（`…另 N 个更早的批次未展开` 标记被显示上限折叠掉的更早批次）。日志本身仍只增不改，只有显示层分组；一个批次本来就可能有「排队」与「应用」两条记录。
- 批次行汇总的是**真正落地**的记录：条数与释放 tokens 只累加 `applied` 记录（排队批次按目标逐条重放，所以这样才能给出正确合计），`skipped` / `failed` 目标不贡献任何数字。进程内已读到的台账记录按会话缓存且只增不减，扫描抖动不会让 `/ctxmgr batches` 瞬间读成空台账。排队操作保留自己的 `op`（`clean` 仍是 `clean`），台账记的是用户实际执行的操作。
- 撤销：`/ctxmgr batches` 查看台账；`/ctxmgr undo-batch [batchId]` 撤销最近一次或按 batchId 前几位撤销指定批次（工具 `action=batches` / `action=undo-batch`）。
- 撤销复用既有 restore 路径（持久队列 + ack 幂等），不是新的恢复机制，并会留下自己的 `op=undo` 台账记录。

- 召回指针：每条墓碑的 `source` 是 `{ kind: 'context-manager', batchId, recall }`，其中 `recall` 最多 8 条 `{ seq, role, preview }`（`RECALL_MAX_ENTRIES = 8`），`preview` 截断到 80 字符（`RECALL_PREVIEW_LIMIT = 80`）。只存 seq、角色与一行摘要，不写消息全文；墓碑的 content 仍为空数组——墓碑必须投影成空消息。老墓碑没有这两个字段也照常工作。
- 取回原文：`recall` 里的 `seq` 就是原始事件的会话序号，可用 `@deepseek-ai/dsh-tool-session-query` 的只读工具 `session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read` 按关键字检索或读取完整未删节事件（JSON）；搜索会排除调用方会话、按工作区 `cwd` 授权。所以「删除」是从主上下文卸载到可检索存档，不是擦除——与 `dsh-context-redline`（迁移走）和压缩插件（摘要掉）区分开。
- 局部压缩：`/ctxmgr compact <起序号> <止序号>`（工具 `context_manager` + `action=compact`，参数 `start` / `end`）调用官方 `ctx.compaction.compactRegion(start, end, agentCtx, signal)`。start / end 是表面位置序号，不是数值大小顺序，两端必须工具配对平衡，否则引擎报 unbalanced。
- 它只作用于用户选区，不做全局阈值压缩；需要环境加载压缩后端（如 `dsh-compaction-basic`），没加载时给明确中文提示并把失败写进台账。服务通过 `ctx.get('compaction')` 可选获取，插件不硬依赖；成功与失败都会在台账留一条 `op: 'compact'` 记录（含被遮蔽的节点数与 tokens）。与 delete / clean 的区别：delete / clean 是移出上下文、可恢复且无摘要，compact 是把一段换成一条官方摘要、不能按消息恢复，但原始会话日志仍只增不改。
- 旧墓碑没有 `batchId` / `recall` 也照常工作；弹窗「已删除」行在拿不到原文时，用召回指针显示「可召回 #seq · 摘要」。

- 表面替换与生效时机：删除是追加一条空 developer 消息，墓碑投影成空消息，会话日志只增不改、可重放。目标属于更早步骤且当前有步骤打开时，立即从模型上下文移除；会话空闲或目标含进行中步骤时，写入 `plugin:context-manager/pending` 记录，在下一个 `agent/request` 组装前应用——也就是「下次发消息时它就不在上下文里了」。恢复总是排队。排队返回文案会讲清机制：DSH 要求墓碑/恢复记录写在回合步骤内，当前没有可安全写入的步骤，所以记录在下一回合开始时写入；转录的待生效卡与弹窗「待生效（下一回合）」区现在就能看到，写入后即成为可恢复记录。
- 幂等与兼容：队列存在会话日志里，重启不丢；应用完追加 `plugin:context-manager/ack`，绝不重放两次；目标已消失则以 `skipped` 收尾。旧版 `dsh-message-manager` 写入的墓碑（`kind: message-manager`）与排队记录（`plugin:message-manager/pending` / `ack`）仍被识别，升级无需清理日志。整轮删除拆成逐个节点（或工具组）的独立墓碑，每条保有自己的恢复语义，已有墓碑不被覆盖。

- 台账字段（记录 `plugin:context-manager/batch`，只增不改、重启不丢、不写外部文件）：`batchId`（撤销记录同样带）、`op`（`delete` / `delete-turn` / `clean` / `compact` / `undo`）、`seqs`（消息序号或轮号）、`tombstoneSeqs`（实际写入）、`estimatedFreedTokens`（启发式估算）、`result`（`applied` / `queued` / `skipped` / `failed`）、`reason`。批次号也写进墓碑 `source`：`{ kind: 'context-manager', batchId: '<uuid>', recall: [...] }`；`kind` 仍是唯一标记，旧墓碑没有这些字段也照常工作。

- 自动清理（1.12.0，**默认开启**）：在 `agent/request` 上注册的静默 pass，排在排队操作重放之后、请求派生之前、开放 step 内执行。`planAutoPrune` 读取当前表面，挑出满足以下条件的 `tool/result` 节点：`turn <= 当前轮 - 1 - keepRecentTurns`、还不是占位符、未被 pin、不是错误结果（`preserveErrors` 时）、不含非文本块（`preserveNonText` 时）、工具未被豁免、长度 ≥ `minChars`。没有 `toolCallId`（恢复后无法固定）或解析不到工具名（无法执行豁免名单）的节点直接跳过——失败时保守不动。每条命中都追加一个 `tool/result` 表面替换，payload 其余字段原样保留，只把 `message.content` 换成 `[ctxmgr auto-pruned · turn N · tool · X chars ≈ Y tok]`（可带 `head:` 预览）——这正是 DSH 允许的重写方式（`@deepseek-ai/dsh-session-store/src/surface.ts:158`）。每轮 pass 写一个台账批次（`op: 'auto-prune'`，单位「条工具结果」），每个占位符写一条 `plugin:context-manager/auto` 记录（`placeholderSeq → originalSeq / callId / tool / turn / charsBefore / tokensBefore / tokensAfter / freedTokens / batchId`）。
- 恢复自动清理条目：`planRestore` 要求占位符前缀与对应 `auto` 记录同时命中（真实结果里恰好带该前缀不会被误判为占位符），读取原始 `tool/result` 事件并用原 content 重放（同样只改 `message.content`），随后追加 `plugin:context-manager/auto-pin`（按 `callId`），之后各轮自动清理都会跳过它。`/ctxmgr auto undo` 恢复最近一批仍有存活占位符的自动批次，自动跳过已离表的记录。`/ctxmgr auto on|off|toggle` 写会话级 `plugin:context-manager/auto-setting` 记录（plugin 记录不需要开放 step），覆盖补丁默认值；`autoPruneConfig` 每次启用时归一化配置，非法值告警并回退默认。单次 pass 最多写 40 条占位符（`AUTO_MAX_PER_PASS`），老会话首次开启分摊到后续请求，不会一次写爆；单条失败或整轮失败都只记日志并跳过，绝不抛进请求路径。

- 恢复能力边界：用户消息与普通上下文消息恢复到原表面位置；助手纯文本消息追加到会话末尾（DSH 不允许 assistant 消息作为带 source 引用的表面替换）；助手工具调用组整组追加到末尾以保持合法工具生命周期；单独的工具结果、带工具变更的上下文消息、系统提示词不支持恢复。恢复助手消息会在聊天记录末尾新增内容副本，原删除记录仍留在日志里。

- 行为限制：1.9.0 起聊天转录默认跟随模型表面——本插件删除的行与其墓碑会隐藏、恢复后重现，原始会话日志仍保留全部事件（详见 [transcript-sync.md](transcript-sync.md)；`syncTranscript: false` 回到 1.8.x 的转录行为）。1.10.0 起删除或恢复还会在转录里出一张**两相召回卡**：队列期即时显示只读的「已排队」待生效卡，墓碑落地后同一位置变成「已移出上下文 · N 条 · ↩恢复」并支持一键恢复；弹窗也新增只读的「待生效（下一回合）」区，与卡同源。1.11.0 起「已移出」相是**一次操作一张折叠组卡**（同 `batchId` 的全部墓碑，锚定组头）：折叠行「↩ 已移出 {totalCount} 条 · {groupCount} 处」，展开看各墓碑明细，一键按 `restorableSeqs` 走 `/ctxmgr restore seq,seq,…` 恢复整组（`partial` 只恢复可恢复的部分，单条不可恢复不会拖垮整批）；弹窗仍保持每个墓碑一行（刷屏指的是转录）。同时，恢复被删的**用户消息**会**当场原位重建**——会话空闲也立即生效，因为 `user/message` 是 DSH 唯一允许没有开放 turn/step 的表面类型；开发者消息、助手副本与工具组仍排到下一回合，返回文案会如实说明。卡片与隐藏只跟随客户端**已加载的事件窗口**：客户端首屏只开尾部页，往上滚（点「加载更早」或滚到顶）才 prepend 更早的一页，所以更早的轮次加载后才渲染，窗口外的目标安全降级（`missingSeqs`，从不猜测，因此不会误藏活消息）。卡片属于 Transcript sync（`syncTranscript: false` 时无卡），节点用 `groupTree: 'turn'`——原位卡会把所在 process 组一分为二，且 assistant 整轮被门控时卡仍显示；渲染器注册在 keyed slot `conversation.chat.node` 的命名空间化 key `context-manager-recall` 上，未知 kind 兜底为通用 `JsonBlock`，不会静默消失。系统提示词与尚未落盘的消息（如正在流式生成）不可删；墓碑本身不能再当消息删除，请改用 `restore`，`foldSurface` 会忽略缺 `seq` 的畸形表面对象；需要会话处于运行状态；关闭插件后标题栏入口、`/ctxmgr` 与工具消失，但已写入的删除记录保留；纯本地运行，不联网、不外发数据。
