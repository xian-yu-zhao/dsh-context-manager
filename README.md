# @xian-yu-zhao/dsh-context-manager

A DSH (DeepSeek Harness) plugin that adds a **Context manager** entry to the session title bar: remove model-context messages one by one or whole conversation turns — and restore them later. The original session log, chat history, and audit ledger are always preserved.

*中文定位：在会话标题栏增加「上下文管理」入口，按条或按整轮移除模型上下文，之后还能恢复；原始会话日志、聊天记录与审计数据始终保留。*

- Package: `@xian-yu-zhao/dsh-context-manager` · Version: `1.12.0` · License: MIT
- Type: Cordis bundle (Host half + Web Client half), plain JavaScript, **no build step, no third-party dependencies**
- Compatible with DSH `0.2.1-rc.2` and above (`0.2.2-rc.5` verified)

> ⭐ **Star 一下，让我假装自己是个有影响力的开源作者。**

## Why

Long sessions accumulate error logs, pasted code, failed instructions, verbose tool output, and superseded conclusions — all of which keep consuming context budget and get quoted back by the model. New sessions lose history; global compactors compress everything at once. What is missing is a **scalpel**: remove the exact messages or turns the user selects, keep the original log intact, and be able to undo it.

**中文说明：** 长会话里堆着报错日志、试错指令与推翻的结论，持续占用上下文还容易被模型反复引用。缺的是一把**手术刀**：精确删掉选中的消息或轮次，原日志不动，还能反悔。

## Install

| Source | `target` value | Notes |
|--------|----------------|-------|
| npm (primary) | `@xian-yu-zhao/dsh-context-manager@1.12.0` | Published on [npm](https://www.npmjs.com/package/@xian-yu-zhao/dsh-context-manager) with `access: public`; omit the version to take `latest` |
| GitHub | `github:xian-yu-zhao/dsh-context-manager` | Same code straight from the repo; use when the registry is unreachable |
| Local tgz | `file:C:\path\to\xian-yu-zhao-dsh-context-manager-1.12.0.tgz` | Release asset / `npm pack` |
| Local dir | `link:C:\path\to\dsh-context-manager` | Dev install; reinstall to pick up Host edits |

Refresh the Web page (F5) or restart after installing — a list icon appears on the right of the session title bar.

Migrating from the deprecated `dsh-message-manager` (1.5.0) or from the unscoped `dsh-context-manager` (≤1.7.4):

```text
plugin_manager remove_bundle target=dsh-message-manager
plugin_manager remove_bundle target=dsh-context-manager
plugin_manager install_bundle target=@xian-yu-zhao/dsh-context-manager@1.12.0
```

The bundle id stays `include:context-manager` and the session log format is unchanged, so old tombstones (`kind: message-manager`) and queued records (`plugin:message-manager/pending` / `ack`) are read as before — no log cleanup needed. The unscoped `dsh-context-manager` is deprecated on npm in favour of the scoped package, which is the canonical release line (`latest` tracks the current version; npm forbids republishing a version, so fixes always ship under a new number). All sources install the same bundle — pick one, do not install twice.

**中文说明：** 任选来源安装，**npm 作用域包是主渠道**（`@xian-yu-zhao/dsh-context-manager`，`latest` 即表格里的 `1.12.0`），GitHub / tgz / 本地目录是同一份代码的备用来源。从 `dsh-message-manager`（1.5.0）或无作用域的 `dsh-context-manager`（≤1.7.4）迁移：先 remove 旧包再 install 作用域包。bundle id 仍是 `include:context-manager`、日志格式未变，旧墓碑与排队记录照常识别，无需清理日志。无作用域包已在 npm 标记 deprecated，以作用域包为准；同一插件 id 只装一份。

## Requirements

- DSH `0.2.1-rc.2`+ (`0.2.2-rc.5` verified); a running session is required.
- Local compaction needs a loaded backend (e.g. `dsh-compaction-basic`); everything else works without it.
- Purely local: no network calls, no data exfiltration.

## Advantages

| Advantage | What it buys you |
|-----------|------------------|
| **Reversible（可逆）** | Every delete / turn-delete / clean / undo is a tombstone in the append-only log; `restore` / `undo-batch` brings it back. |
| **Surgical（就地裁剪）** | Remove exact messages or whole turns (prompt + work + reply + injected context together). |
| **Budget clean（按预算清理）** | `/ctxmgr clean 60000` drops the largest tool/assistant messages until the target is met; user messages are never eligible. |
| **Audit ledger（审计台账）** | Each operation appends one `plugin:context-manager/batch` record; the ledger view groups records by batch id (one row per batch), restart-safe, no external files. |
| **Recall by seq（按 seq 召回）** | Tombstones carry a short `{ seq, role, preview }` pointer; raw events stay in the log, readable via session-query tools. |
| **Local compaction（局部压缩）** | `/ctxmgr compact <start> <end>` sends only the user selection to the official engine. |
| **No-message-rewrite（不改原文）** | Only empty developer messages are appended as surface replacements; the original log is never rewritten. |
| **Transcript sync（转录同步）** | Since 1.9.0 the chat transcript follows the surface: deleted rows and tombstones disappear, restores bring them back. Since 1.10.0 a deletion also surfaces a **two-phase recall card（两相召回卡）** — an immediate 「已排队」 card while the tombstone waits for the next turn, then 「已移出上下文 · N 条 · ↩恢复」 with a one-click restore. Since 1.11.0 one delete / clean batch folds into a **single collapsed card** 「↩ 已移出 N 条 · M 处」 that expands into per-record detail and restores the whole batch with one click. On by default; `syncTranscript: false` returns to the 1.8.x transcript. |
| **Instant user restore（用户消息即时恢复）** | Since 1.11.0 restoring a deleted **user** message re-materialises it in place on the spot — even while the session is idle. `user/message` is the only surface type DSH accepts without an open turn/step, so assistant / tool / developer records still queue for the next turn and say so honestly. |
| **Auto-prune（自动清理旧工具结果，默认开）** | Since 1.12.0: **on by default** (disable globally with patch `autoPrune.enabled: false`, or per session with `/autoprune_off`). Before each request it swaps the **content** of tool results from turns older than the keep window for a compact, restorable placeholder — only `message.content` changes; pairing, metadata and the original log stay intact. Quiet by design: no cards, badges or toasts, just the short placeholder, one muted clickable status line in the dialog footer, and on-demand commands/shortcuts. Every auto-cleared result is restorable and pinned after restore. |

**中文说明：** 核心是**可逆性 + 原日志只增不改 + 按 seq 审计**——不重写消息，只追加空 developer 消息做表面替换，每次操作留台账可追溯撤回。1.9.0 起聊天转录也跟随模型表面（默认开，可整体关闭）；1.10.0 起删除当场就在转录里出「已排队」待生效卡，下一回合墓碑落地后同一位置变成「已移出上下文 · N 条 · ↩恢复」卡，可一键恢复；1.11.0 起同一次删除/清理的多个墓碑合并成**一张折叠组卡**（可展开明细、一键恢复整组、部分可恢复时如实提示），并且**纯用户消息的恢复不必等下一回合**——会话空闲也当场原位恢复，助手/工具/开发者记录仍排到下一回合并在文案里说明。

## Use cases

- **Roll back to a turn** — model broke files or drifted: `/ctxmgr turns` → `/ctxmgr deleteturn 5` → re-ask.
- **Drop junk** — error logs, pasted code, failed instructions: `/ctxmgr list` → `/ctxmgr delete 12,13,14`.
- **Forget superseded conclusions** — delete the turns holding overturned plans: `/ctxmgr turns` → `/ctxmgr deleteturn 3,4`.
- **Converge a long session** — remove early exploration turns, keep decision turns: `/ctxmgr deleteturn 2,3,4`.
- **Trim by budget** — `/ctxmgr clean 60000` (largest tool/assistant first; protects user messages + recent 3).
- **Preview before trimming** — `/ctxmgr clean 60000 --dry-run` lists exactly the seqs and estimated tokens a confirmed clean would remove, deleting nothing and writing no ledger entry; drop the flag to apply.
- **Leak stop, with honest limits** — `/ctxmgr delete 9` removes it from the **model context**; the raw session log and chat transcript still contain it. **Not an erasure tool.**

Tool equivalents: `context_manager` with `action` = `delete-turns` / `delete` / `clean` etc.

## Tools & Commands

The model may call `context_manager`; `action` ∈ `list` / `list-turns` / `delete` / `delete-turns` / `restore` / `clean` / `compact` / `batches` / `undo-batch`. The tool description states **use only when the user explicitly asks**.

| Command | Meaning |
|---------|---------|
| `/ctxmgr list` | Current messages + deletion records + queued operations |
| `/ctxmgr turns` | Turn list (number, preview, count, in-progress marker) |
| `/ctxmgr delete <seq,...>` | Delete messages by seq |
| `/ctxmgr deleteturn <turn,...>` | Delete whole turns |
| `/ctxmgr restore <record-seq,...>` | Restore deletion records |
| `/ctxmgr clean <target-tokens> [--dry-run] [--min <n>] [--protect <n>]` | Budget clean (tool / assistant only; user messages protected); `--dry-run` previews the exact seqs + estimated tokens without deleting |
| `/ctxmgr compact <start> <end>` | Local compaction via official `ctx.compaction.compactRegion` |
| `/ctxmgr batches` | Audit ledger, one row per batch (aliases `ledger` / `audit`) |
| `/ctxmgr undo-batch [batchId]` | Undo latest / a specific batch (alias `undo-last`) |
| `/ctxmgr auto [status\|brief\|preview\|on\|off\|undo]` | Auto-prune: status, one-line brief, next-pass preview, per-session on/off override, restore the latest auto batch (also top-level `/autoprune`, `/autoprune_on`, `/autoprune_off`, `/autoprune_preview`, `/autoprune_undo`) |

Tool parameters: `seqs` (message / turn / record seq per action), `start` / `end` (`compact`, surface positions), `targetTokens`, `minCandidateTokens` (default `100`), `protectRecent` (default `3`), `dryRun` (`clean`: preview only — deletes nothing and writes no ledger entry), `batchId` (prefix match for `undo-batch`). The `clean` flags `--dry-run` (aliases `-d` / `dryrun` / `预览`), `--min <n>` and `--protect <n>` map to `dryRun`, `minCandidateTokens` and `protectRecent`.

**Dialog**: title-bar list icon → **Context manager**. Sections: budget + token clean (top, with a **预览 / Preview** button that runs the same dry run and keeps your selection), turns (per-turn delete), current messages (collapsed by default; filter by role affects display only, user rows are **protected**), pending (read-only 「待生效（下一回合）」 rows with disabled checkboxes — a deletion queued while the session is idle), deleted (restore per record, batch id shown, falls back to recall pointer). The confirm bar reports total messages removed and estimated tokens freed. Deletion affects **later model requests** only.

## Auto-prune (quiet, on by default)

**On by default.** Disable globally with `autoPrune.enabled: false` in the patch, or per session with `/ctxmgr auto off` / `/autoprune_off`. Before each request inside the open step it replaces **older turns' `tool/result` contents** with a compact placeholder — only `message.content` changes (DSH's tool-result rewrite rule), so tool-call pairing, all other fields and the append-only original event stay intact. Nothing is shown automatically: no cards, badges, toasts or transcript inserts; the only surfaces are the short placeholder text itself, one muted clickable line in the Context manager dialog footer (`自动清理：开 · 留 1 轮 · ≥1000 字 …`; click toggles the session override), and the on-demand commands/shortcuts.

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    autoPrune:
      enabled: true               # on by default; false disables globally; /ctxmgr auto off overrides per session
      keepRecentTurns: 1          # keep the last completed turn intact; 2 for a wider safety window
      minChars: 1000              # results shorter than 1000 code points are never touched
      preserveErrors: true
      preserveNonText: true       # results with image/non-text blocks are skipped
      excludedTools: [skill, write, edit, task]
      placeholderPreviewChars: 80 # first 80 chars of the result echoed in the placeholder head
```

Commands: `/ctxmgr auto status | preview | on | off | undo` (`brief` returns the one-liner). Because DSH's command registry is flat — one registered name per slash entry, no subcommand autocomplete — the common actions also have their own top-level shortcuts so they show up directly in the `/` menu: `/autoprune` (status, or with `status | preview | on | off | undo`), `/autoprune_on`, `/autoprune_off`, `/autoprune_preview`, `/autoprune_undo`. `preview` runs the same planner as a real pass and changes nothing. `restore <placeholderSeq>` (or `auto undo` / `/autoprune_undo` for the latest auto batch) brings a result back in place and writes a `plugin:context-manager/auto-pin` record keyed by `callId`, so later passes never clear a restore the user asked for again. Auto batches go through the normal ledger with `op: 'auto-prune'` and are labelled `条工具结果`.

Defaults come from 216 local DSH v4 session logs (84,725 events, 12,787 tool results): tool results are 55.7% of surface text; results under 1000 chars are 63% of calls but only 6.4% of tool-result chars, while results over 1000 chars are 37% of calls and 93.6% of chars; `read` alone is 44.8% of tool-result chars. Results carry no `toolName` in the log, so the planner joins `tool/call` by `toolCallId` to resolve names (`skill` is excluded by default because it returns instructions, not data). `keepRecentTurns: 1` keeps the last completed turn intact at the next turn start; `2` also protects results re-read two turns later at the cost of ~5.5pt less estimated relief.

**中文说明：** 默认开启的静默后台清理：每次请求派生之前，把保留窗口之外的旧工具结果内容换成占位符（只改 `message.content`，配对 / 元数据 / 原始日志不动）。可用补丁 `autoPrune.enabled: false` 全局关闭，或 `/ctxmgr auto off` / `/autoprune_off` 只关本会话。不弹卡、不角标、不 toast，也不往聊天流插提示；只有占位符本身、弹窗底部一行可点击的灰字状态（点击切换本会话开关）与按需命令/快捷指令。DSH 命令注册表是扁平的（一个注册名一条、没有子命令补全），所以常用动作另有顶层快捷指令直接出现在 `/` 菜单：`/autoprune`（默认状态，可带 `status | preview | on | off | undo`）、`/autoprune_on`、`/autoprune_off`、`/autoprune_preview`、`/autoprune_undo`。单条恢复用 `restore <占位符序号>`，恢复后按 `callId` 固定，不会被再次自动清理。默认值（留 1 轮、≥1000 字、错误结果保留、跳过含非文本块、豁免 `skill/write/edit/task`）来自本机会话日志实测：<1000 字的结果占 63% 条数但只占 6.4% 字符量，>1000 字的占 37% 条数、93.6% 字符量；`tool/result` 本身不带 `toolName`，工具名由 `tool/call` 按 `toolCallId` 关联。

## Transcript sync

Up to 1.8.x a deletion moved a message out of the **model context** while the chat transcript kept showing it — and the tombstone itself rendered as one empty context row. Since 1.9.0 the Host transcript follows the surface: deleted rows, tombstones and the duplicate left by an in-place restore are hidden, and a restore brings the row back where it belongs. Since 1.10.0 the transcript also carries a **two-phase recall card（两相召回卡）**, so an idle delete is visible immediately instead of only after the next turn.

| Situation | Transcript |
|-----------|------------|
| Deleted user / context message | Hidden; `restore` shows it again in place (the copy replaces the tombstone) |
| Deleted assistant text | Hidden; `restore` appends a visible copy at the tail while the original row stays hidden |
| Deleted tool group | The whole tool row is hidden by `callId`; restoring the group re-releases that id, so exactly one row returns (the replayed result) |
| Partially cleaned turn | Assistant rows stay visible. Claiming one assistant row folds the whole turn node into an empty "worked for Xs" row, so here the transcript is deliberately left ahead of the model surface |

The switch lives in the plugin patch config and is **on by default**:

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    syncTranscript: false
```

Reload the Host entry after editing (`plugin_manager set_plugin` disable → enable): the client reads the new value from the session log on its next transcript update, no page refresh needed. Only a boolean `false` disables it — a missing or invalid value keeps the default on.

### Two-phase recall cards

Since 1.10.0 a single card type renders both phases, anchored at the seq of the record itself. Since 1.11.0 a `deleted` card stands for one **operation batch**, not one tombstone:

| Phase | Data source | When it appears | Card |
|-------|-------------|-----------------|------|
| `pending`（待生效） | unacked `plugin:context-manager/pending` (legacy `plugin:message-manager/pending` too) | immediately, even while the session is idle | 「已排队 · N 条 · 下一次请求生效」, read-only |
| `deleted`（已移出） | every tombstone of ONE `batchId` still on the surface, none released by a copy | once the batch lands (idle delete = next turn) | collapsed 「↩ 已移出 {totalCount} 条 · {groupCount} 处」 + restore + chevron |

**One operation, one card.** A `delete` / `clean` pass stamps the same `batchId` on every tombstone, so N tombstones used to stack N cards and flood the transcript. They now fold into one card anchored at the **group head** (the smallest tombstone seq):

```js
{ phase:'deleted', batchId?, headSeq, tombstoneSeqs:[asc], groupCount, totalCount,
  restorable, restorableSeqs, partial, pendingRestore, reason? }
```

Only the head renders a node — the other tombstones are still claimed by the same exclusive Definition (so the Host never draws an empty context row) but return `null`. The row stays collapsed by default (one line per operation, `· {groupCount} 处` when the batch holds several records); the chevron expands the batch id plus each tombstone seq, count and restorability. **Restore queues the whole restorable part in one command** (`/ctxmgr restore seq,seq,…`); when a batch is only partly restorable (`partial`) the row says 「{done}/{total} 可恢复」 and sends just `restorableSeqs`, so one refused record cannot fail the whole plan. Success still shows 「已排队」 and disables the button instead of optimistically hiding the card. The dialog deliberately keeps one row per tombstone — the flood was in the transcript.

The dialog gains a **待生效（下一回合）** section above the deleted list, fed by the same fold: rows are read-only with disabled checkboxes and offer no restore until the tombstone exists. Queue replies (`delete` / `deleteturn` / `restore`) explain the mechanism instead of promising instant results: DSH requires the record to be written inside a turn step, the session has no safe open step, so the write lands at the next turn — the pending card and the modal section are already visible, and the record becomes restorable once written. (Since 1.11.0 a restore of **user** messages is the exception and says so: it lands immediately — see below.)

### User-message instant restore (1.11.0)

Since 1.11.0 a restore batch is split by what the log format allows right now. `user/message` is the **only** surface type DSH accepts without an open turn/step (the format's step event types do not include `user`), so a deleted **user** message is replaced in place **immediately**, even while the session is idle — no waiting for the next turn, no queue, and the audit ledger records it as `applied`. Developer messages, assistant copies and tool groups are validated against an open turn/step when the log is loaded, so they MUST still queue and replay inside the next request's step.

Replies state both halves instead of over-promising: 「已即时恢复 N 条用户消息（原位替换）」 plus, when the batch is mixed, 「其余 M 条已加入恢复队列，下一回合生效（助手/工具/开发者消息须写在回合步骤内）」. `undo-batch` records `applied` / `queued` from the real outcome. Compaction checkpoints (synthetic user messages owned by the official engine) stay queued because they must be re-created together with their open compaction span. A restored user tombstone leaves the surface at once, so a second restore of the same record is refused by the normal check.

### Long-session paging（长会话分页：宿主行为，本版不改）

The DSH client never loads a whole session: it opens a **contiguous window of the most recent events** (the tail page) and reports `hasMore`. Earlier turns are simply not in the window, so they are not rendered and the plugin cannot see their rows. Reaching the top of the loaded flow — or pressing the 「加载更早」 / **Load earlier** button above it — triggers `loadOlder`, whose page is **prepended** to the window (each page extends by at least 50 messages and two turn starts, capped at 500 messages), which is the only way earlier turns appear.

Consequences: recall cards and transcript hiding only act on the **loaded window**. A tombstone whose target rows are not loaded yet produces no card, and rows come back into view as the window grows. A target missing from the window degrades safely (`missingSeqs`): the plugin hides only what it can prove and never guesses, so live rows are never hidden by mistake. This is host paging behavior, not something 1.11.0 changes — recorded here so the next release can look at it.

Two side effects worth knowing: the card is emitted with `groupTree: 'turn'` / `visibility: 'visible'`, so it is neither folded into a `process` group nor collapsed with the turn — at an in-place spot it splits the surrounding process group in two (the holes are there anyway), and it still shows while an assistant turn is gated as a whole. The renderer registers into the official keyed slot `conversation.chat.node` under the namespaced key `context-manager-recall`; an unregistered kind falls back to the generic `JsonBlock` instead of disappearing, and a duplicate key is overwrite semantics, hence the prefix.

Nothing about deletion changes: the raw session log, the model surface, tombstones, the durable queue, the ledger and `compact` are untouched, and with the switch off the chat transcript behaves exactly as in 1.8.x. Known leftovers: a failed turn may keep an empty process row (`llm/retry` carries no message UUID), hiding is row-level rather than step-level, a session switch can briefly apply the previous hidden set, a forked child restores its rows once you switch to it, and only the loaded window is visible (see the paging note above). Cards follow the same switch — `syncTranscript: false` means no cards and no hidden rows; a pending card is rendered once per batch (only the first queued record), so a multi-target queue still reads as one card; while idle it is an unresolved root at the tail (`location` unresolved), mid-turn it joins the current turn, and it is never put in an `input` group; the keyed slot accepting a plugin-namespaced kind is verified live per session — if a build ever rejects it, the node degrades to a generic `JsonBlock`, never a silent drop. Mechanism, decisions and DSH source evidence: [docs/transcript-sync.md](docs/transcript-sync.md).

**中文说明：** 1.9.0 起聊天转录跟随模型表面：被删除的行、墓碑空行与「原位恢复后重复的副本」都隐藏，恢复后按语义重现（用户/上下文原位、助手末尾副本、工具组一条）。局部清理整轮时助手行有意保留可见——硬藏它会把这轮折叠成「工作了 X 秒」空壳。1.10.0 起删除当场出「已排队 · N 条 · 下一次请求生效」待生效卡（弹窗同步出现「待生效（下一回合）」区），墓碑落地后变成「已移出上下文 · N 条 · ↩恢复」卡。1.11.0 起：①同一次删除/清理（同 `batchId`）的多个墓碑**折叠成一张组卡**，默认一行「↩ 已移出 N 条 · M 处」，展开可看批次号与各墓碑序号/可恢复性，一键按 `restorableSeqs` 恢复整组（部分可恢复时提示「k/M 可恢复」并只提交可恢复项，避免整批失败）——不再刷屏；②**用户消息恢复即时生效**（`user/message` 是唯一免 turn/step 的类型，空闲也当场原位替换、台账记 `applied`），助手/工具/开发者消息仍排到下一回合并在文案里如实说明；③**长会话分页是宿主行为**：客户端只加载最近事件窗口，往上滚到顶或点「加载更早」才 **prepend** 加载更早一页，召回卡与隐藏只作用于已加载窗口，窗口外的目标安全降级（`missingSeqs`，不误藏活消息），本版不改。卡节点仍用 `groupTree: 'turn'`、注册在 keyed slot `conversation.chat.node` 的 key `context-manager-recall` 上；开关 `syncTranscript` 默认开，只有显式 `false` 才关闭。原始日志、模型表面、队列与台账完全不受影响。

## Boundaries & limitations

| Plugin / category | What it does | Our boundary |
|-------------------|--------------|--------------|
| `dsh-context` (official recommendation) | Dashboard, cost charts, occupation visualization | No dashboard or cost charts; in-place trimming only |
| `dsh-compact-manager` / `dsh-compression-improved` | Global threshold / tool-result compression | No global engine; only the user selection |
| `dsh-context-redline` | Migrate to a zero-history session + handoff | No migration; unload into a searchable archive (recall by seq) |
| `@sulytwelve/dsh-context-manager` and `dsh-memory` | Cross-session memory | No cross-session memory |

Same-name plugins are not us — the canonical package is `@xian-yu-zhao/dsh-context-manager` ([xian-yu-zhao/dsh-context-manager](https://github.com/xian-yu-zhao/dsh-context-manager)); `@sulytwelve/dsh-context-manager` is a different plugin. **A scalpel, not a compressor and not a memory store.**

Three limits worth knowing up front: deletion is **not erasure** — the raw session log and chat history file keep everything, only the model context and (since 1.9.0) the rendered chat transcript are trimmed, and only for rows this plugin deleted; restoring an assistant message appends a copy at the end rather than back in place (a user message is replaced in place immediately since 1.11.0); the recall cards are part of transcript sync (`syncTranscript: false` means no cards either), so while it is on an in-place card splits the surrounding `process` group in two and a card keeps showing even where the turn itself was gated as a whole; and the client only renders its loaded event window, so earlier turns (and their cards) show up after you scroll up and DSH loads them. Full list below.

## Deep mechanics

Deletion is an append-only surface replacement; targets in earlier steps apply immediately, others queue to the next `agent/request`. Because DSH only accepts a tombstone or a restore record inside a turn step, an idle session queues every deletion and every non-user restore: the record is written at the start of the next turn, while the transcript pending card and the dialog's 待生效 section make the queue visible right away. The one exception since 1.11.0 is restoring a **user** message: `user/message` needs no turn/step, so it is replaced in place on the spot (even idle) and the ledger records `applied`; assistant copies, developer messages and tool groups keep queuing because the format validates them against an open step when the log is loaded. All operations are idempotent (ack, never replayed twice) and survive restarts.

Token figures — the `≈N tok` labels, the total, and the `clean` ranking — price ASCII text at 4 characters per token (the same density as DSH's `dsh-token-meter`) and CJK / full-width characters at about one token per character. Per-block `+4` and per-role `+4` overhead are unchanged, and empty content (a tombstone) prices at 0. When a token meter is injected the Host prefers `ctx.tokenMeter.measure()` node pricing, with the local estimate as the fallback; all figures remain heuristic estimates.

Recall pointers, audit-ledger fields, the local-compaction contract, token-estimate details, the restore capability boundary, and behavior limits are documented in [docs/DETAIL.md](docs/DETAIL.md) / [中文版](docs/DETAIL.zh.md). Transcript sync — match keys, assistant turn gating, tool `callId` release, the settings record channel, the two-phase recall cards, the per-batch group-card contract (1.11.0), instant user restores (1.11.0), long-session window paging and the DSH evidence line numbers — is documented in [docs/transcript-sync.md](docs/transcript-sync.md).

**中文说明：** 删除是只追加的表面替换；更早步骤立即生效，其余排队到下一个 `agent/request`，ack 保证不重放。1.11.0 起**用户消息恢复是唯一例外**：免 turn/step，空闲也当场原位替换并记 `applied`，助手/开发者/工具组仍排队。token 估算：ASCII 按 4 字符 ≈ 1 token（与 `dsh-token-meter` 一致），中日韩/全角字符约 1 字符 1 token，有 token-meter 时优先其节点定价；台账按批次号聚合成一行。召回指针、台账字段、压缩契约、token 估算、恢复能力边界与行为限制详见 DETAIL 文档；转录同步的匹配键、整轮门控、callId 释放、settings 记录通道、组卡契约、用户消息即时恢复与长会话分页证据详见 `docs/transcript-sync.md`。

## Changelog

- `1.12.0` — **Auto-prune（可选、静默）**: opt-in background pass that replaces older turns' `tool/result` content with a compact, restorable placeholder before each request (`agent/request`, after queued ops, inside the open step). Only `message.content` changes (DSH rewrite rule); tool-call pairing, metadata, append-only originals, tombstones, queue, compact and transcript sync untouched. Defaults: `enabled:false`, `keepRecentTurns:1`, `minChars:1000`, `preserveErrors:true`, `preserveNonText:true`, `excludedTools:[skill, write, edit, task]`, `placeholderPreviewChars:80` (chosen from 216 local DSH v4 logs / 12,787 tool results; tool names resolved by joining `tool/call` on `toolCallId` because `tool/result` has no `toolName`). New records: `plugin:context-manager/auto` (placeholder→original metadata), `auto-pin` (restored `callId` never pruned again), `auto-setting` (per-session on/off override); auto batches go to the existing ledger as `op:'auto-prune'` (labelled 条工具结果). Quiet UX: no cards/badges/toasts/transcript inserts; one muted clickable status line in the dialog footer plus `/ctxmgr auto status|brief|preview|on|off|toggle|undo`; `/ctxmgr restore <seq>` and `/ctxmgr undo-batch` recover auto placeholders through the existing queued restore path. New `test/auto.test.mjs` (17 cases); full suite 194 tests.
- `1.11.0` — **Instant user restores + one card per batch**: restoring a deleted `user/message` now lands in place immediately, even while the session is idle (`user/message` is the only surface type DSH accepts without an open turn/step, so assistant / tool / developer records still queue and the reply says so — `undo-batch` ledgers `applied` vs `queued` from the real outcome). The transcript no longer stacks one recall card per tombstone: every tombstone sharing a `batchId` folds into ONE collapsed card anchored at the group head 「↩ 已移出 {totalCount} 条 · {groupCount} 处」, expandable into per-tombstone detail, and its restore queues the whole restorable part in a single `/ctxmgr restore seq,seq,…` command (`restorableSeqs` / `partial`, so a partly restorable batch restores what it can instead of failing as a whole). Non-head tombstones are still claimed (never an empty host row) but return `null`; the dialog keeps one row per tombstone. README/docs now document the **long-session paging** behavior (the client loads only the recent event window; earlier turns load by scrolling up / 「加载更早」 via `prepend`; cards and hiding act on the loaded window only, off-window targets degrade safely via `missingSeqs`) — recorded only, behavior unchanged. No dependency, bundle-id or session-log change.
- `1.10.0` — **Two-phase recall cards**: a deletion no longer looks like a no-op until the next turn. The transcript gets an immediate 「已排队 · N 条 · 下一次请求生效」 pending card (data source: unacked `plugin:context-manager/pending`), which becomes 「已移出上下文 · N 条 · ↩恢复」 once the tombstone lands, with a one-click restore through the official `/ctxmgr restore` path that shows 「已排队」 instead of optimistically hiding. One Definition + card map handles both phases (a second Definition claiming the same tombstone throws in the assembler), cards are re-registered with the hide set (the card signature joins the Definition signature, so a restored copy cannot leave a stale restorable card), and two shared region helpers (`surfacedRecallCards` / `pendingRecallCards`, byte-for-byte mirrored in `client.js` behind the drift guard, plus a drift guard) fold the cards from raw events. The dialog gains a read-only **待生效（下一回合）** section fed by the same fold. Queue replies for `delete` / `deleteturn` / `restore` now state the mechanism (DSH requires the record inside a turn step, so it lands next turn; the pending card and the section are visible now). Cards use `groupTree: 'turn'` (not folded into a `process` group; an in-place card splits the surrounding group in two) and register into the keyed slot `conversation.chat.node` under the namespaced key `context-manager-recall` (unknown kind → `JsonBlock` fallback). New `test/client.test.mjs` vm smoke test. No dependency, bundle-id or session-log change.
- `1.9.0` — **Transcript sync**: the chat transcript now follows the model surface — deleted rows, tombstones (the old empty context row) and in-place-restore duplicates are hidden, and restores bring them back where they belong. On by default; `syncTranscript: false` in the patch config returns to the `1.8.1` transcript. Assistant rows are hidden only when a whole turn is gone (claiming one alone folds the turn into an empty "worked for Xs" row); tool groups are hidden by `callId` and released again on restore, so exactly one row returns. The switch reaches the client as an append-only `plugin:context-manager/settings` record (idempotent, one per value, legacy `plugin:message-manager/settings` still read). Shared logic lives in a `core.js` region mirrored byte-for-byte into `client.js` behind a drift guard; fixed stale test import paths and added the README/CHANGELOG version guard alignment. No dependency, bundle-id or session-log change.
- `1.8.1` — Fix: the published `1.8.0` tarball still registered the client half as `dsh-context-manager`; the DSH web client keys client bundles by the full package name, so the title-bar entry would not appear. `1.8.1` registers the scoped name. `1.8.0` stays on npm but is deprecated — install `1.8.1`. Tooling: two new guards check that the README `Version` line and a `## <version>` CHANGELOG section match `package.json` (76 tests). No other change.
- `1.8.0` — Package renamed to the scoped `@xian-yu-zhao/dsh-context-manager` (published with `access: public`); the unscoped `dsh-context-manager` is deprecated in favour of it. Install target change only: bundle id `include:context-manager` and the session log format are untouched, so upgrading is remove + install, not a data migration. Docs: install targets, boundaries and maintainer notes follow the scope; the plugin-detail copy (zh/en) matches the CJK-aware estimate; a consistency test now pins the bundle patch name and the client module-loader id to the `package.json` name. No runtime change. *The npm tarball of 1.8.0 shipped with the unscoped client id — see 1.8.1.*
- `1.7.4` — Patch: the dialog's estimate hints (zh + en) now describe the CJK-aware pricing instead of claiming CJK/JSON are underpriced. No functional change.
- `1.7.3` — `clean --dry-run` preview (lists the seqs + estimated tokens a confirmed clean would remove; nothing deleted, no ledger entry); `/ctxmgr batches` now reads one row per batch (`排队中 → 成功`) and totals the batch's landed records while the log stays append-only; a queued `clean` is recorded as `clean` (not `delete`); CJK-aware token estimate (ASCII 4 chars/token, CJK / full-width ≈1 token per char). Docs: README rewritten in the English-led house style, `CONTRIBUTING.md` added, DETAIL docs expanded.
- `1.7.2` — `compact` unbalanced errors translated into Chinese with actionable hints; ledger full-scans the session log.
- `1.7.1` — Fixed empty `/ctxmgr batches` and queue cursor bugs; `undo-batch` no longer reselects undone batches.
- `1.7.0` — Token metering, budget `clean`, batch ids, ledger, recall pointers, local `compact`, filter dropdown, 49 tests.
- `1.6.0` — Renamed from `dsh-message-manager` to `dsh-context-manager`; backward compatible with old logs.
- `1.5.0` — Publishable package, detail page, market submission, npm release.
- `1.4.0` — Whole-turn delete (`/ctxmgr turns` / `deleteturn`) and dialog turns section.
- `1.3.0` — Earlier releases (see `CHANGELOG.md`).

## License

MIT
