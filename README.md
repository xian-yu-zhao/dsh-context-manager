# @xian-yu-zhao/dsh-context-manager

**把会话里的某一条消息，或者整整一轮对话，从模型上下文里摘掉。原始日志一个字都不改，摘掉的还能放回去。**

装好之后会话标题栏右边多一个列表图标，就是它。没有别的。

同类工具目前做到哪一步：

| 工具 | 能做到 | 做不到 |
|------|--------|--------|
| Claude Code `/rewind` | 回到某个检查点 | 只能整段往回砍，砍掉的那段没了，也回不去 |
| Claude Code `/compact` | 把历史压成摘要 | 细节当场丢失，挑不出是哪一条 |
| Cursor 的 Restore | 代码回到检查点 | 管的是文件，不是对话 |

长会话里真正占地方的是几坨具体的东西：报错日志、粘进来的一大段代码、试错的指令、被自己推翻的结论。它们一直占着预算，还会被模型反复引用回去。这种情况整段压缩既浪费又可惜——缺的是一把**手术刀**：你圈哪几条，就只摘哪几条。

- 包名 `@xian-yu-zhao/dsh-context-manager` · 版本 `1.12.0` · MIT
- Cordis bundle（Host + Web Client 两半），纯 JavaScript，**无需构建、无第三方依赖**
- 兼容 DSH `0.2.1-rc.2` 及以上（`0.2.2-rc.5` 实测）
- 全本地运行：不发网络请求，不上传任何数据

*[English README](https://github.com/xian-yu-zhao/dsh-context-manager/blob/main/README.en.md)*

## 安装

用 `plugin_manager` 装，`target` 填下面任意一个：

| 来源 | `target` 填什么 | 说明 |
|------|----------------|------|
| npm（主渠道） | `@xian-yu-zhao/dsh-context-manager@1.12.0` | 已 `access: public` 发布；省掉版本号就是 `latest` |
| GitHub | `github:xian-yu-zhao/dsh-context-manager` | 同一份代码，npm 拉不动时用这个 |
| 本地 tgz | `file:C:\path\to\xian-yu-zhao-dsh-context-manager-1.12.0.tgz` | Release 附件，或自己 `npm pack` |
| 本地目录 | `link:C:\path\to\dsh-context-manager` | 开发用；改了 Host 侧要重装才生效 |

装完刷新页面（F5）或重启，会话标题栏右边就会出现列表图标。

从旧包迁过来（`dsh-message-manager` 1.5.0，或不带作用域的 `dsh-context-manager` ≤1.7.4）先卸再装：

```text
plugin_manager remove_bundle target=dsh-message-manager
plugin_manager remove_bundle target=dsh-context-manager
plugin_manager install_bundle target=@xian-yu-zhao/dsh-context-manager@1.12.0
```

bundle id 仍是 `include:context-manager`，日志格式没动，所以旧墓碑（`kind: message-manager`）和排队记录（`plugin:message-manager/pending` / `ack`）照常识别，不需要清理任何日志文件。不带作用域的那个包已经在 npm 上标记废弃，`@xian-yu-zhao/` 这条线才是正式发布线（npm 不允许覆盖已发布版本，所以修 bug 一律换新版本号）。**四个来源是同一份代码，选一个装，别装两遍。**

## 环境要求

- DSH `0.2.1-rc.2` 及以上（`0.2.2-rc.5` 实测），且需要一个运行中的会话。
- 局部压缩（`compact`）需要装一个已加载的压缩后端（例如 `dsh-compaction-basic`）；其余功能不依赖它。

## 它到底好在哪

| 能力 | 实际给了你什么 |
|------|---------------|
| **可逆** | 每次删除 / 整轮删除 / 预算清理 / 撤回，都在只追加日志里落一条墓碑；`restore` / `undo-batch` 随时捞回来。 |
| **就地裁剪** | 按条删，或按整轮删（提问 + 过程中的工具调用 + 回答 + 注入上下文，一起走）。 |
| **按预算清理** | `/ctxmgr clean 60000` 从最大的工具 / 助手消息开始丢，丢到目标 token 为止；用户消息永不入选。 |
| **审计台账** | 每次操作追加一条 `plugin:context-manager/batch` 记录，台账按批次汇总（一批一行），重启后仍在，不落到外部文件。 |
| **按 seq 召回** | 墓碑里存一条简短的 `{ seq, role, preview }` 指针，原始事件留在日志里，随时用会话查询工具读回来。 |
| **局部压缩** | `/ctxmgr compact <start> <end>` 只把你选中的区间交给官方压缩引擎，不动别处。 |
| **不改原文** | 只追加空的 developer 消息做表面替换，原始日志永远不重写。 |
| **转录同步** | 1.9.0 起聊天记录跟着模型表面走（删掉的行会隐藏）；1.10.0 起删除当场出一张两相召回卡；1.11.0 起同一批次折叠成一张卡片。默认开启，`syncTranscript: false` 退回 1.8.x 行为。 |
| **用户消息即时恢复** | 1.11.0 起，恢复被删的**用户**消息当场原位落地，会话空闲时也一样。助手 / 工具 / developer 记录仍需排队，界面会明说。 |
| **自动清理旧工具结果（默认开）** | 1.12.0 起，每次请求之前把保留窗口之外的旧工具结果**内容**换成可恢复的占位符，只改 `message.content`。有意做得安静：一行灰字状态，不弹卡不弹提示。 |

技术底座就三件事：**可逆性 + 原日志只增不改 + 按 seq 审计**。转录同步、用户即时恢复、自动清理，全都搭在同一套墓碑 / 队列上。

## 什么时候用

- **回退到某一轮** —— 模型改坏了文件或者跑偏了：`/ctxmgr turns` → `/ctxmgr deleteturn 5` → 重新问。
- **扔掉垃圾** —— 报错日志、粘进来的代码、试错的指令：`/ctxmgr list` → `/ctxmgr delete 12,13,14`。
- **忘掉作废的结论** —— 把装着想法的那些轮次删掉：`/ctxmgr turns` → `/ctxmgr deleteturn 3,4`。
- **收敛一个长会话** —— 早期探索全删，决策留下：`/ctxmgr deleteturn 2,3,4`。
- **按预算裁** —— `/ctxmgr clean 60000`（先动最大的工具 / 助手消息，保护用户消息和最近 3 轮）。
- **先看再删** —— `/ctxmgr clean 60000 --dry-run` 列出会被删掉的 seq 和估算 token，什么都不删，也不写台账。
- **想止住泄露，但别指望它擦除** —— `/ctxmgr delete 9` 只是把它从**模型上下文**里摘掉；原始会话日志和聊天记录里还在。**这不是擦除工具。**

模型也能调 `context_manager` 工具，`action` 取 `delete-turns` / `delete` / `clean` 等。工具描述里写明了**只在用户明确要求时使用**。

## 命令一览

| 命令 | 作用 |
|------|------|
| `/ctxmgr list` | 当前消息 + 删除记录 + 排队中的操作 |
| `/ctxmgr turns` | 轮次列表（编号、预览、条数、正在进行的标记） |
| `/ctxmgr delete <seq,...>` | 按 seq 删消息 |
| `/ctxmgr deleteturn <turn,...>` | 按轮次删整轮 |
| `/ctxmgr restore <record-seq,...>` | 按删除记录恢复 |
| `/ctxmgr clean <目标token> [--dry-run] [--min <n>] [--protect <n>]` | 按预算清理（只动工具 / 助手消息）；`--dry-run` 只预览 |
| `/ctxmgr compact <start> <end>` | 走官方 `ctx.compaction.compactRegion` 做局部压缩 |
| `/ctxmgr batches` | 审计台账，一批一行（别名 `ledger` / `audit`） |
| `/ctxmgr undo-batch [batchId]` | 撤回最近一批 / 指定批次（别名 `undo-last`） |
| `/ctxmgr auto [status\|brief\|preview\|on\|off\|undo]` | 自动清理：看状态、简报、预览、单会话开关、恢复最近一批 |

工具参数：`seqs`、`start` / `end`（`compact` 用）、`targetTokens`、`minCandidateTokens`（默认 `100`）、`protectRecent`（默认 `3`）、`dryRun`（`clean` 用，只预览）、`batchId`（`undo-batch` 支持前缀匹配）。命令行的 `--dry-run`（别名 `-d` / `dryrun` / `预览`）、`--min`、`--protect` 分别对应 `dryRun`、`minCandidateTokens`、`protectRecent`。

**对话框**：点标题栏的列表图标就是「上下文管理」。里面分几块——预算与 token 清理（带一个**预览**按钮，跑的也是同一套 dry run）、轮次、当前消息（按角色过滤只影响显示；用户行受**保护**）、待生效（只读，「待生效（下一回合）」）、已删除（逐条恢复、批次号、召回兜底），footer 还有一行可点的灰字自动清理状态。**删除只对之后的模型请求生效。**

## 自动清理（默认开，安静）

**默认是开的。** 全局关掉在补丁里写 `autoPrune.enabled: false`，只关当前会话用 `/ctxmgr auto off` 或 `/autoprune_off`。

每次请求之前（open 步内部，排队恢复之后）把较早轮次的 `tool/result` **内容**换成紧凑占位符——只改 `message.content`，所以工具调用配对、元数据和只追加的原始日志全都完好。不会主动打扰你：只有占位符本身、对话框 footer 一行灰字可点击的状态（`自动清理：开 · 留 1 轮 · ≥1000 字 …`，点一下切当前会话开关），以及你自己敲的命令。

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

命令：`/ctxmgr auto status | brief | preview | on | off | undo`。DSH 的命令注册表是扁平的，所以常用动作另有顶层快捷指令直接出现在 `/` 菜单里：`/autoprune`（不带参数看状态，或带 `status | preview | on | off | undo`）、`/autoprune_on`、`/autoprune_off`、`/autoprune_preview`、`/autoprune_undo`。`preview` 跑同一套规划器，什么都不改。

`restore <占位符seq>`（或 `auto undo` / `/autoprune_undo` 恢复最近一批）会把结果原位还回来，同时写一条按 `callId` 建索引的 `plugin:context-manager/auto-pin` 记录，之后的清理永远不会再动它。自动批次走同一套台账，`op: 'auto-prune'`，单位写作「条工具结果」；一趟最多写 **40** 个占位符，这样第一次在超长会话上跑不会把单个请求淹掉，剩下的后续请求再慢慢来。

这些默认值不是拍脑袋定的，来自本机 216 份 DSH v4 会话日志（84,725 个事件、12,787 条工具结果）：工具结果占表面文本的 55.7%；1000 字以下的结果占调用次数的 63%，却只占工具结果字符的 6.4%，而 1000 字以上的占调用次数 37%、占字符 93.6%；光 `read` 一个工具就吃掉 44.8% 的字符。日志里工具结果本身不带 `toolName`，所以工具名是用 `toolCallId` 跟 `tool/call` 关联出来的；`skill` 默认排除，因为它返回的是指令而不是数据，清掉会出问题。

## 转录同步

1.9.0 起聊天转录跟着模型表面走：被删的行、墓碑、原位恢复留下的重复项都隐藏，恢复时行会回到该在的位置。1.10.0 起删除会出一张**两相召回卡**——先是「已排队」的待生效卡，墓碑落地后变成「已移出上下文 · N 条 · ↩恢复」，点一下就回来。1.11.0 起同一批次折叠成**一张折叠卡**，展开看逐条明细，一条命令恢复其中所有可恢复项；**用户**消息恢复当场生效，会话空闲时也一样，助手 / 工具 / developer 记录仍然排队并如实告知。

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    syncTranscript: false
```

改完要重载 Host 条目（`plugin_manager set_plugin` 先 disable 再 enable）；客户端从会话日志里读这个开关，不用刷新页面。**只有布尔值 `false` 才关。**

已知瑕疵：失败的一轮可能留下一个空的 process 行（`llm/retry` 不带消息 UUID）；隐藏是行级的；切换会话时可能短暂沿用上一会话的隐藏集合；客户端只渲染已加载的事件窗口，更早的轮次往上滚 / 点「加载更早」才出现，窗口外的目标通过 `missingSeqs` 安全降级。契约细节见 [docs/transcript-sync.md](docs/transcript-sync.md)。

## 边界与限制

| 插件 / 类别 | 它做什么 | 我们的边界 |
|------------|---------|-----------|
| `dsh-context`（官方推荐） | 看板、成本图表、上下文占用可视化 | 不做看板不做成本图，只做就地裁剪 |
| `dsh-compact-manager` / `dsh-compression-improved` | 全局阈值 / 工具结果压缩 | 不做全局引擎，只处理你选中的部分 |
| `dsh-context-redline` | 迁到零历史新会话 + 交接 | 不迁移；卸载到可检索的归档里（按 seq 召回） |
| `@sulytwelve/dsh-context-manager` 与 `dsh-memory` | 跨会话记忆 | 不做跨会话记忆 |

**同名的不是我们。** 正式包是 `@xian-yu-zhao/dsh-context-manager`（[xian-yu-zhao/dsh-context-manager](https://github.com/xian-yu-zhao/dsh-context-manager)），`@sulytwelve/dsh-context-manager` 是另一个插件。一句话：**这是手术刀，不是压缩器，也不是记忆库。**

三条上手就该知道的限制：

1. **删除不是擦除**——原始日志和聊天记录文件里一切都还在，被裁的只有模型上下文和（1.9.0 起）渲染出来的转录，而且只针对本插件删过的行。
2. 恢复助手消息是在末尾追加一份副本，不是插回原位（用户消息自 1.11.0 起是即时原位替换）。
3. 卡片属于转录同步的一部分（`syncTranscript: false` 就没有卡片），所以一张原位卡会把前后的 `process` 分组切成两段，更早的轮次也要等加载完才渲染。

## 内部机制

删除本质是只追加的表面替换：更早步骤里的目标立即生效，其余排队到下一个 `agent/request`。DSH 只接受在轮次步骤内写入墓碑或恢复记录，所以空闲会话里每一次删除、每一次非用户恢复都会排队，待生效卡和对话框里的「待生效」区就是让这个队列可见的地方。唯一的例外是恢复**用户**消息，当场原位落地。所有操作幂等（靠 ack，绝不重放两遍），重启后仍然有效。自动清理跑在同一个请求监听器里——排队恢复之后、open 步内、请求派生之前——且只重写 `tool/result` 的内容。

token 数是启发式估算：ASCII 按 4 字符 1 token，中日韩 / 全角字符按约 1 字 1 token；如果注入了 token 计量器，Host 会优先用 `ctx.tokenMeter.measure()` 的节点定价。召回指针、台账字段、局部压缩契约、恢复边界、自动清理的记账记录（`auto` / `auto-pin` / `auto-setting`）与行为边界，都写在 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)（中文）/ [English](docs/DETAIL.md) 里。

## 更新日志

- `1.12.0` —— **静默自动清理（默认开、可关）**：每次请求前把较早轮次的 `tool/result` 内容换成紧凑可恢复的占位符，只改 `message.content`。默认 `enabled:true`、`keepRecentTurns:1`、`minChars:1000`，错误与非文本结果保留，`skill/write/edit/task` 排除。一趟最多 40 个占位符。新增 `auto` / `auto-pin` / `auto-setting` 记录，台账 `op:'auto-prune'`。命令 `/ctxmgr auto …` + `/autoprune*` 快捷指令；一行灰字状态，不弹卡不弹提示。新增 18 个测试，共 195 个。
- `1.11.0` —— **用户消息即时恢复 + 一批一卡**：恢复被删的 `user/message` 当场原位落地（助手 / 工具 / developer 仍排队并说明）；同 `batchId` 的墓碑折叠成一张折叠卡，带逐条明细和一键批量恢复（`restorableSeqs` / `partial`）；补了长会话窗口分页文档。依赖与日志格式无变化。
- `1.10.0` —— **两相召回卡**：先出「已排队」待生效卡，墓碑落地后变成可恢复的「已移出上下文 · N 条」卡；对话框新增只读的待生效区。定义收归一处，卡片纳入签名，共享折叠逻辑加了漂移守卫；新增客户端 vm 测试。
- `1.9.0` —— **转录同步**：被删行 / 墓碑 / 恢复副本隐藏，恢复后重新出现；开关通过只追加的 `settings` 记录送到客户端；共享的 `core.js` 区域镜像进 `client.js`，带漂移守卫。
- `1.8.1` —— 修复：1.8.0 把客户端 bundle 注册在不带作用域的名字下，导致标题栏入口根本不出现；1.8.1 改为注册作用域名（1.8.0 已废弃）。同时加了版本一致性守卫。
- `1.8.0` —— 改用作用域包 `@xian-yu-zhao/dsh-context-manager`；只换安装方式，bundle id、日志格式、旧记录一律不动。*（该版 tgz 里打的还是旧 client id，见 1.8.1。）*
- `1.7.4` —— 修正对话框里的估算提示（中英双语），说明按 CJK 计价。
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
