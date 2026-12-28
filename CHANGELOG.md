# Changelog

## 2.2.0

- 新增（面板直连 HTTP API，不再往聊天流弹命令卡片）：Host 通过 `ctx.inject(['connection'], ...)` 挂载 `POST /api/ctxmgr.panel`（`connection.fetch.register` 注册、宿主 owner 认证与同源围栏内），与 `/ctxmgr` 斜杠命令共用 `executeRaw(agent, rawInput)`，因此不写 `command/run` / `command/done`。面板状态读取、自动清理设置、清理预览与执行、删除、恢复、锁定/解锁、轻量化及转录召回卡恢复全部优先走该接口。只读查询在接口不可用时绝不回退斜杠命令（降级为本地折叠状态 + 重试入口）；写操作仅在 `404` 且响应体非本插件 JSON 错误（旧 Host 未挂载路由）时回退斜杠命令，收到响应或网络异常后绝不跨通道重发，防止写操作重复执行。请求 `Content-Length` 超 64 KiB 直接拒绝 413。斜杠命令 `/ctxmgr ...` 保留给手动输入使用。
- 变更（自动清理保留窗口按「有工具结果的已结束轮」计数）：`planAutoPrune` 只把 `turn < currentTurn` 且当前表面仍有 `tool/result`（含已生成的自动占位符）的轮次纳入保留窗口，从新到旧保留 `keepRecentTurns`（默认 1，范围 0–50）个；纯文字回复、空轮、中止轮及工具结果已被手动删光的轮不占名额，已清理过的轮继续占名额（窗口不随清理往前滑）。`keepRecentTurns: 0` 表示刚结束的工具结果在下一次请求即可清理。`auto preview` 改用 `openTurnNumOf` 判定当前未闭合轮，在 `step/end` 与 `turn/end` 之间的间隙也与真实 `agent/request` pass 计窗口径一致。
- 新增（本会话保留轮数覆盖与恢复跟随全局）：`/ctxmgr auto turns <0-50|default>`、`/ctxmgr auto follow`，面板「自动清理」区同步提供轮数输入框、`1/2/3/5 轮` 预设、应用与恢复默认按钮，并显示「本会话自定义 / 跟随全局默认」来源标识。覆盖写入 `plugin:context-manager/auto-setting`（`keepRecentTurns` 数字或 `null`、`enabledReset: true`），持久化于会话日志，不影响全局 patch。`resolvedAutoConfig` 统一供 pass、preview、status、`ui-status` 读取。
- 修复（撤销可靠性与部分恢复失败后的可撤销性）：去掉 `op:'undo'` 台账 `reason` 字段一票否决；改用当前有效墓碑集（`deletedFromSurface` 排除已追加恢复副本的墓碑 + 仍存活的自动/轻量化占位符）、未 ack `restore` 队列排除集与 `planRestore` 预检共同判定可撤墓碑。恢复部分失败或被锁跳过后，剩余未恢复墓碑自动重新可撤，已恢复的绝不重复恢复。
- 修复（入队后新增锁定 pin 的重放保护）：重放 `delete` / `clean` 时若目标展开闭包含已 pin 消息，仅将该目标 `ack` 为 `skipped` 并写 `skipped` 台账（注明被锁序号），同队列其余目标照常执行；`clean` 入队记录补存完整闭包 `groupSeqs` 并允许重放闭包是其子集（前序目标已删部分成员不误报组变化）；重放 `delete-turn` 逐个组 `skipPinned:true` 跳过含锁组删其余（部分生效 ack `applied` 并写明跳过序号，全锁则 `skipped`）；`lighten` 遇锁记 `skipped` 并补写台账。混合恢复与排队 `delete-turn` 在写任何记录或执行即时恢复前先预检 `ensureAgentListener`，无 Agent 请求作用域时零副作用报错。
- 修复（轮视图进行中判定与含锁轮保护）：`/ctxmgr turns` 与面板「按轮删除」的「进行中」统一按当前未闭合 `openTurn` 判定（`ui-status` 附 `openTurn` 供分页兜底），纯文字已闭合轮与刚结束的最后一轮不再误标进行中。面板按删除闭包计算与 pin 集相交的「含锁轮」，禁用其复选框与删除按钮并提示锁定序号，「全选」只包含无锁轮；Host `deleteturn` 仍做二次拦截兜底。
- 修复（面板按钮文字不可见）：壁纸插件（`dsh-plugin-wallpaper-engine`）会把 `--dsw-alias-bg-base` 置为 `transparent !important`，此前危险按钮用它当文字色导致全透明。现危险实心按钮固定 `--dsw-static-red-600` 背景 + `--dsw-alias-label-on-color` 白字；主按钮（预览、应用、开启自动清理等）使用官方配对的 `--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`（修复深色主题 `brand-primary` 为近白 `#f9fafb` 时白底白字不可见）；预设高亮使用 `label-primary`。顺带升级面板卡片、状态圆点胶囊、统计胶囊与按钮分级视觉。
- 兼容与验证：无新增运行时依赖；bundle id、客户端 loader id、旧墓碑 / 队列 / ack / 台账记录格式向后兼容（新增可选字段 `groupSeqs` 与 `auto-setting` 字段对旧版透明）。Node 全量测试与 DSH `0.4.0-rc.1` 自带 Electron schema 测试通过，并在注入壁纸透明变量与真实 DSH 深色 token 下完成无头浏览器端到端渲染与直连 API 验证。

## 2.1.0

- 面板的「撤销本次」和历史批次撤销按完整批次编号执行，不会误选随后产生的自动清理批次。
- 自动清理增加独立详情入口，提供会话开关、只读预览、近期记录和指定批次恢复；显示原结果轮次与实际清理轮次／步骤。自动清理规则和默认配置不变。
- 新增只读 `/ctxmgr ui-status`：返回当前会话自动清理状态与规则、最近 8 条自动清理坐标、最近可恢复自动批次以及真正可撤销的手动批次；`clean` / `delete` / `deleteturn` / `lighten` 成功回执附完整 `batch:<id>` 标记。
- 兼容：不新增运行时依赖；bundle id、客户端 loader id、会话日志格式、清理窗口与默认值不变；旧无参 `/ctxmgr undo-batch` 保持原选择逻辑。自动清理记录与台账新增 `appliedTurn` / `appliedStep` 字段，旧记录缺坐标时标「未记录」。
- 验证：2.1.0 自动化测试使用系统 Node 与 DSH `0.3.0-rc.5` 自带 Electron 运行；界面已在 `0.3.0-rc.5` 人工验收。

## 2.0.0

- 新增插件配置表单（宿主支持原生配置时）：可调整自动清理规则和转录同步，不需要重启插件。旧宿主保留补丁路径。请求侧增量维护工具名及锁定索引，清理预览复用配对索引。

- 新增（按策略的分组预算清理）：`/ctxmgr clean <目标token> --strategy space|balanced|cache [--dry-run]`，默认 `space`（保持旧偏好，非法值也回落 `space`）。`space`（空间优先）按组唯一估算 tokens 降序（同分 seq 升序）；`balanced`（均衡）把「组 `tokens / count`（每条受影响消息平均释放 token）」的名次与「组最早 surface 位置靠后」的名次相加（两项同权），从和最小的组开始选，同分比密度、tokens、seq；`cache`（缓存优先）按组在当前 surface 上的最早位置索引 `firstIndex` 降序，让未变化的前缀尽量长——按 surface 位置而不是 seq 数值（恢复出的消息可能是更大的新 seq 却位于早期）。三种都是纯估算读法：预算与节省均为启发式估算，不是实际账单，`cache` 也不估算真实缓存命中率。`--dry-run` 预览返回 `plan:<计划编号>`；执行时可用 `--expect <计划编号>`（工具 `clean` 的 `expect`）把执行固定到那次预览，预算、策略或上下文变化后拒绝并要求重新预览。旧 `--min` / `--protect`、`--dry-run` 别名与工具参数全部保留，`compact` 不变。
- 变更（clean 成组与整组保护）：`planGroupedClean` 以 `planDeletion` 的工具调用闭包为最小单位，再做超图连通分量合并——一次并行工具调用及其结果、同一 assistant 的工具调用与结果、经共享 `callId` / 结果连通的节点同组；组内任一成员命中用户 / 上下文 / 系统 / 最近 `protectRecent` 条（按当前可见消息列表尾部计数，默认 3）/ 已 pin，整组不入选；整组唯一 token 低于 `minCandidateTokens`（默认 100）也不入选。用户消息与上下文消息永不入选。旧 `planClean` / `formatCleanPlan` / `planDeletion` 保留供旧路径兼容。
- 新增（只读清理建议）：`/ctxmgr recommend` 只读，不删除、不写日志 / 台账 / plugin 记录；三条规则 `duplicate-tool-call`（工具名 + `arguments` 文本 + 该次调用的 `tool/result` 输出三者完全相同，保留较新；缺可见输出的调用不参与）、`duplicate-text`（assistant 文本完全相同，保留较新）、`same-file-coverage`（同一文件路径下较新读取区间覆盖较早读取区间，仅读工具；同参不同输出的 `read` 仍可单独命中，不与 exact 规则合并）只提示，`autoDelete:false`；受保护组（用户 / 上下文 / 最近 / pin）不出现在建议里。输出写明「仅提示，不会自动删除 / 不会写入记录」。工具 `context_manager` 新增同名 action `recommend`。
- 新增（当前会话锁定）：`/ctxmgr pin <seq,...>` / `unpin <seq,...>` / `pins`（工具同名 action）。只能锁定当前有效上下文消息（非墓碑、非自动占位符，限 user / assistant / developer 消息与 tool/result），状态存只追加的 `plugin:context-manager/pin` 记录（`{ seqs, pinned }`），作用域为当前会话；`pins` 只列当前表面上仍有效的锁定消息。被 pin 的消息同时保护 `clean`（整组）、自动清理（auto-prune）、显式删除 / 整轮删除与手动 `lighten`，需先 `unpin` 才能操作。
- 新增（单条轻量化）：`/ctxmgr lighten <seq> [metadata|head|edges]`（默认 `metadata`；工具同名 action `lighten`，参数 `seqs` / `mode`）。只支持尚未轻量化、非错误、纯文本的当前 `tool/result`：`metadata` 只保留占位头（工具 / 轮次 / 原始大小等元数据）；`head` 追加开头最多 320 字符；`edges` 追加开头与末尾各最多 160 字符；摘要不比原文短时拒绝。只改 `message.content`、原位追加 `tool/result` 表面替换，原始日志保留；有开放步骤且目标在更早步骤时立即生效，否则写 `plugin:context-manager/pending`（`op: 'lighten'`，带 `mode`）由下一请求重放。台账记 `op: 'lighten'`；`restore <占位消息 seq>` 或 `undo-batch` 原位恢复。轻量化复用 `plugin:context-manager/auto` 记录保存对应关系与 `mode`，不新增记录类型。
- 修复（面板全选）：全选只作用于当前角色 / 搜索视图里可见的当前消息行；先前已选、被过滤隐藏的行不受全选 / 清空影响，并提示「另有 N 条已选不在当前视图」，可一键「清除隐藏选择」；用户消息与不可恢复的已删行维持原有的不可选 / 受保护逻辑，删除确认不削弱。
- 文档：面向中文社区维护中文文档——`README.md` 精简到 140 行，把默认值、配置示例、统计依据、记录字段与已知瑕疵分流到 `docs/DETAIL.zh.md`，维护说明集中到中文 `CONTRIBUTING.md`；`README.en.md` 与 `docs/DETAIL.md` 保留为 1.12.0 历史英文档，不再逐版同步，中文首页与中文详情不再主推英文版（打包与 locale 保持兼容）。README 元信息补上 `Version:` 字样，修复版本一致性守卫。
- 兼容：不新增运行时依赖；版本升至 `2.0.0`；bundle id、客户端 loader id、会话日志格式、旧墓碑 / 队列 / ack / compact / 转录同步语义不变；旧 clean 参数与旧规划函数保留；新增 `plugin:context-manager/pin` 记录与 `clean` 的 `strategy` / `lighten` 的 `mode` 参数。
- 验证：2.0.0 的自动化测试使用 DSH `0.3.0-rc.5` 自带的 Electron 和原生配置模块运行；1.12.0 曾在 DSH `0.2.2-rc.5` 验证。

## 1.12.0

- 新增（auto-prune / 静默自动清理旧工具结果，**默认开启**、可按补丁或会话关闭）：每次请求派生之前（`agent/request`，排在排队操作重放之后、仍在开放 step 内）把保留窗口之外（`turn <= 当前轮 - 1 - keepRecentTurns`）的 `tool/result` 内容替换为可恢复占位符 `[ctxmgr auto-pruned · turn N · tool · X chars ≈ Y tok]`（可选带 `head:` 首 80 字预览）。只改 `message.content`，其余 payload 字段（`toolCallId`、`turn/step`、`meta`、`error`）原样保留，满足 DSH 对 tool-result 重写的约束；原事件、墓碑、队列、compact 与转录同步一行未改。单次 pass 最多写 40 条占位符（`AUTO_MAX_PER_PASS`），余下候选留给后续请求，避免首次在老会话上一次性写数百条；台账把一次 pass 记成一个批次，`count` 与可撤销的 `tombstoneSeqs` 因此一致。
- 默认值（由本机 216 个 DSH v4 会话日志 / 84,725 事件 / 12,787 条 `tool/result` 实测决定）：`enabled:true`（默认开启；补丁 `autoPrune.enabled: false` 全局关闭，`/ctxmgr auto off` / `/autoprune_off` 只关本会话）、`keepRecentTurns:1`、`minChars:1000`、`preserveErrors:true`、`preserveNonText:true`、`excludedTools:[skill, write, edit, task]`、`placeholderPreviewChars:80`。依据：工具结果占 surface 文本 55.7%；<1000 字结果占 63% 条数、6.4% 字符量，≥1000 字占 37% 条数、93.6% 字符量；`read` 占 44.8% 工具字符；日志里 `tool/result` 不带 `toolName`，因此工具名由 `tool/call` 按 `toolCallId` 关联（`collectToolNames`）；`skill` 返回指令而非数据，默认豁免。策略模拟（真实 `usage.totalTokens` 校准）：`keep=1 / minChars=1000` 在多轮会话中约省 22.4% prompt token、清理 1859 条。
- 新增记录与恢复：`plugin:context-manager/auto`（`placeholderSeq → originalSeq / callId / tool / turn / charsBefore / tokensBefore / tokensAfter / freedTokens / batchId`）、`plugin:context-manager/auto-pin`（恢复过的 `callId` 永久跳过自动清理）、`plugin:context-manager/auto-setting`（`/ctxmgr auto on|off` 的会话级覆盖，plugin 记录免 open step）。自动批次写入既有台账：`op:'auto-prune'`，`tombstoneSeqs` 记占位符 seq，`formatBatches` 单位显示「条工具结果」。`restore <占位符seq>` / `undo-batch` / `auto undo` 复用既有排队恢复：`planRestore` 新增 `autoTool` 分支，`restoreOne` 用原 content 追加 `tool/result`（仍只改 `message.content`）并写 pin 记录；因此恢复过的条目不会被下一轮再次清掉，直接 `restore` 单条也不写 undo 标记（`auto undo` 会跳过已离表的墓碑、恢复剩余成员）。
- 新增命令：`/ctxmgr auto status`（规则、已清条数、估算节省、最近 5 条占位符 seq / 工具 / 大小、固定跳过数）、`auto brief`（单行状态）、`auto preview`（与实际执行共用 `planAutoPrune`，不改动任何内容）、`auto on|off|toggle`（写会话级覆盖）、`auto undo`（恢复最近一批仍有效的自动批次）。因 DSH 命令注册表是扁平的（一个注册名一条，子命令只是 `rawInput`，无参数补全），另注册可直接出现在 `/` 菜单的顶层快捷指令：`/autoprune`（默认 status，可带 `status|preview|on|off|undo`）、`/autoprune_on`、`/autoprune_off`、`/autoprune_preview`、`/autoprune_undo`（均 `recordInput:false`，与 `/ctxmgr auto …` 共用 `runAutoSubcommand`，卸载时一并释放）。`parseCommand` 与用法文案同步；`context_manager` 模型工具不暴露 auto（保持用户显式操作）。
- 新增（纯函数，`core.js`，不进入 shared:hidden-transcript 区域）：`AUTO_PLACEHOLDER_PREFIX`、`AUTO_PRUNE_DEFAULTS`、`autoPruneConfig`（非法值回退默认并 warn 一次）、`collectToolNames`、`isAutoPlaceholder`、`autoPlaceholderText`（按码点截断、不拆代理对）、`planAutoPrune`（跳过已占位、pin、错误、非文本块、豁免工具、低于 `minChars`、占位符不更短的情况；字符串 content 保持字符串，数组 content 产出单 text 块）、`autoRuleSummary`、`formatAutoBrief`、`formatAutoStatus`、`formatAutoPreview`。失败安全：`autoPrunePass` 整体 try/catch 只 warn，单条失败跳过其余继续，绝不阻断 `next()`。
- 新增（不显眼的展示）：不新增转录卡片 / 角标 / 红点 / toast / 系统提示，也不让自动清理条目进入弹窗「已删除」列表或 `deletedFromSurface`；聊天转录只自然显示简短占位符。弹窗底部只有一行低对比度可点击状态（`自动清理：开 · 留 1 轮 · ≥1000 字 · 已清 N 条 ≈X tok`，点击调 `/ctxmgr auto toggle` 并刷新）；locale 新增 `autoToggleHint`（zh/en）与新的 `dshmm-autoline` 样式。恢复自动清理条目时，在既有恢复回复之外不弹额外提醒（`auto status` 会显示「已固定跳过 N 条」）。
- 文档：README 新增 `Auto-prune (quiet, on by default)` 小节（默认开启、默认值、依据、命令、恢复/pin 语义、展示克制说明）、Advantages 与命令表补行、Changelog 指针；`docs/DETAIL.md` / `docs/DETAIL.zh.md` 补 auto-prune 机制段；`cordis.patch.yml` 补注释示例；`locale/zh.json` / `locale/en.json` 插件说明追加 auto-prune 摘要；版本升至 1.12.0。
- 测试：新增 `test/auto.test.mjs`（18 例：默认值、合法/非法配置回退与告警、工具名关联、占位符文本/码点截断/识别、保留轮边界 `keep=0/1/2`、`minChars` 边界、错误/豁免/非文本/已占位/pin 过滤、`maxCandidates` 单次上限、三种状态/预览格式、台账单位）；全量 `node --test test/*.test.mjs` 195 例通过。另以临时宿主沙箱（桩 `dsh-session-store` + 断言「只改 message.content」的假 Session）跑通：自动清理 → 状态/预览 → 恢复单条并 pin → `auto undo` 两批 → 关闭后不再清理 → 台账显示。
- 兼容：无新增运行时依赖；不改 bundle id、客户端 loader id、会话日志格式、墓碑 / 队列 / ack / compact / 转录同步语义；`autoPrune` 未配置时按默认参数（开启）运行，`autoPrune.enabled:false` 时行为与 1.11.x 完全一致。DSH 0.3 上尚未真机实测（本机日志为 v4 格式）；插件仅依赖 `agent/request`、`session.append`、`session.surface.nodes`、`appendPluginRecord` 与 `surfaceOp replace`，与 1.11.x 同套接口。

## 1.11.1

- 修复（DSH 0.3 兼容 / `pluginRecordOf is not a function`）：DSH 0.3.0-rc.x 把 `appendPluginRecord` / `pluginRecordOf` 从 `@deepseek-ai/dsh-session` 迁到 `@deepseek-ai/dsh-session-store`；旧版 `dsh-session` 仍能解析但不再导出这两个函数，解构得到 `undefined`，宿主读写会话记录时抛 `pluginRecordOf is not a function`，整轮运行失败。现在按 `dsh-session-store` → 旧版 `dsh-session` 的顺序探测，且只接受同时带有这两个助手的模块；裸导入失败时仍以 `process.argv[2]` 锚定运行时目录、用同一 file URL 导入，保持 Session 私有字段 brand 校验成立。0.2 主机行为不变。
- 兼容：无新增运行时依赖（`dependencies` 仍为空），不改 bundle id、客户端 loader id、会话日志格式、墓碑 / 持久队列 / ack / 台账语义，仅替换模块加载入口。
- 测试：`node --test test/*.test.mjs` 全量 177 例通过。

## 1.11.0

- 新增（user 消息即时恢复 / Rec3）：`restoreMessages` 在收集 `accepted` 后、入队前按日志格式能力分流——`user/message` 是**唯一**不需要开放 turn/step 的表面类型（格式的 step 事件类型不含 `user`：`@deepseek-ai/dsh-session-format-v3-to-v4/src/relationships.ts:8`，user 分支 `:322-326` 接受无 turn/step 坐标的消息），因此用户墓碑现在**空闲也能当场原位 replace 恢复**：墓碑离表、直接回到模型上下文，台账记 `result:'applied'`，不写 `pending`、不触发 `ensureAgentListener`。`developer/message`（含空墓碑）、`assistant` 副本与工具组在日志加载时按开放 turn/step 校验，**必须继续排队**到下一回合的请求步骤内重放；代码注释引用了上述格式证据，防止后来者顺手把它们也即时化写坏日志。`compact-checkpoint`（官方压缩引擎拥有的合成 user 消息）必须与其开放 compaction 一起重建，保持排队。
- 文案（分流如实说明）：纯 user 批次返回「已即时恢复 N 条用户消息（原位替换）：用户消息是唯一不受「回合步骤」约束的类型……」；混合批次拆成两半说明「已即时恢复 N 条用户消息（原位替换）；其余 M 条已加入恢复队列，下一回合生效（助手/工具/开发者消息须写在回合步骤内）」；此前已入队的条目仍报「未重复入队」，`added === 0` 且无即时项时维持原「没有可恢复」错误。幂等不变：即时的 user 墓碑离表后，`planRestore` 自然拒绝二次恢复。
- 新增（召回卡按批次折叠 / 修刷屏）：`surfacedRecallCards` 改为按 `batchId` 分组——同一次 `delete` / `clean` 落下的 N 个仍在表面的墓碑合并成**一张组卡**，锚定 `headSeq`（组内最小 seq，也是 `cards` 的唯一键）；只有 head 出节点，非 head 墓碑仍被同一个 exclusive Definition 认领（不会让宿主渲染空 context 行）但 `buildViewNode` 返回 `null`。无 `batchId` 的旧墓碑各自成组（`headSeq` = 自身 seq）。`pendingRecallCards` 不变（本就按 batch 折叠）。
- 契约（组卡 data）：`{ phase:'deleted', batchId?, headSeq, tombstoneSeqs:[升序], groupCount(=tombstoneSeqs.length), totalCount(=Σ sourceEventSeqs.length), restorable(=restorableSeqs.length>0), restorableSeqs:[可恢复的墓碑seq], partial(=restorableSeqs.length<groupCount), pendingRestore(=组内任一), reason? }`。每墓碑可恢复性仍用 `tombstoneRestorableOf` 粗判，`reason` 取组内首个非空；`pendingRestore` 沿用「组内任一墓碑命中未 ack 的 restore pending」回填。`bySeq` 仍返回 fold 原始 Map，纯函数零依赖、不抛、不改输入。
- 变更（渲染器）：`RecallCardNodeView` 默认**折叠一行**「↩ 已移出 {totalCount} 条」（`groupCount > 1` 追加「· {groupCount} 处」）+ 恢复按钮 + 展开/收起 chevron（`aria-expanded`）；展开显示批次号前 8 位与各墓碑 `#seq · 可恢复性` 明细（`tombstoneSeqs` 升序、`reason` 映射文案）。恢复按钮传 `restorableSeqs`（`partial` 时行内提示「{done}/{total} 可恢复」），`disabled = 非 pending 且 (restorable !== true || pendingRestore || busy)`，成功后显示「已排队」并禁用、**不乐观隐藏**，失败就地显示宿主 `result.text`；pending 卡仍是只读「已排队 · N 条 · 下一回合生效」。locale 新增 `recallGroups` / `recallPartial` / `recallExpand` / `recallCollapse`（zh + en）。
- 变更（注入契约）：`recall.restore` 改为接受**数组**（或逗号串），渲染器注入拼成 `/ctxmgr restore seq,seq,…`——宿主 `restoreMessages` 本来就接受多 seq，一次点击即可排队整组；只提交 `restorableSeqs` 可避免 `planRestore` 因单个不可恢复墓碑把整批抛错。`cardSignatureOf` 改拼 `${phase}:${headSeq??recordSeq}:${groupCount??count}:${totalCount??count}:${restorable?1:0}:${pendingRestore?1:0}`，cards 仍进 Definition 签名（防僵尸卡）。
- 修复（台账记账）：`undoBatch` 的撤销台账由写死 `result:'applied'` 改为按真实结果 `result.queued ? 'queued' : 'applied'`——纯 user 批次的撤销现在即时落地并记 `applied`，仍含助手/工具/开发者恢复的批次记 `queued`；`reason` 仍标记被撤销的原批次。
- 范围（弹窗不变）：弹窗的「已删除」区仍每个墓碑一行（刷屏指的是转录），「待生效」区不变；墓碑 / 持久队列 / ack 幂等 / append-only / compact 语义一行未改，`syncTranscript: false` 时依旧无卡也无隐藏。
- 文档：README 的 Two-phase 小节改写为**按批次折叠组卡**（一次操作一卡、默认折叠可展开、一键恢复整组、部分可恢复提示），新增 **User-message instant restore** 与 **Long-session paging（长会话分页：宿主行为，本版不改）** 小节，版本行 / 安装行 / 迁移命令 / Changelog 指针同步 1.11.0；`docs/transcript-sync.md` 新增「组卡折叠」「user 消息即时恢复」「长会话窗口分页」三节并补齐证据行号（客户端首屏只加载尾部页、`hasMore` / `prepend` 语义、顶部「加载更早」按钮与滚到顶自动加载、每页下限 50 条消息 / 2 个 turn start、上限 500 条），8.3 / 8.4 的契约与注入示例同步；`docs/DETAIL.md` / `docs/DETAIL.zh.md` 的行为限制段同步 1.11.0 口径。
- 测试：`test/transcript.test.mjs` 的 `surfacedRecallCards` 用例改为分组语义（同 batch 3 墓碑 → 1 卡、headSeq / tombstoneSeqs / groupCount / totalCount、无 batch 各自卡、部分可恢复的 `restorableSeqs` / `partial`、离表与副本恢复不出卡、`pendingRestore` 组内任一）；`test/client.test.mjs` 断言组卡 data 契约、`recall.restore([seqs])` → 逗号串、折叠/展开、partial 禁用与 pending 只读；`test/shared.test.mjs` 的 CRLF 逐字节漂移守卫仍绿；`test/package.test.mjs` 的版本三处对齐（`package.json` / README `Version` 行 / `CHANGELOG ## 1.11.0`）随本版同步。
- 兼容：不引入任何运行时依赖（`dependencies` 仍为空），不写 `engines.dsh`；bundle id `include:context-manager`、客户端 loader id、会话日志格式、墓碑 / 持久队列 / ack / 台账语义均不变，旧墓碑（无 batchId）与旧排队记录照常识别，升级无需清理日志。长会话分页只记录不改行为。

## 1.10.0

- 新增（两相召回卡 / two-phase recall cards）：解决「删完之后必须进行一次会话才看见可恢复」——会话空闲时删除只写队列、墓碑要等下一回合才落地，所以之前那一刻界面上什么都没有。现在转录里出现一张**同一节点、两种相位**的卡片，锚在记录自身的 seq 上：`phase: 'pending'` 用未 ack 的 `plugin:context-manager/pending`（含 legacy `plugin:message-manager/pending`）**即时**渲染「已排队 · N 条 · 下一次请求生效」（只读）；墓碑落地后同一位置变成 `phase: 'deleted'` 的「已移出上下文 · N 条 · ↩恢复」，一键恢复。恢复走官方 `/ctxmgr restore <tombstoneSeq>` → `manager.executeCommand`，成功后卡显示「已排队」并禁用、**不做乐观隐藏**（真正消失发生在下一回合重放），失败就地显示宿主 `result.text`。
- 新增（单 Definition，防双 claim）：仍只有一个 `context-manager-transcript-hide` Definition，`match` 依次认领「批内首条 pending」「墓碑」「被遮蔽原始行 / 工具 callId」，`buildViewNode` 按 `context.start.event.seq` 查卡表决定出「待生效卡 / 已移出卡 / `null`」。双 Definition 认领同一墓碑会触发 assembler 的双 claim 抛错，故不拆两个。卡节点 `key === context.key`、`target: 'chat'`、`anchorSeq = 记录自身 seq`、`visibility: 'visible'`、`groupTree: 'turn'`；`location` 取 `context.start.location`，空闲时是独立根。
- 修复（僵尸卡）：`cards` 进 Definition 签名（`signatureOf` 拼 ids + callIds + 按 seq 升序的 `${phase}:${seq}:${count}:${restorable}:${pendingRestore}`），否则「恢复副本只追加、ids/callIds 不变」会让 `restorable: true` 的过期卡留在界面上；原位恢复使墓碑离表、`surfacedRecallCards` 不再产出，cards 变化触发重注册 → `buildViewNode` 返回 `null` → 卡消失。
- 新增（共享 region 纯函数）：`surfacedRecallCards(events)` 只对**仍在 foldSurface.nodes** 的墓碑出 `deleted` 卡（离表天然涵盖原位恢复 / compaction 吞并 / 链式删除），跳过已被 assistant 副本恢复的墓碑；`pendingRecallCards(events)` 扫 pending（含 legacy）按 recordSeq 建表、扫 ack（`data.pendingSeq`）删已生效项、同 batchId 同 op 连续项折叠一组只组首进 cards，`op='restore' && targetSeq=墓碑seq` 回填墓碑卡 `pendingRestore: true`；畸形记录不抛不产卡。两者收进 `core.js` 的 `// #region shared:hidden-transcript` 并逐字节同步到 `client.js`，`test/shared.test.mjs` 漂移守卫与导出表同步扩展。
- 新增（弹窗「待生效」区）：在「已删除」区之前插入只读小节，数据与转录卡同源（`pendingRecallCards`），行复用删除行样式 + warn chip，checkbox 一律 disabled，右文案「下一回合生效」，并提示「删除记录须写入回合步骤内，故下一回合生效；生效后变可恢复条目」。**待生效行不给恢复按钮**——墓碑 seq 尚不存在时 `restoreMessages` 会静默跳过。
- 文案（宿主排队说明）：`index.js` 的 `deleteMessages` / `deleteTurns` / `restoreMessages` 三处排队返回补一句机制说明——DSH 要求删除/恢复记录写在回合步骤内，当前会话没有可安全写入的步骤（空闲，或目标含进行中步骤），所以记录在下一回合开始时写入/生效；弹窗「待生效」区与转录「已排队」卡现在就能看到，写入后成为可恢复记录。只改返回的 `text` 字符串，即时分支（工具路径）与墓碑 / 队列 / ack / restore / compact / 台账逻辑一行未动。
- 新增（client.test vm 冒烟）：新建 `test/client.test.mjs`，在 vm 沙箱里用假 `window.__ModuleLoader__` 捕获工厂、假 React（`createElement` + hook 桩）与假 `ctx`（effect/locale/slots/remote.commands/sessions/uiSession/uiConversation），断言墓碑 context 的 `buildViewNode` 八字段形状与 `data.phase`、原位恢复后返回 `null`、pending 组首出卡而同批第二条 `match` 返回 `null`、`match` 对畸形输入不抛、keyed slot 注册参数与 `recall.restore` 注入、以及组件在 `restorable` / `pendingRestore` / 抛错各分支下的禁用与文案。
- 文档：README 的 Transcript sync 小节新增「Two-phase recall cards」（两相数据源 / 出现时机 / 弹窗待生效区 / 排队语义 / `groupTree: 'turn'` 分组副作用 / keyed slot 命名空间化）与 Changelog 指针；`docs/transcript-sync.md` 补两相卡数据源与出现时机表、节点形状、渲染器注册契约、cards 进签名、恢复排队语义与新增风险；`docs/DETAIL.md` / `docs/DETAIL.zh.md` 的行为限制段同步 1.10.0 口径。
- 兼容：不引入任何运行时依赖（`dependencies` 仍为空），不写 `engines.dsh`；bundle id `include:context-manager`、会话日志格式、墓碑 / 持久队列 / ack / 台账语义不变，旧墓碑与旧排队记录照常识别。卡片属于 Transcript sync，`syncTranscript: false` 时无卡也无隐藏。

## 1.9.0

- 新增（转录同步 / transcript sync）：删除、整轮删除、`clean` 与 `compact` 之后，被移出模型上下文的行也**从聊天转录里隐藏**，不再出现「删了还在眼前」。隐藏只作用于客户端渲染，会话日志、模型 surface、墓碑、持久队列、ack、台账与 `compact` 语义一行未改；默认开启。机制是对 `ctx.uiConversation.events.register` 注册一个常驻的 `exclusive` Definition（target `chat`，`buildViewNode: () => null`），按**消息 UUID / 工具 callId** 匹配——`match(event)` 既无 sessionId 也无 Context，Definition 注册表全局唯一，所以绝不能按 seq 匹配。
- 修复（瑕疵）：墓碑（`replace`-origin 空 `developer/message`）恒被渲染成一行空的上下文行；现在 Transcript sync 恒隐藏本插件墓碑（含 legacy `kind: message-manager`），空行消失。原因在渲染层：`developerMessageDefinition.match` 只看 `type === 'developer/message'`，没有 append 过滤。
- 修复（瑕疵）：恢复 developer 上下文消息后，原位置同时出现「原始行 + 恢复副本」两行重复；现在恢复副本恒隐藏，原位置只剩一行。user 恢复副本本就不渲染（user 的 match 有 append 过滤），assistant 恢复副本是新 UUID 的末尾行，天然可见。Transcript sync 关闭时这些行为回到 1.8.x 现状。
- 语义（assistant 整轮门控）：claim `assistant/message` 会把整行（节点键 `turn:step`）折叠成空壳「工作了 X 秒」，并让 turn-tail 的复制/反馈回退绑到更早的消息。因此只有当某个 turn 的**全部** append-origin assistant 消息都在隐藏集里，该轮 assistant 才隐藏；局部删除时该轮 assistant 全部保留可见——转录与 surface 有意不一致，但零 glitch。该轮 `turn/start` 不在窗口（截断）时保守跳过。
- 语义（工具组 callId 释放）：工具行的节点键是 callId，`tool/call` / `tool/result` / ptc-dispatch 共享同一行，单独 claim result 会留下永远「运行中」的行，因此工具组按 `call + result` 成对认领。恢复工具组时末尾重放的 `tool/call` **复用原 callId**，所以来源墓碑被 assistant 恢复后 callId 会被释放，原始与重放事件折叠成一条工具行（显示重放结果）；`tool/result` 的 UUID 不进隐藏集。
- 新增（settings 记录通道）：零依赖插件没有宿主 config → 客户端的官方通道，开关值改走会话日志 plugin 记录 `plugin:context-manager/settings`（`data = { syncTranscript: boolean }`，与 pending / ack / batch 同款，`appendPluginRecord` 免 open turn/step、只增不改）。宿主 `apply(ctx, config)` 新增第二参读取 patch 配置；`syncTranscriptEnabled(config)` 只有 `syncTranscript === false` 才关，缺省与非法值一律按开处理（非法值 warn）。写入侧 `ensureSettingsRecord` 先扫该会话最新一条本类型记录比对，值相同则不写，再加 per-ctx `Map<sessionId, boolean>` 缓存——跨重载、跨 `agent/created` 不重复打戳。客户端读最新一条（兼容 legacy `plugin:message-manager/settings`），无记录即默认开，`false` 则不注册 / 注销 Definition。改 patch 需宿主 entry 重载（`set_plugin` 禁用→启用）后重新打戳，客户端在下次 window append 时感知，无需刷新页面。
- 重构（共享 region）：`isTombstone`、`foldSurface`、`messageIdOf`、`callIdOf`、`parseRestoredTombstoneId` 与新的隐藏集纯函数 `hiddenTranscriptEntries` 收进 `core.js` 的 `// #region shared:hidden-transcript`，`client.js` 逐字节内联同一 region（客户端 bundle 是经典 script，只解析模块表，不能 `import` / `require` core.js）。`index.js` 的手写 `isTombstone` 改为从 `core.js` 导入，删除本地重复定义。
- 测试（漂移守卫）：新增 `test/shared.test.mjs` 逐字节比对两份 region 相等、每个共享函数恰好一份、`core.js` 导出表含 `hiddenTranscriptEntries`、`package.json` 的 `dsh.client.inject` 与 `client.js` 的 `apply` inject 含会话/会话 UI 服务；新增 `test/transcript.test.mjs` 覆盖墓碑恒隐藏、developer 恢复副本、被遮蔽原始行、assistant 整轮门控正反例、工具 callId 释放、链式下钻与 detached 墓碑。
- 修复（测试）：`test/surface.test.mjs`、`test/core.test.mjs`、`test/batch.test.mjs` 的 `core.js` 导入路径仍是迁移前 C 盘绝对路径，直接报 `ERR_MODULE_NOT_FOUND`；改为 `new URL('../core.js', import.meta.url)`。`test/package.test.mjs` 的版本一致性守卫（README `Version` 行 / CHANGELOG `## <version>` 小节 / `package.json` 版本）随 1.9.0 同步。
- 文档：README 新增 Transcript sync 小节（默认开、`syncTranscript` patch 示例、隐藏范围、恢复行为、残余限制、与模型 surface 的关系）；新增 `docs/transcript-sync.md` 设计说明（机制、决策与 DSH 0.2.2-rc.5 证据行号）。
- 兼容：不引入任何运行时依赖，`package.json` 的 `dependencies` 仍为空；bundle id `include:context-manager` 与会话日志格式不变，旧墓碑（`kind: message-manager`）与旧排队记录（`plugin:message-manager/pending` / `ack`）照常识别，升级无需清理日志。Transcript sync 可整体关闭，关闭后除 settings 记录（一条 append-only plugin 记录）外与 1.8.1 行为一致。

## 1.8.1

- 修复：1.8.0 的发布包里 `client.js` 的 `window.__ModuleLoader__.load({ id })` 仍是旧的无作用域名 `dsh-context-manager`，没跟上改名。DSH Web 客户端按**完整包名**登记客户端半区，所以装了 1.8.0 之后标题栏入口与弹窗不会出现；1.8.1 改为 `@xian-yu-zhao/dsh-context-manager`。
- 发布说明：npm 上的 1.8.0 不能覆盖重发，因此以补丁版本 1.8.1 修正；1.8.0 将标记 deprecated 并指向 1.8.1。
- 测试：`test/package.test.mjs` 增至 7 例，新增两项文档漂移守卫——README 的 `Version` 行必须等于 `package.json` 版本、`CHANGELOG.md` 必须含当前版本的 `## <version>` 小节；全量 76 例。
- 除上述修复与测试守卫外无其他变更：1.8.0 的作用域改名、bundle id 不变、会话日志兼容等保持原样。

## 1.8.0

- 变更（发布）：包名改为作用域包 `@xian-yu-zhao/dsh-context-manager`，以 `access: public` 公开发布。无作用域的旧包 `dsh-context-manager` 在 npm 标记为 deprecated 并指向本包。安装目标随之变化：`plugin_manager install_bundle target=@xian-yu-zhao/dsh-context-manager@1.8.0`；bundle id 仍是 `include:context-manager`，会话日志格式、墓碑与排队记录完全不变，升级只需「remove 旧包 + install 新包」，不需要迁移任何数据。
- 变更（打包）：`cordis.patch.yml` 的 `name` 跟随包名改为作用域名，避免 profile 里同名插件出现两条行。
- 修复（打包）：`client.js` 的 `window.__ModuleLoader__.load({ id })` 改为完整作用域名 `@xian-yu-zhao/dsh-context-manager`。DSH Web 客户端按**完整包名**登记客户端半区（对照 `@linxin666/dsh-session-archive`、`@local/dsh-dashboard`），只改包名不改这里的 id 会让标题栏入口与弹窗不出现。
- 文档：README 的 Package 行、安装来源表、迁移段落、同类边界与 Changelog 全部改为作用域口径；`CONTRIBUTING.md` 的发布、重载与市场说明同步。
- 文档：插件详情页文案（`locale/zh.json` / `locale/en.json`）里的 token 估算说明改为 CJK 感知口径（ASCII 按 4 字符 ≈ 1 token、中日韩与全角字符约 1 字符 1 token），与 1.7.3 起的实际行为一致。
- 测试：新增包一致性测试（`test/package.test.mjs`，5 个用例：`cordis.patch.yml` 的 `name` 与 `client.js` 的模块 id 都必须等于 `package.json` 的 `name`、版本号为 semver、`files` 覆盖运行时文件），防止下次改名漏改；全量测试 74 例。

## 1.7.4

- 修复（文案）：弹窗里 `≈N tok` 旁的估算提示（中英双语）仍写着「中文与 JSON 会明显低估」/「CJK text and JSON are notably underpriced」，与 1.7.3 的 CJK 感知估价自相矛盾。现在中英两处都改为「ASCII 按 4 字符 ≈ 1 token、中日韩与全角字符约 1 字符 1 token，密集 JSON 仍是近似值」。
- 无功能变更；1.7.3 已发布到 npm，按 npm 规则同版本号不能重发，因此以补丁版本发布这两行文案修正。

## 1.7.3

- 新增：`clean` 支持**试运行预览**——`/ctxmgr clean <目标tokens> --dry-run`（别名 `-d` / `dryrun` / `预览`）列出确认执行时会被移除的序号与估算 tokens，不删除任何消息、不写台账。预览给出候选池大小、将清理条数、预计释放 tokens，每条 `#序号 角色 ≈N tok · 预览`，并带 `确认执行：/ctxmgr clean <目标>` 与候选池不够时的差额提示。预览与真实清理共用同一个 `planClean`，所以列出的序号就是确认清理会删掉的序号（表面未变的前提下）。工具等价：`context_manager` + `action: 'clean'` + `dryRun: true`（`minCandidateTokens` / `protectRecent` 照旧）。
- 改进：操作台账改为**按批次一行**——`/ctxmgr batches` 把只增不改的 `plugin:context-manager/batch` 记录按 `batchId` 归组，「先排队、后应用」的批次显示为 `排队中 → 成功` 一行，不再像两条记录那样被误读成两次操作；批次与记录数不一致时表头显示 `共 N 个批次 / M 条记录`，更早批次被折叠时提示 `…另 N 个更早的批次未展开`。日志本身仍是只增不改，只有显示层分组。
- 改进：token 估算支持中日韩字符——ASCII 文本仍按 4 字符 ≈ 1 token（与 DSH 的 `dsh-token-meter` 一致），CJK / 全角字符改为约 1 字符 1 token（旧的 4 字符规则把中文低估约四倍）；每块 `+4`、每角色 `+4` 开销不变，空内容（墓碑）仍为 0。仍是启发式估算；注入 token-meter 时 Host 仍优先 `ctx.tokenMeter.measure()` 节点定价，本地估算作为兜底，并用于 `clean` 排序、弹窗 `≈N tok` 标签与总计。
- 文档：README 按 `dsh-plugin-readme` 规范重写为**英文主文 + 中文说明**，结构改为 Why / Install / Requirements / Advantages / Use cases / Tools & Commands / Boundaries & limitations / Deep mechanics / Changelog；旧的整篇中文长文不再保留。
- 文档：文件结构、开发与测试、发布流程、插件市场收录移到新的 `CONTRIBUTING.md`（维护者向）。
- 文档：`docs/DETAIL.md` / `docs/DETAIL.zh.md` 补齐五节——表面替换与生效时机、幂等与旧数据兼容、审计台账字段、恢复的能力边界、行为与限制；并补充 dry-run 预览、台账按批次显示与 CJK token 估算。
- 修复：排队执行的 `clean` 在台账里被记成 `delete`——pending 记录只写 `delete`、重放时也写死 `delete`。现在 pending 记录保留 `clean`，重放按用户实际执行的操作入账。
- 修复：`/ctxmgr batches` 在同一进程内偶发读成空台账（记录明明仍在日志里）。现在按会话缓存已读台账记录且只增不减，扫描抖动不会再让历史记录消失。
- 改进：台账行按批次汇总**实际落地**的条数与释放 tokens——跳过/失败的记录不再虚增；一个排队批次按目标逐条重放产生的多条记录会合成一行正确合计。
- 文案：`list` 页脚改为新的 token 估算规则（ASCII 4 字符/token、CJK ≈1 字符/token）；排队删除的提示补充「已被更早操作移除的序号重放时记为跳过」。台账里 `undo` 行改用「条删除记录」并以 `—` 代替 tokens 列（撤销不释放 tokens），避免把「1 条删除记录」误读成「只恢复 1 条消息」。

## 1.7.2

- 修复：局部压缩遇到「边界不是整步边界」时，原本会把引擎的英文异常原文透出（`compactRegion: end seq N is not a balanced boundary ...`）。现在翻成中文并给出可执行的建议（换成已结束步骤的首/末条消息序号）。
## 1.7.1

- 修复：操作台账（`/ctxmgr batches`）在个别时刻读成空台账。根因是把日志事件序号当成「已消费事件数」传给 `snapshotEvents(n)`，窗口可能落到日志末尾之外；台账现在每次全量扫描会话日志（只由用户命令触发，成本可忽略）。
- 修复：持久队列（删除/恢复的排队重放）使用同一错误游标，改为按「已消费事件数」推进——与 agent-loop 的 `storedCount` 写法一致，不再有跳过记录的窗口。
- 修复：`/ctxmgr undo-batch` 可能重复选中「已经撤销过」的批次（撤销是排队到下个请求才落地，连调工具时墓碑仍在表面上）。现在同时看台账信号：某批次已被一条 `op=undo` 记录点名即视为已撤销，再撤销会明确报「还没有可撤销的批次记录」。
## 1.7.0

- Token metering: `core.js` gains `estimateMessageTokens`, a heuristic priced like DSH's own `dsh-token-meter` (4 characters ≈ 1 token, +4 per content block, +4 role overhead per message). The message list shows `≈N tok` per message and the current total context occupation; delete, whole-turn delete and clean results report the estimated tokens released. These are estimates only — Chinese text and JSON are markedly underestimated.
- Budget clean-up: new `/ctxmgr clean <target tokens>` command and `context_manager` action `clean` (optional `targetTokens`, `minCandidateTokens`, `protectRecent`). Candidates are only `tool` / `assistant` messages, sorted by estimated tokens descending; user and context messages are never eligible, the most recent 3 messages are protected by default, candidates below 100 tokens are skipped by default, and the clean stops once the budget is met. Deletion reuses the existing delete pipeline (`planDeletion` + tombstones + durable queue), not a second deletion path.
- The header dialog gains a budget row at the top: a target-token field plus a clean button.
- The Host prefers node pricing from `ctx.tokenMeter.measure()` and falls back to the local heuristic when no token meter is injected.
- Batch ids: every delete, whole-turn delete and budget clean now mints a `batchId`, recorded in the tombstone `source` as `{ kind: 'context-manager', batchId: '<uuid>' }`. `kind` stays the only marker, so tombstones written before batch ids keep working unchanged.
- Audit ledger: every operation appends one `plugin:context-manager/batch` record to the session log — `batchId`, `op` (`delete` / `delete-turn` / `clean` / `undo`), target `seqs`, written `tombstoneSeqs`, `estimatedFreedTokens`, outcome (`applied` / `queued` / `skipped` / `failed`) and `reason`. The ledger is append-only, persists with the session log, survives restarts and writes no external files.
- `/ctxmgr batches` (aliases `ledger` / `audit`) lists the ledger, and the `context_manager` tool gains `action=batches`.
- `/ctxmgr undo-batch` undoes the latest batch, `/ctxmgr undo-batch <batchId prefix>` a specific one (alias `undo-last`); the tool exposes `action=undo-batch` with an optional `batchId`. Undo reuses the existing restore path (durable queue + idempotent ack) instead of a second restore mechanism, and leaves its own `op=undo` ledger entry.
- Header dialog: each deleted-record row shows the first 8 characters of its batch id, and a "undo last operation" button at the bottom undoes the most recent batch.
- README: added a 与同类插件的边界 (boundaries against similar plugins) section covering `dsh-context`, `dsh-compact-manager` / `dsh-compression-improved`, `dsh-context-redline`, the same-named `@sulytwelve/dsh-context-manager` and memory plugins, plus the audit ledger section and the new commands and tool actions.
- Recall pointers: every tombstone `source` is now `{ kind: 'context-manager', batchId, recall }`, where `recall` holds at most 8 `{ seq, role, preview }` entries (`RECALL_MAX_ENTRIES = 8`) with previews truncated to 80 characters (`RECALL_PREVIEW_LIMIT = 80`). It stores the original seq, the role and a one-line preview — never the full message text — and the tombstone `content` stays an empty array, because a tombstone must project as an empty message. Older tombstones without `batchId` / `recall` keep working unchanged. The dialog's deleted rows fall back to 可召回 #seq · 摘要 when the original text is no longer on the surface.
- Retrieving deleted originals: the recalled `seq` is the session seq of the original event, so the read-only tools of `@deepseek-ai/dsh-tool-session-query` (`session_search`, `session_event_search`, `session_trace`, `session_event_trace`, `session_event_read`) can locate it — search it by keyword with `session_event_search`, or read the complete unredacted event as JSON with `session_event_read`. Searches exclude the caller's own session and are authorized by the workspace `cwd`. Deleting is therefore redefined as unloading the range from the main context into a searchable archive: the main context no longer carries it, while the raw event stays in the append-only session log and can be fetched back by seq or keyword.
- Local compaction: new `/ctxmgr compact <start> <end>` command and `context_manager` action `compact` (parameters `start` / `end`). It calls the official `ctx.compaction.compactRegion(start, end, agentCtx, signal)`; `start` / `end` are surface position seqs (not numeric order) and both edges must be tool-pair balanced, otherwise the engine reports an unbalanced region. This is the only place the plugin leans on official compaction, and it is strictly limited to the user selection — no global threshold compaction (that is `dsh-compact-manager` / the compaction backend). A loaded compaction backend (e.g. `dsh-compaction-basic`) is required: without one the plugin shows a clear Chinese hint and records the failure in the ledger, and the plugin does not hard-depend on the service (it gets `compaction` optionally via `ctx.get('compaction')`). Success and failure both append one `op: 'compact'` ledger entry with the shadowed node count and tokens. Unlike delete / clean, which unload restorably with no summary, compact replaces the range with one official summary.
- Header dialog: a new filter dropdown (全部 / 用户 / 助手 / 工具 / 上下文) that only affects display — selection, token totals and the Host planner are untouched — with a 显示 X/Y counter; user message rows carry a 受保护 (protected) marker, matching that clean never selects user messages.
- Tests: three zero-dependency `node:test` files under `test/` with 49 cases in total (`core.test.mjs` 9, `batch.test.mjs` 14, `surface.test.mjs` 26), covering `planDeletion` tool-group linkage, `deletedFromSurface`, `foldSurface`, `turnsFromSurface`, `planClean` protection and ordering, `undo-batch` selection (including ambiguous-prefix rejection), and recall pointers with tombstone projection.
- Boundary fixes: a tombstone can no longer be deleted as if it were a message (the plugin answers 该序号是一条删除记录（墓碑）…请用 restore), and `foldSurface` ignores malformed surface objects that lack a `seq`.

## 1.6.0

- Renamed the package and bundle from `dsh-message-manager` to `dsh-context-manager` (1.5.0 → 1.6.0): a new npm package plus a renamed GitHub repository. The old package is deprecated on npm in favour of the new one, and the old repository URL redirects to the new one.
- Renamed the command `/msgmgr` to `/ctxmgr` (same subcommands: `list` / `turns` / `delete` / `deleteturn` / `restore`) and the model tool `message_manager` to `context_manager` (same actions: `list` / `list-turns` / `delete` / `delete-turns` / `restore`). The bundle patch id is now `context-manager`.
- Renamed the header entry and dialog from 消息管理 to 上下文管理 (Context manager in English); the plugin title in the Plugin Manager follows the same name.
- README: added a 使用场景 section with concrete workflows — rolling back to the start of a turn and asking again, dropping error logs and trial instructions entry by entry, forgetting superseded conclusions, converging over-long sessions, and the honest limits of removing leaked content — and updated every install source to 1.6.0 with migration steps from the old package.
- Backward compatible with session logs written by 1.5.0: tombstones whose source kind is `message-manager` and queued records `plugin:message-manager/pending` / `plugin:message-manager/ack` are still recognized, restored and applied, so no manual log cleanup is needed.
- Plugin market submission moved to `data/plugins/xian-yu-zhao__dsh-context-manager.yml` (category `session`).

## 1.5.0

- Publishable package: renamed from `@local/dsh-message-manager` to `dsh-message-manager`, dropped `private`, added keywords, `author`, `publishConfig` (public, `registry.npmjs.org`), `homepage`/`bugs`, and a `files` whitelist that covers runtime files, locales, icon and `docs/`.
- The bundle patch row now names `dsh-message-manager`, so the installed bundle resolves from the npm package, a GitHub spec, a tarball or a linked directory alike.
- Plugin detail page: `docs/DETAIL.md` / `docs/DETAIL.zh.md` with a single text-free `preview.svg`, declared through `meta.detail`; `meta.description` now carries the full capability, entry points and limitations for the Plugin Manager and market listing.
- README rewritten: install sources (npm / GitHub / tgz / local directory), the header dialog walkthrough, command and tool reference, queued-apply rules, restore boundaries, limitations, and a maintainer publish procedure.
- Published to npm as `dsh-message-manager@1.5.0`, and verified end to end by installing that spec through `plugin_manager` (pnpm resolved the registry tarball, the bundle activated, `message_manager` answered).
- Plugin market: added the community index submission at `market/awesome-dsh-plugin.yml` (category `session`) and documented how the market indexes work, since DSH ships no official index. Repository gained the `dsh-plugin` topic.

## 1.4.1

- The message list section starts collapsed in the header dialog, keeping the turns view in focus; click its header (chevron) to expand. The section keeps its select-all and batch-delete actions usable while collapsed.

## 1.4.0

- Delete a whole conversation turn in one action: the user prompt, the assistant work and reply, and that turn's injected context. `core.turnsFromSurface` groups the surface by turn (a node's own `data.turn`; tombstones stay invisible, so a fully deleted turn disappears).
- `deleteTurnNow` reuses the single-message planner per remaining node, so every tombstone keeps its own restore semantics: user messages restore in place, assistant groups and text restore at the tail. Tombstones already on the surface are left untouched.
- `/msgmgr turns` / `list-turns` lists turns with numbers and previews (`T3 · … · 12 条`), marking the turn that is still in progress.
- `/msgmgr deleteturn <轮号,...>` and the `message_manager` tool actions `list-turns` / `delete-turns` delete turns now when safe or queue them durably (`delete-turn` pending records) — including turns that are still in progress, which apply at the next request.
- The header dialog gains a turns section above the message list: per-turn row with selection, preview, message count, in-progress note, and a delete button, plus batch select-all and a turns-specific confirm bar.

## 1.3.0

- Durable queue: idle deletions and restores are recorded as `plugin:message-manager/pending` records in the session log itself, so queued operations survive Host restarts instead of living only in memory. Applied records are acknowledged (`plugin:message-manager/ack`) and never replay twice; replayed operations whose target vanished are acknowledged as skipped.
- `/msgmgr list` and the `message_manager` tool now also list deleted records (with the tombstone seqs `restore` needs) and queued operations, giving the model the same view as the header dialog.
- The confirm bar in the header dialog now shows the total removal count and the tool-group hint when a selection expands (deleting an assistant tool-call message or a tool result takes its whole group along).
- `openStepOf` scans the log backward, so finding the open step no longer walks the whole history.

## 1.2.0

- Batch selection: delete multiple messages in one action.
- Deleted records list with per-item and batch restore.
- Restore user/context messages at their original surface position.
- Restore assistant text and assistant tool-call groups by appending them at the tail with a valid tool lifecycle.
- Queue delete/restore operations until the next `agent/request`, so no event is appended outside an open turn/step.

## 1.1.0

- Fix false "operation failed" after a successful command by unwrapping `RemoteResult`.
- Queue idle deletions and apply them inside the next request instead of appending outside an open step.
- Prevent corrupt session logs caused by `developer/message` tombstones outside an open turn/step.

## 1.0.0

- Initial release: header message manager, per-message deletion, `/msgmgr` command, and `message_manager` tool.
