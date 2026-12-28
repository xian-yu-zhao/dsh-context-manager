# @xian-yu-zhao/dsh-context-manager

A DSH (DeepSeek Harness) plugin that adds a **Context manager** entry to the session title bar: remove model-context messages one by one or whole conversation turns — and restore them later. The original session log, chat history and audit ledger are always preserved.

*[中文 README](https://github.com/xian-yu-zhao/dsh-context-manager/blob/main/README.md)*

- Package: `@xian-yu-zhao/dsh-context-manager` · Version: `2.2.0` · License: MIT
- Type: Cordis bundle (Host half + Web Client half), plain JavaScript, **no build step, no third-party dependencies**
- Compatible with DSH `0.2.1-rc.2` and above (automated tests, Electron schema checks and headless UI rendering verified on `0.4.0-rc.1` for 2.2.0; full Chinese documentation is in [README.md](README.md) and [docs/DETAIL.zh.md](docs/DETAIL.zh.md))

> ⭐ **If it helps, a star is nice.**

## Why

Long sessions accumulate error logs, pasted code, failed instructions, verbose tool output and superseded conclusions — all of which keep consuming context budget and get quoted back by the model. New sessions lose history; global compactors compress everything at once. What is missing is a **scalpel**: remove the exact messages or turns the user selects, keep the original log intact, and be able to undo it.

## Install

| Source | `target` value | Notes |
|--------|----------------|-------|
| npm (primary) | `@xian-yu-zhao/dsh-context-manager@2.2.0` | Published with `access: public`; omit the version to take `latest` |
| GitHub | `github:xian-yu-zhao/dsh-context-manager` | Same code from the repo; use when the registry is unreachable |
| Local tgz | `file:C:\path\to\xian-yu-zhao-dsh-context-manager-2.2.0.tgz` | Release asset / `npm pack` |
| Local dir | `link:C:\path\to\dsh-context-manager` | Dev install; reinstall to pick up Host edits |

Refresh the Web page (F5) or restart after installing — a list icon appears on the right of the session title bar. Migrating from the deprecated `dsh-message-manager` (1.5.0) or the unscoped `dsh-context-manager` (≤1.7.4):

```text
plugin_manager remove_bundle target=dsh-message-manager
plugin_manager remove_bundle target=dsh-context-manager
plugin_manager install_bundle target=@xian-yu-zhao/dsh-context-manager@2.2.0
```

The bundle id stays `include:context-manager` and the session log format is unchanged, so old tombstones (`kind: message-manager`) and queued records (`plugin:message-manager/pending` / `ack`) are read as before — no log cleanup needed. The unscoped `dsh-context-manager` is deprecated on npm in favour of the scoped package, which is the canonical release line (`latest` tracks the current version; npm forbids republishing a version, so fixes always ship under a new number). All sources install the same bundle — pick one, do not install twice.

## Requirements

- DSH `0.2.1-rc.2`+ (`0.2.2-rc.5` verified for 1.12.0; 2.0.0 UI verified on `0.3.0-rc.5`); a running session is required.
- Local compaction needs a loaded backend (e.g. `dsh-compaction-basic`); everything else works without it.
- Purely local: no network calls, no data exfiltration.

## Advantages

| Advantage | What it buys you |
|-----------|------------------|
| **Reversible（可逆）** | Every delete / turn-delete / clean / undo is a tombstone in the append-only log; `restore` / `undo-batch` brings it back. |
| **Surgical（就地裁剪）** | Remove exact messages or whole turns (prompt + work + reply + injected context together). |
| **Budget clean（按预算清理）** | `/ctxmgr clean 60000` drops the largest tool/assistant messages until the target is met; user messages are never eligible. |
| **Audit ledger（审计台账）** | Each operation appends one `plugin:context-manager/batch` record; the ledger groups records by batch (one row per batch), restart-safe, no external files. |
| **Recall by seq（按 seq 召回）** | Tombstones carry a short `{ seq, role, preview }` pointer; raw events stay in the log, readable via session-query tools. |
| **Local compaction（局部压缩）** | `/ctxmgr compact <start> <end>` sends only the user selection to the official engine. |
| **No-message-rewrite（不改原文）** | Only empty developer messages are appended as surface replacements; the original log is never rewritten. |
| **Transcript sync（转录同步）** | Since 1.9.0 the chat transcript follows the surface; since 1.10.0 a deletion surfaces a two-phase recall card, and since 1.11.0 one batch folds into a single collapsed card. On by default; `syncTranscript: false` returns to 1.8.x. |
| **Instant user restore（用户消息即时恢复）** | Since 1.11.0 restoring a deleted **user** message lands in place on the spot — even while the session is idle. Assistant / tool / developer records still queue and say so. |
| **Auto-prune（自动清理旧工具结果，默认开）** | Since 1.12.0: old tool-result **contents** beyond the keep window become compact, restorable placeholders before each request — only `message.content` changes. Quiet by design: one muted status line, no cards or toasts. |

## Use cases

- **Roll back to a turn** — model broke files or drifted: `/ctxmgr turns` → `/ctxmgr deleteturn 5` → re-ask.
- **Drop junk** — error logs, pasted code, failed instructions: `/ctxmgr list` → `/ctxmgr delete 12,13,14`.
- **Forget superseded conclusions** — delete the turns holding overturned plans: `/ctxmgr turns` → `/ctxmgr deleteturn 3,4`.
- **Converge a long session** — remove early exploration turns, keep decision turns: `/ctxmgr deleteturn 2,3,4`.
- **Trim by budget** — `/ctxmgr clean 60000` (largest tool/assistant first; protects user messages + recent 3).
- **Preview before trimming** — `/ctxmgr clean 60000 --dry-run` lists the seqs and estimated tokens a confirmed clean would remove, deleting nothing and writing no ledger entry.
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
| `/ctxmgr clean <target-tokens> [--dry-run] [--min <n>] [--protect <n>]` | Budget clean (tool / assistant only); `--dry-run` previews |
| `/ctxmgr compact <start> <end>` | Local compaction via official `ctx.compaction.compactRegion` |
| `/ctxmgr batches` | Audit ledger, one row per batch (aliases `ledger` / `audit`) |
| `/ctxmgr undo-batch [batchId]` | Undo latest / a specific batch (alias `undo-last`) |
| `/ctxmgr auto [status\|brief\|preview\|on\|off\|follow\|turns <0-50\|default>\|undo]` | Auto-prune: status, brief, preview, per-session switch and keep-turns override, restore latest auto batch |

Tool parameters: `seqs`, `start` / `end` (`compact`), `targetTokens`, `minCandidateTokens` (default `100`), `protectRecent` (default `3`), `dryRun` (`clean`: preview only), `batchId` (prefix match for `undo-batch`). `--dry-run` (aliases `-d` / `dryrun` / `预览`), `--min` and `--protect` map to `dryRun`, `minCandidateTokens` and `protectRecent`.

**Dialog**: title-bar list icon → **Context manager**. Preview and run a cleanup, review current or pending changes, and restore deleted items. Use **Undo this change** for the batch just applied, or pick a specific batch under **Undoable manual batches**. A pending cleanup must apply before it can be undone. Deletion affects **later model requests** only.

Since 2.2.0: turns containing a pinned message (by deletion closure) have their checkbox and delete button disabled and are excluded from Select All; only a genuinely open turn is labelled in-progress (`openTurn`); undoing a batch hides tombstones already queued for restore from undo candidates so they cannot be submitted twice, and if a queued restore partially fails or is skipped by a new pin, the remaining tombstones automatically become undoable again without ever restoring an already-restored item twice. Panel reads and actions use a dedicated authenticated HTTP endpoint `POST /api/ctxmgr.panel` (`ctx.connection.fetch.register`) that runs the exact same logic as `/ctxmgr` without writing `command/run` / `command/done` command cards into the chat. Read-only queries never fall back to slash commands when the route is unavailable; mutations fall back only on a route-miss 404 and never retry across transports after a response or network error.

## Auto-prune (quiet, on by default)

**On by default.** Disable globally with `autoPrune.enabled: false` in the patch, or per session with `/ctxmgr auto off` / `/autoprune_off`. Since 2.2.0 `keepRecentTurns` counts only finished turns (`turn < currentTurn`) that still have a `tool/result` on the surface (including existing placeholders); text-only, empty and aborted turns do not take slots, and already-pruned turns still hold their slot so the window never slides forward. `keepRecentTurns: 0` allows pruning a just-finished tool turn on the very next request. Open **Auto-prune** in the dialog to see the session setting, preview the next turn, or restore the displayed batch. Viewing the panel does not toggle the setting; turning it off does not restore old results. Auto-prune changes only `message.content`, so tool-call pairing, metadata, and the append-only original stay intact. The panel and `auto status` show the source turn separately from the turn and step in which pruning actually occurred; legacy records without these coordinates are marked accordingly.

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    autoPrune:
      enabled: true               # on by default; false disables globally
      keepRecentTurns: 1          # keep the last completed tool-bearing turn(s) intact
      minChars: 1000              # shorter results are never touched
      preserveErrors: true
      preserveNonText: true       # results with image/non-text blocks are skipped
      excludedTools: [skill, write, edit, task]
      placeholderPreviewChars: 80 # head preview echoed in the placeholder
```

Commands: `/ctxmgr auto status | brief | preview | on | off | follow | turns <0-50|default> | undo` (`turns` sets this session's `keepRecentTurns` — which counts completed turns with tool results, so text-only, aborted or manually-emptied turns do not take slots; `turns default` resets to global config; `follow` resets the on/off switch to global config. The panel's Auto-prune section also exposes these directly.) DSH's command registry is flat, so the common actions also have top-level shortcuts in the `/` menu: `/autoprune` (status, or with `status | preview | on | off | undo`), `/autoprune_on`, `/autoprune_off`, `/autoprune_preview`, `/autoprune_undo`. `preview` runs the same planner and changes nothing. `restore <placeholderSeq>` (or `auto undo` / `/autoprune_undo` for the latest auto batch) brings a result back in place and writes a `plugin:context-manager/auto-pin` record keyed by `callId`, so later passes never clear it again. Auto batches use the normal ledger with `op: 'auto-prune'` (unit `条工具结果`); one pass writes **at most 40** placeholders so a first run on a long session never floods a single request — the rest follow on later requests.

Defaults come from 216 local DSH v4 session logs (84,725 events, 12,787 tool results): tool results are 55.7% of surface text; results under 1000 chars are 63% of calls but only 6.4% of tool-result chars, while results over 1000 chars are 37% of calls and 93.6% of chars; `read` alone is 44.8% of chars. Results carry no `toolName` in the log, so tool names are joined from `tool/call` by `toolCallId`; `skill` is excluded by default because it returns instructions, not data.

## Transcript sync

Since 1.9.0 the chat transcript follows the model surface: deleted rows, tombstones and the duplicate left by an in-place restore are hidden, and restores bring rows back where they belong. Since 1.10.0 a deletion also surfaces a **two-phase recall card（两相召回卡）** — an immediate 「已排队」 pending card, then 「已移出上下文 · N 条 · ↩恢复」 with a one-click restore. Since 1.11.0 one operation batch folds into a **single collapsed card** that expands into per-record detail and restores the whole restorable part in one command, and restoring a **user** message lands immediately even while idle; assistant / tool / developer records still queue and say so.

```yaml
# profile cordis.patch.yml
- id: context-manager
  config:
    syncTranscript: false
```

Reload the Host entry after editing (`plugin_manager set_plugin` disable → enable); the client reads the switch from the session log, no refresh needed. Only a boolean `false` disables it. Known leftovers: a failed turn may keep an empty process row (`llm/retry` carries no message UUID), hiding is row-level, a session switch can briefly apply the previous hidden set, and the client renders only its loaded event window (earlier turns appear after scrolling up / 「加载更早」, off-window targets degrade safely via `missingSeqs`).

## Boundaries & limitations

| Plugin / category | What it does | Our boundary |
|-------------------|--------------|--------------|
| `dsh-context` (official recommendation) | Dashboard, cost charts, occupation visualization | No dashboard or cost charts; in-place trimming only |
| `dsh-compact-manager` / `dsh-compression-improved` | Global threshold / tool-result compression | No global engine; only the user selection |
| `dsh-context-redline` | Migrate to a zero-history session + handoff | No migration; unload into a searchable archive (recall by seq) |
| `@sulytwelve/dsh-context-manager` and `dsh-memory` | Cross-session memory | No cross-session memory |

Same-name plugins are not us — the canonical package is `@xian-yu-zhao/dsh-context-manager` ([xian-yu-zhao/dsh-context-manager](https://github.com/xian-yu-zhao/dsh-context-manager)); `@sulytwelve/dsh-context-manager` is a different plugin. **A scalpel, not a compressor and not a memory store.**

Three limits worth knowing up front: deletion is **not erasure** — the raw log and chat history file keep everything, only the model context and (since 1.9.0) the rendered transcript are trimmed, and only for rows this plugin deleted; restoring an assistant message appends a copy at the end rather than back in place (a user message is replaced in place immediately since 1.11.0); and the transcript work is part of transcript sync (`syncTranscript: false` means no cards), so an in-place card splits the surrounding `process` group in two and earlier turns render only after they load.

## Deep mechanics

Deletion is an append-only surface replacement; targets in earlier steps apply immediately, others queue to the next `agent/request`. DSH only accepts a tombstone or a restore record inside a turn step, so an idle session queues every deletion and every non-user restore while the pending card and the dialog's 待生效 section make the queue visible. The one exception is restoring a **user** message, which lands in place at once. All operations are idempotent (ack, never replayed twice) and survive restarts. Auto-prune runs in that same request listener — after queued restores, inside the open step, before the request is derived — and only rewrites `tool/result` content.

Token figures are heuristic estimates: ASCII prices at 4 characters per token, CJK / full-width characters at about one token each; when a token meter is injected the Host prefers `ctx.tokenMeter.measure()` node pricing. Recall pointers, audit-ledger fields, the local-compaction contract, restore boundaries, auto-prune bookkeeping records (`auto` / `auto-pin` / `auto-setting`) and behavior limits are documented in [docs/DETAIL.md](docs/DETAIL.md) / [中文版](docs/DETAIL.zh.md); transcript sync contracts are in [docs/transcript-sync.md](docs/transcript-sync.md).

## Changelog

- `1.12.0` — **Quiet auto-prune（默认开、可关）**: older turns' `tool/result` contents become compact, restorable placeholders before each request; only `message.content` changes. Defaults `enabled:true`, `keepRecentTurns:1`, `minChars:1000`, errors / non-text preserved, `skill/write/edit/task` excluded. At most 40 placeholders per pass. Records `auto` / `auto-pin` / `auto-setting`; ledger `op:'auto-prune'`. Commands `/ctxmgr auto …` + `/autoprune*` shortcuts; one muted status line, no cards or toasts. 18 new tests, 195 total.
- `1.11.0` — **Instant user restore + one card per batch**: restoring a deleted `user/message` lands in place immediately (assistant / tool / developer still queue and say so); tombstones sharing a `batchId` fold into one collapsed card with per-record detail and one-command batch restore (`restorableSeqs` / `partial`); long-session window paging documented. No dependency or log-format change.
- `1.10.0` — **Two-phase recall cards**: an immediate 「已排队」 pending card becomes a restorable 「已移出上下文 · N 条」 card once the tombstone lands; the dialog gains a read-only 待生效 section. One exclusive Definition, cards join the signature, shared fold helpers behind a drift guard; new client vm test.
- `1.9.0` — **Transcript sync**: deleted rows / tombstones / duplicate restore copies hidden, restores reappear; the switch reaches the client through an append-only `settings` record; shared `core.js` region mirrored into `client.js` behind a drift guard.
- `1.8.1` — Fix: 1.8.0 registered the client bundle under the unscoped name, so the title-bar entry never appeared; 1.8.1 registers the scoped name (1.8.0 is deprecated). Adds version-consistency guards.
- `1.8.0` — Scoped package `@xian-yu-zhao/dsh-context-manager`; install target changes only — bundle id, log format and old records untouched. *(Its tarball shipped the old client id — see 1.8.1.)*
- `1.7.4` — Fixed the dialog's estimate hints (zh + en) to describe CJK-aware pricing.
- `1.7.3` — `clean --dry-run` preview; `/ctxmgr batches` one row per batch; CJK-aware token estimate; docs rewritten in the English-led house style.
- `1.7.2` — `compact` unbalanced-region errors explained in Chinese.
- `1.7.1` — Fixed empty `/ctxmgr batches` and queue cursor bugs.
- `1.7.0` — Token metering, budget `clean`, batch ids, ledger, recall pointers, local `compact`, filter dropdown.
- `1.6.0` — Renamed from `dsh-message-manager` to `dsh-context-manager`; old logs stay readable.
- `1.5.0` — Publishable package, detail page, market submission, npm release.
- `1.4.0` — Whole-turn delete (`/ctxmgr turns` / `deleteturn`).
- `1.3.0` — Earlier releases, see `CHANGELOG.md`.

## License

MIT
