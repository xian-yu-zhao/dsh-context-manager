# @xian-yu-zhao/dsh-context-manager

**把会话里的某一条消息、整整一轮，或者一段工具输出，从模型上下文里摘掉或变轻——原始日志只增不改，能恢复的还能放回去。**

装好之后会话标题栏右边多一个列表图标，点开就是「上下文管理」。

| 工具 | 能做到 | 做不到 |
|------|--------|--------|
| Claude Code `/rewind` | 回到某个检查点 | 只能整段往回砍，砍掉的那段没了，也回不去 |
| Claude Code `/compact` | 把历史压成摘要 | 细节当场丢失，挑不出是哪一条 |
| Cursor 的 Restore | 代码回到检查点 | 管的是文件，不是对话 |

- 包名 `@xian-yu-zhao/dsh-context-manager` · Version: `2.1.0` · MIT
- Cordis bundle（Host + Web Client 两半），纯 JavaScript，**无需构建、无第三方依赖**
- 声明兼容 DSH `0.2.1-rc.2` 及以上（2.0.0 已过本地自动化测试并在 `0.3.0-rc.5` 本机界面实测通过；2.1.0 已过自动化测试与 `0.3.0-rc.5` 界面验收）；全本地运行，不发网络请求、不上传数据

## 为什么需要它

长会话里真正占地方的是几坨具体的东西：报错日志、粘进来的一大段代码、试错的指令、被自己推翻的结论，还有越滚越大的工具输出。它们一直占着预算，还会被模型反复引用回去。整段压缩既浪费又可惜——缺的是一把**手术刀**：你圈哪几条，就只动哪几条。

## 安装

用 `plugin_manager` 的 `install_bundle` 安装；按需要选择一种来源：

| 来源 | `target` 填什么 | 说明 |
|------|----------------|------|
| npm（推荐） | `@xian-yu-zhao/dsh-context-manager@2.1.0` | 省略版本号则安装 npm 的 `latest` |
| GitHub | `github:xian-yu-zhao/dsh-context-manager` | 安装仓库默认分支，版本可能与 npm 不同 |
| 本地 tgz | `file:C:\path\to\xian-yu-zhao-dsh-context-manager-2.1.0.tgz` | 使用 `npm pack` 生成的包 |
| 本地目录 | `link:C:\path\to\dsh-context-manager` | 适合开发；修改 Host 侧代码后需重新加载 |

装完刷新页面（F5）或重启，会话标题栏右边就会出现列表图标。

从旧包（`dsh-message-manager` 1.5.0，或不带作用域的 `dsh-context-manager` ≤1.7.4）迁移：先 `remove_bundle` 旧包，再 `install_bundle` 新包；具体命令见 [机制与细节](docs/DETAIL.zh.md#安装迁移与兼容)。bundle id 未变，旧日志无需迁移；不带作用域的旧包已废弃，避免与新版同时安装。

## 环境要求

- DSH `0.2.1-rc.2` 及以上，且需要一个运行中的会话；兼容沿革：1.12.0 曾在 `0.2.2-rc.5` 实测；2.0.0、2.1.0 在 `0.3.0-rc.5` 本机界面实测通过。
- 局部压缩（`compact`）需要装一个已加载的压缩后端（例如 `dsh-compaction-basic`）；其余功能不依赖它。

## 它到底好在哪

| 能力 | 实际给了你什么 |
|------|---------------|
| **可逆** | 每次删除 / 整轮删除 / 预算清理 / 轻量化 / 撤回，都在只追加日志里留记录；可按记录用 `restore` / `undo-batch` 恢复。 |
| **就地裁剪** | 按条删，或按整轮删（提问 + 工具调用 + 回答 + 注入上下文一起走）。 |
| **按策略清理** | 2.0 起 `/ctxmgr clean` 支持 `space` / `balanced` / `cache` 三种策略；并行工具调用和结果成组处理，用户消息、最近消息与已锁定消息受保护。 |
| **只读建议** | `/ctxmgr recommend` 只提示可以清理的重复调用、重复文本与冗余读取，不动任何消息。 |
| **锁定保护** | `/ctxmgr pin` 锁住当前有效消息后，clean、自动清理、删除与手动轻量化都会保护它；需先 `unpin` 再操作。 |
| **单条变轻** | `/ctxmgr lighten` 把一条普通文本工具结果换成只留元数据 / 开头 / 首尾的短占位，仍可恢复。 |
| **审计与召回** | 删除 / 清理 / 轻量化 / 撤销都会追加 `plugin:context-manager/batch` 台账，一批一行；墓碑存 `{ seq, role, preview }` 指针，原文按 seq 从会话日志读回。 |
| **局部压缩** | `/ctxmgr compact <start> <end>` 只把选中的区间交给官方压缩引擎，不动别处。 |
| **自动清理旧工具结果（默认开）** | 每次请求前把保留窗口之外的旧工具结果换成可恢复的短占位，只改 `message.content`；安静，不弹卡。 |

技术底座就三件事：**可逆性 + 原日志只增不改 + 按 seq 审计**。

## 什么时候用

- **回退到某一轮** —— 模型改坏了文件或者跑偏了：`/ctxmgr turns` → `/ctxmgr deleteturn 5` → 重新问。
- **扔掉垃圾 / 忘掉作废的结论** —— 报错日志、粘代码、试错指令：`/ctxmgr list` → `/ctxmgr delete 12,13,14`；被推翻的方案按轮删：`/ctxmgr turns` → `/ctxmgr deleteturn 3,4`。
- **按预算裁，但不想动脑** —— `/ctxmgr recommend` 先看只读建议，再 `/ctxmgr clean 60000 --dry-run` 预览，确认后去掉 `--dry-run`；三策略按需选。
- **冻结关键消息** —— `/ctxmgr pin 12,13` 锁住不想被清理、删除或轻量化碰到的消息，`/ctxmgr pins` 查看，`unpin` 解锁。
- **只把一条大输出变轻** —— `/ctxmgr lighten 42`（默认只留元数据），或 `lighten 42 head` / `edges`。
- **只想让它不再进入后续模型输入？** —— `/ctxmgr delete 9` 只是把它从**模型上下文**里摘掉，改变的是后续发给模型的内容；原始会话日志和聊天记录仍保留。**这不是安全擦除，也不是泄露处置手段。**

## 命令一览

| 命令 | 作用 |
|------|------|
| `/ctxmgr list` | 当前消息 + 删除记录 + 排队中的操作 |
| `/ctxmgr turns` | 轮次列表（编号、预览、条数、进行中标记） |
| `/ctxmgr delete <seq,...>` | 按 seq 删消息 |
| `/ctxmgr deleteturn <turn,...>` | 按轮次删整轮 |
| `/ctxmgr restore <record-seq,...>` | 按删除记录恢复 |
| `/ctxmgr clean <目标token> [--strategy space\|balanced\|cache] [--dry-run] [--expect <计划编号>] [--min <n>] [--protect <n>]` | 按预算清理（只对工具 / 助手；默认 `space`） |
| `/ctxmgr recommend` | 只读清理建议，不删、不写台账 |
| `/ctxmgr compact <start> <end>` | 走官方 `ctx.compaction.compactRegion` 做局部压缩 |
| `/ctxmgr pin <seq,...>` / `unpin <seq,...>` / `pins` | 锁定 / 解锁 / 查看当前会话的锁定消息 |
| `/ctxmgr lighten <seq> [metadata\|head\|edges]` | 把一条普通文本工具结果变轻，默认 `metadata` |
| `/ctxmgr batches` | 审计台账，一批一行（别名 `ledger` / `audit`） |
| `/ctxmgr undo-batch [batchId]` | 撤回最近一批 / 指定批次（别名 `undo-last`） |
| `/ctxmgr auto [status\|brief\|preview\|on\|off\|undo]` | 自动清理：状态、简报、预览、单会话开关、恢复最近一批 |

工具参数：`seqs`、`start` / `end`（`compact` 用）、`targetTokens`、`minCandidateTokens`（默认 `100`）、`protectRecent`（默认 `3`）、`dryRun`、`batchId`（`undo-batch` 支持前缀匹配）、`strategy`（`clean`）、`expect`（`clean`）、`mode`（`lighten`）。命令行 `--dry-run`（别名 `-d` / `dryrun` / `预览`）、`--min`、`--protect` 分别对应 `dryRun`、`minCandidateTokens`、`protectRecent`；`--expect <计划编号>` 取自 `--dry-run` 输出末尾的 `plan:...`，把执行固定到那次预览，预算、策略或上下文变化后会被拒绝并要求重新预览。模型也能调 `context_manager` 工具，旧 action 有 `list` / `list-turns` / `delete` / `delete-turns` / `restore` / `clean` / `compact` / `batches` / `undo-batch`，2.0 起 `recommend` / `pin` / `unpin` / `pins` / `lighten` 也有同名 action；工具描述写明**只在用户明确要求时使用**。

**对话框**：点标题栏的列表图标就是「上下文管理」。里面有清理工作台（预算 + 策略，预览后按计划执行）、只读的规则建议、可搜索 / 按角色与工具过滤并按 token 排序的当前消息（可锁定 / 解锁、单条轻量化；**全选只选当前视图可见行**，已选但被过滤隐藏的行会提示「另有 N 条已选不在当前视图」并可一键「清除隐藏选择」）、轮次、待生效（只读）、已删除（逐条恢复、批次号、召回兜底），以及底部的「自动清理」入口。**删除只改变之后的模型输入，不是安全擦除。**

## 自动清理（默认开，安静）

**默认是开的。** 补丁里写 `autoPrune.enabled: false` 全局关闭，`/ctxmgr auto off` 或 `/autoprune_off` 只关当前会话。每次请求之前把 `keepRecentTurns: 1` 之外的旧工具结果**内容**换成紧凑可恢复的占位符——只改 `message.content`。默认只处理至少 1000 字的文本结果，跳过错误、非文本、`skill/write/edit/task` 和已锁定的消息。不弹卡、不发通知。

在弹窗底部点「自动清理」查看当前会话的开关、预览和最近记录；查看不会切换开关。关闭只影响后续清理，找回已替换的结果要另行恢复。手动清理则可在结果区点「撤销本次」，或在「可撤销的手动批次」里选定一批。待执行的清理，须等它生效后才可撤销。

命令：`/ctxmgr auto status | brief | preview | on | off | undo`；亦有 `/autoprune` 系列快捷指令。`status` 区分原结果轮次和实际清理的轮次／步骤；旧记录没有清理坐标时不推测。恢复过的结果不再被后台自动清理；一趟最多写 40 个占位符。支持配置表单的宿主可在插件设置中调整规则；默认值和补丁示例见[机制与细节](docs/DETAIL.zh.md)。

## 转录同步

转录默认跟随模型上下文：已排队和已删除的内容以召回卡显示，可按卡恢复。可在插件设置关闭；不提供配置表单的宿主，可用补丁 `syncTranscript: false`。行为与限制见[机制与细节](docs/DETAIL.zh.md)。

## 边界与限制

| 插件 / 类别 | 它做什么 | 我们的边界 |
|------------|---------|-----------|
| `dsh-context`（官方推荐） | 看板、成本图表、上下文占用可视化 | 不做看板不做成本图，只做就地裁剪 |
| `dsh-compact-manager` / `dsh-compression-improved` | 全局阈值 / 工具结果压缩 | 不做全局引擎，只处理你选中的部分 |
| `dsh-context-redline` | 迁到零历史新会话 + 交接 | 不迁移；卸载到可检索的归档里（按 seq 召回） |
| `@sulytwelve/dsh-context-manager` 与 `dsh-memory` | 跨会话记忆 | 不做跨会话记忆 |

**同名的不是我们。** 正式包是 `@xian-yu-zhao/dsh-context-manager`（[xian-yu-zhao/dsh-context-manager](https://github.com/xian-yu-zhao/dsh-context-manager)），`@sulytwelve/dsh-context-manager` 是另一个插件。一句话：**这是手术刀，不是压缩器，也不是记忆库。**

上手就该知道的限制：

1. **删除不是擦除**——原始日志和聊天记录文件仍保留原文，被裁的只有模型上下文和（1.9.0 起）渲染出来的转录，而且只针对本插件删过的行；它不是安全擦除，也不是泄露处置手段。
2. 恢复助手消息是在末尾追加一份副本，不是插回原位（用户消息自 1.11.0 起是即时原位替换）；`compact` 换成官方摘要，不能按消息恢复。
3. **2.0 的清理与轻量化都是估算与规划**：token 与预算只是启发式估算，不是实际账单；`lighten` 只支持普通文本 `tool/result`，并经队列在请求步骤内应用；`recommend` 只提示、不会自动删除。

## 内部机制

删除走只追加的表面替换；队列与 ack 用来避免已应用的排队操作被重复执行，重启后仍能继续；原始日志只增不改。自动清理、策略清理、轻量化、固定与建议的工作方式（含 `plugin:context-manager/pin` 等记录、成组规划与恢复路径）都写在 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)；token 是启发式估算（ASCII 按 4 字符 1 token，中日韩 / 全角字符约 1 字 1 token）。

## 更新日志

- `2.1.0` —— **看得懂、撤得准**：面板「撤销本次」与手动批次撤销绑定完整批次号，不再误选更新的自动清理批次；自动清理增加独立详情入口（会话开关、只读预览、近期记录与指定批次恢复），并区分原结果轮次和实际清理轮次／步骤。清理窗口与默认值不变。
- `2.0.0` —— **策略清理、只读建议、锁定与单条轻量化**：`clean --strategy space|balanced|cache`（默认 `space`；并行工具调用与结果成组、用户 / 最近 / 已锁定整组保护）；`/ctxmgr recommend` 只读建议；`pin` / `unpin` / `pins`；`lighten <seq> [metadata|head|edges]` 轻量化普通文本工具结果，可 `restore` / `undo-batch` 原位恢复。修复面板全选只作用于当前视图可见行。
- `1.12.0` —— **静默自动清理（默认开）**：请求前把旧 `tool/result` 内容换成可恢复占位符，只改 `message.content`；默认 `enabled:true`、`keepRecentTurns:1`、`minChars:1000`，一趟最多 40 条。新增 `auto` / `auto-pin` / `auto-setting` 记录与 `/autoprune*` 快捷指令。
- `1.11.0` —— **用户消息即时恢复 + 一批一卡**：`user/message` 恢复当场原位落地；同批次墓碑折叠成一张可展开、可一键恢复的卡（`restorableSeqs` / `partial`）。
- `1.10.0` —— **两相召回卡**：先出「已排队」待生效卡，墓碑落地后变成可恢复卡；对话框新增只读的待生效区。
- `1.9.0` —— **转录同步**：被删行 / 墓碑 / 恢复副本隐藏，恢复后重新出现；开关通过只追加的 `settings` 记录送到客户端。
- `1.8.1` —— 修复 1.8.0 客户端 bundle 注册在无作用域名字下导致标题栏入口不出现；改注册作用域名，并加版本一致性守卫。
- `1.8.0` —— 改用作用域包 `@xian-yu-zhao/dsh-context-manager`；只换安装方式，bundle id、日志格式与旧记录不动（该版 tgz 仍打旧 client id，见 1.8.1）。
- `1.7.4` —— 修正对话框估算提示（中英双语），说明按 CJK 计价。
- `1.7.3` —— `clean --dry-run` 预览；`/ctxmgr batches` 一批一行；CJK 感知的 token 估算；文档改写。
- `1.7.2` —— `compact` 区间不平衡的报错补了中文解释。
- `1.7.1` —— 修复 `/ctxmgr batches` 为空、队列游标错乱。
- `1.7.0` —— token 计量、预算 `clean`、批次号、台账、召回指针、局部 `compact`、角色过滤下拉。
- `1.6.0` —— 由 `dsh-message-manager` 改名 `dsh-context-manager`；旧日志仍可读。
- `1.5.0` —— 可发布包、详情页、市场提交、npm 首发。
- `1.4.0` —— 整轮删除（`/ctxmgr turns` / `deleteturn`）。
- `1.3.0` —— 更早的版本见 `CHANGELOG.md`。

## 许可

MIT
