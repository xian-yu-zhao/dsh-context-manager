/**
 * Host half of the Session Context Manager.
 *
 * A surface replacement whose replacement event derives no model message is the
 * supported way to remove one conversation entry from later model requests: the
 * append-only Session log, its Chat transcript, and every audit surface keep the
 * original record.
 *
 * Session format validation requires every `developer/message` to match an open
 * turn and step, and a Session cannot append from inside its own `session/event`
 * dispatch. A deletion or restore that cannot run safely right now is therefore
 * recorded as a durable `plugin:context-manager/pending` record — plugin records
 * append without an open turn/step and travel with the log across restarts —
 * and replayed on the owning Agent's `agent/request` waterfall. That hook runs
 * after `step/start` (so the step is open and appending is allowed) and before
 * the request messages are derived, so the next request already reflects it.
 * Every replay is idempotent: an applied record is acknowledged with a
 * `plugin:context-manager/ack` record, and a replayed operation whose target
 * vanished is acknowledged as skipped instead of being retried forever.
 *
 * Restore reverses a tombstone:
 * - user/context: the tombstone is replaced by a copy of the original message,
 *   preserving its surface position;
 * - assistant text: a copy is appended at the tail, because assistant messages
 *   cannot carry the source references a surface replacement requires;
 * - assistant tool groups: the assistant message, its tool calls, and its tool
 *   results are appended as one valid lifecycle at the tail.
 */
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { plainConfigOf } from './config.js'
export { Config } from './config.js'
import {
  addTurnTokens,
  autoPlaceholderText,
  autoPruneConfig,
  autoRuleSummary,
  buildRecall,
  collectToolNames,
  deletedFromSurface,
  estimateTextTokens,
  formatAutoBrief,
  formatAutoPreview,
  formatAutoStatus,
  formatBatches,
  formatCleanupPlan,
  formatCleanupRecommendations,
  isAutoPlaceholder,
  isValidKeepRecentTurns,
  latestRestorableAutoBatch,
  manualUndoCandidates,
  matchUndoBatches,
  foldSurface,
  formatList,
  formatTurns,
  hasToolChange,
  isTombstone,
  itemsFromSurface,
  planAutoPrune,
  planGroupedClean,
  planDeletion,
  recommendCleanup,
  tombstoneData,
  toolCallIdsOf,
  turnsFromSurface,
} from './core.js'

/**
 * Load the plugin-record helpers the Host itself runs on.
 *
 * DSH 0.3 (0.3.0-rc.x) moved `appendPluginRecord` / `pluginRecordOf` out of
 * `@deepseek-ai/dsh-session` into `@deepseek-ai/dsh-session-store`; 0.2 hosts
 * still export them from `dsh-session`. Resolve the store first, then fall back
 * to the legacy module, and only accept a module that actually carries both
 * helpers — 0.3's `dsh-session` resolves fine but no longer exports them, which
 * is exactly the `pluginRecordOf is not a function` failure this guards against.
 *
 * A profile-linked plugin cannot resolve `@deepseek-ai/*` by bare name: its
 * realpath sits outside the profile, and the packaged desktop carries the core
 * packages only inside the application asar. Try the bare specifier first (dev
 * checkouts with a real node_modules), then anchor on the Host process's
 * runtime directory — the packaged desktop Host starts with that directory as
 * `process.argv[2]`, and importing the same file URL yields the same module
 * instance the Host itself uses, so Session private-field brand checks pass.
 */
async function tryImportCore(specifier) {
  try {
    return await import(specifier)
  } catch {
    /* not resolvable by bare name: fall through to the runtime directory */
  }
  const runtimeDir = process.argv[2]
  if (typeof runtimeDir !== 'string' || runtimeDir.length === 0) return undefined
  try {
    return await import(pathToFileURL(join(runtimeDir, 'node_modules', ...specifier.split('/'), 'lib', 'index.js')).href)
  } catch {
    return undefined
  }
}

let sessionCore
for (const specifier of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
  const candidate = await tryImportCore(specifier)
  if (candidate !== undefined && typeof candidate.appendPluginRecord === 'function' && typeof candidate.pluginRecordOf === 'function') {
    sessionCore = candidate
    break
  }
}
if (sessionCore === undefined) {
  throw new Error('context-manager 无法加载 plugin-record 助手（@deepseek-ai/dsh-session-store 或旧版 @deepseek-ai/dsh-session）：裸导入与运行时目录回退均失败。')
}
const { appendPluginRecord, pluginRecordOf } = sessionCore

export const name = 'context-manager'

export const inject = ['sessions', 'agents', 'commands', 'tools']

const RESTORED_PREFIX = 'restored-assistant-'
const PENDING_TYPE = 'plugin:context-manager/pending'
const ACK_TYPE = 'plugin:context-manager/ack'
/** Audit ledger: one record per user-visible batch operation. */
const BATCH_TYPE = 'plugin:context-manager/batch'
/** Queue record types older releases wrote; still applied after an upgrade. */
const LEGACY_PENDING_TYPES = ['plugin:message-manager/pending']
const LEGACY_ACK_TYPES = ['plugin:message-manager/ack']
/** Messages that mean a replayed operation already happened; ack as skipped. */
const IDEMPOTENT_MARKERS = ['已不在当前表面', '已经恢复', '已不在会话日志']
/** Switch mirror for the client half; read latest from the session log window. */
const SETTINGS_TYPE = 'plugin:context-manager/settings'
/** Auto-prune bookkeeping: one record per placeholder (placeholderSeq → originalSeq). */
const AUTO_RECORD_TYPE = 'plugin:context-manager/auto'
/** Auto-prune pin: a restored tool result whose callId must never be auto-pruned again. */
const AUTO_PIN_TYPE = 'plugin:context-manager/auto-pin'
/** Per-session auto-prune override written by `/ctxmgr auto on|off`. */
const AUTO_SETTING_TYPE = 'plugin:context-manager/auto-setting'
const PIN_TYPE = 'plugin:context-manager/pin'
const cleanStrategies = ['space', 'balanced', 'cache']
const lightenModes = ['metadata', 'head', 'edges']
/** Upper bound on placeholders written in one pass; the rest follow on later requests. */
const AUTO_MAX_PER_PASS = 40
/** Normalized `autoPrune` config per plugin ctx (set in apply). */
const autoConfigs = new WeakMap()

/** The normalized auto-prune config owned by one plugin ctx. */
function autoConfigOf(ctx) {
  return autoConfigs.get(ctx) ?? {
    enabled: true,
    keepRecentTurns: 1,
    minChars: 1000,
    preserveErrors: true,
    preserveNonText: true,
    excludedTools: ['skill', 'write', 'edit', 'task'],
    placeholderPreviewChars: 80,
  }
}

/** Auto-prune metadata records in log order (one per placeholder created). */
function autoRecordsOf(session) {
  const records = []
  for (const event of session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record === undefined || record.type !== AUTO_RECORD_TYPE) continue
    const data = record.data ?? {}
    if (!Number.isSafeInteger(data.placeholderSeq) || !Number.isSafeInteger(data.originalSeq)) continue
    records.push({
      recordSeq: record.seq,
      placeholderSeq: data.placeholderSeq,
      originalSeq: data.originalSeq,
      callId: typeof data.callId === 'string' ? data.callId : '',
      tool: typeof data.tool === 'string' ? data.tool : 'tool',
      turn: Number.isSafeInteger(data.turn) ? data.turn : -1,
      originalTurn: Number.isSafeInteger(data.turn) ? data.turn : null,
      appliedTurn: Number.isSafeInteger(data.appliedTurn) ? data.appliedTurn : null,
      appliedStep: Number.isSafeInteger(data.appliedStep) ? data.appliedStep : null,
      charsBefore: Number.isSafeInteger(data.charsBefore) ? data.charsBefore : 0,
      tokensBefore: Number.isSafeInteger(data.tokensBefore) ? data.tokensBefore : 0,
      tokensAfter: Number.isSafeInteger(data.tokensAfter) ? data.tokensAfter : 0,
      freedTokens: Number.isSafeInteger(data.freedTokens) ? data.freedTokens : 0,
      batchId: typeof data.batchId === 'string' ? data.batchId : undefined,
      mode: typeof data.mode === 'string' ? data.mode : undefined,
    })
  }
  return records
}

/** CallIds restored by the user; auto-prune never touches them again. */
const sessionIndexes = new WeakMap()
function sessionIndex(session) {
  let state = sessionIndexes.get(session)
  if (state === undefined) {
    state = {
      offset: 0,
      pins: new Set(),
      restoredCalls: new Set(),
      toolNames: new Map(),
      autoOverride: undefined,
      autoTurnsOverride: undefined,
    }
    sessionIndexes.set(session, state)
  }
  const events = session.snapshotEvents(state.offset)
  for (const [id, name] of collectToolNames(events)) state.toolNames.set(id, name)
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record?.type === AUTO_PIN_TYPE && typeof record.data?.callId === 'string') {
      state.restoredCalls.add(record.data.callId)
    } else if (record?.type === AUTO_SETTING_TYPE) {
      // Newer records carry `enabled` (optional) and `keepRecentTurns` (number or
      // null to reset). Legacy `{ enabled: boolean }` records still merge in.
      const data = record.data ?? {}
      if (typeof data.enabled === 'boolean') state.autoOverride = data.enabled
      else if (data.enabledReset === true) state.autoOverride = undefined
      if (isValidKeepRecentTurns(data.keepRecentTurns)) state.autoTurnsOverride = data.keepRecentTurns
      else if (data.keepRecentTurns === null) state.autoTurnsOverride = undefined
    } else if (record?.type === PIN_TYPE && typeof record.data?.pinned === 'boolean' && Array.isArray(record.data?.seqs)) {
      for (const seq of record.data.seqs) {
        if (!Number.isSafeInteger(seq) || seq < 0) continue
        if (record.data.pinned) state.pins.add(seq)
        else state.pins.delete(seq)
      }
    }
  }
  state.offset += events.length
  return state
}

function autoPinnedCallIds(session, events = surfaceEventsSync(session)) {
  const { restoredCalls, pins } = sessionIndex(session)
  if (pins.size === 0) return restoredCalls
  const calls = new Set(restoredCalls)
  for (const event of events) {
    if (!pins.has(event.seq)) continue
    for (const id of toolCallIdsOf(event)) calls.add(id)
    if (event.type === 'tool/result' && typeof event.data?.message?.toolCallId === 'string') {
      calls.add(event.data.message.toolCallId)
    }
  }
  return calls
}

/** Session override written by `/ctxmgr auto on|off`, or undefined when none. */
function autoSessionOverride(session) {
  return sessionIndex(session).autoOverride
}

/** Session keepRecentTurns override (0..50), or undefined when following config. */
function autoSessionTurnsOverride(session) {
  return sessionIndex(session).autoTurnsOverride
}

/** Merge global autoPrune config with per-session overrides into one effective config. */
function resolvedAutoConfig(ctx, session) {
  const base = autoConfigOf(ctx)
  const enabledOverride = autoSessionOverride(session)
  const turnsOverride = autoSessionTurnsOverride(session)
  return {
    ...base,
    enabled: enabledOverride === undefined ? base.enabled === true : enabledOverride,
    keepRecentTurns: turnsOverride === undefined ? base.keepRecentTurns : turnsOverride,
  }
}

/**
 * Read the `syncTranscript` patch switch.
 *
 * Only an explicit `false` turns the Host transcript sync off. A missing config,
 * a different type, or any other value keeps the default (on): a typo in a
 * profile patch must never silently change what the transcript shows, and the
 * client half defaults to on too, so both halves agree. An invalid value is
 * reported once through the optional logger.
 * @param config the plugin's patch config (the second `apply` argument).
 * @param logger optional `ctx.logger` used to warn about a non-boolean value.
 * @returns whether deleted entries should also disappear from the chat transcript.
 */
export function syncTranscriptEnabled(config, logger = undefined) {
  if (config === null || typeof config !== 'object') return true
  const value = config.syncTranscript
  if (value === undefined) return true
  if (typeof value === 'boolean') return value
  logger?.warn?.(`context-manager: 配置项 syncTranscript 只接受布尔值，收到 ${typeof value}；按默认值 true（开启转录同步）处理。`)
  return true
}

/**
 * Per-plugin-instance settings-stamp cache: the last `syncTranscript` value this
 * process wrote, keyed by session id. It spares the live-session sweep and the
 * agent/created hook a log rescan on every repeat.
 */
const settingsCaches = new WeakMap()

/** The settings-stamp cache owned by one plugin ctx. */
function settingsCache(ctx) {
  let cache = settingsCaches.get(ctx)
  if (cache === undefined) {
    cache = new Map()
    settingsCaches.set(ctx, cache)
  }
  return cache
}

/**
 * Append the `syncTranscript` settings record for one Session when its value
 * changed.
 *
 * The record is a plugin record, so it appends without an open turn/step and
 * travels with the log across restarts — the same shape as pending/ack/batch.
 * The client half reads the newest one out of its session window. Writing stays
 * idempotent across reloads twice over: the newest existing settings record is
 * compared first (a process restart does not re-stamp the same value), and the
 * per-ctx cache short-circuits repeated in-process calls before the scan.
 * @returns whether a record was appended.
 */
function ensureSettingsRecord(ctx, session, enabled) {
  const cache = settingsCache(ctx)
  if (cache.get(session.id) === enabled) return false
  let latest
  for (const event of session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record !== undefined && record.type === SETTINGS_TYPE) latest = record
  }
  cache.set(session.id, enabled)
  if (latest !== undefined && latest.data?.syncTranscript === enabled) return false
  try {
    appendPluginRecord(session, SETTINGS_TYPE, { syncTranscript: enabled })
    return true
  } catch (error) {
    // Keep the cache empty for this session so the next sweep retries instead of
    // believing the value was published.
    cache.delete(session.id)
    ctx.logger?.warn?.(`context-manager: 无法写入转录同步设置记录：${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Resolve the live Session behind one command/tool agent. */
function liveSession(ctx, agent) {
  if (agent === undefined || agent === null || typeof agent.id !== 'string') {
    throw new Error('上下文管理需要一个会话作用域。')
  }
  const session = ctx.sessions.get(agent.id)
  if (session === undefined) throw new Error('当前会话未处于运行状态，无法读取或修改消息上下文。')
  return session
}

/** Read the complete current model surface for one live Session. */
async function readSurfaceEvents(ctx, session) {
  const query = ctx.get('sessionQuery')
  if (query !== undefined && typeof query.readSurface === 'function') {
    const snapshot = await query.readSurface(session.id)
    return snapshot.events
  }
  const folded = foldSurface(session.snapshotEvents())
  return folded.nodes.map((seq) => session.eventAt(seq)).filter((event) => event !== undefined)
}

/** Read the current surface synchronously (used inside the request hook). */
function surfaceEventsSync(session) {
  return session.surface.nodes
    .map((seq) => session.eventAt(seq))
    .filter((event) => event !== undefined)
}

function surfaceMatches(session, events) {
  const nodes = session.surface.nodes
  return nodes.length === events.length && nodes.every((seq, index) => seq === events[index].seq)
}

/** Build an optional seq→tokens map from the token-meter service (when available). */
function buildTokensBySeq(ctx, session) {
  try {
    const meter = ctx.tokenMeter
    if (meter === undefined || meter === null || typeof meter.measure !== 'function') return undefined
    const measurement = meter.measure(session)
    if (measurement === undefined || measurement === null || !Array.isArray(measurement.nodes)) return undefined
    const map = new Map()
    for (const node of measurement.nodes) {
      if (node !== null && typeof node === 'object' && Number.isSafeInteger(node.seq)) {
        map.set(node.seq, node.tokens)
      }
    }
    return map
  } catch (_error) {
    return undefined
  }
}

/**
 * Read the turn/step that is open at the very end of the live log.
 * Scans backward: the last boundary marker decides the state, so an open step
 * deep in a long session is found without walking the whole log.
 * @returns the open coordinates plus the opening step seq, or undefined.
 */
function openStepOf(session) {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/end' || event.type === 'step/end' || event.type === 'turn/start') return undefined
    if (event.type === 'step/start') {
      const { turn, step } = event.data ?? {}
      if (Number.isSafeInteger(turn) && Number.isSafeInteger(step) && turn >= 0 && step >= 0) {
        return { turn, step, startSeq: event.seq }
      }
      break // unusual payload; fall back to the full forward scan
    }
  }
  let turn = null
  let step = null
  let startSeq
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        turn = event.data.turn
        step = null
        startSeq = undefined
        break
      case 'turn/end':
        turn = null
        step = null
        startSeq = undefined
        break
      case 'step/start':
        step = event.data.step
        startSeq = event.seq
        break
      case 'step/end':
        step = null
        startSeq = undefined
        break
      default:
        break
    }
  }
  return turn !== null && step !== null && startSeq !== undefined
    ? { turn, step, startSeq }
    : undefined
}

/**
 * Number of the currently open (unclosed) turn, or undefined when idle.
 * Unlike openStepOf, a turn remains open between steps (`step/end` without
 * `turn/end`) and before its first `step/start`.
 */
function openTurnNumOf(session) {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/end' || event.type === 'turn/start') {
      if (event.type === 'turn/end') return undefined
      const turn = event.data?.turn
      return Number.isSafeInteger(turn) && turn >= 0 ? turn : undefined
    }
  }
  return undefined
}

/** Append tombstone replacements for one plan inside an open turn/step. */
function appendTombstones(session, runs, turn, step, batchId = undefined) {
  const tombstoneSeqs = []
  try {
    for (const run of runs) {
      const event = session.append(
        'developer/message',
        tombstoneData(turn, step, randomUUID(), batchId,
          buildRecall(run.seqs.map((seq) => session.eventAt(seq)).filter((event) => event !== undefined))),
        {
          surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq },
          sourceEventSeqs: run.seqs,
        },
      )
      tombstoneSeqs.push(event.seq)
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (tombstoneSeqs.length > 0) {
      throw new Error(`已删除部分内容，后续替换失败：${reason}。请刷新后重试。`)
    }
    throw new Error(`删除失败：${reason}`)
  }
  return tombstoneSeqs
}

/** Whether one event is an empty context-manager tombstone, current or legacy kind. */
// `isTombstone` now lives in core.js (shared with the client half's transcript
// helper) and is imported above; the Host keeps using exactly that definition.

/** Tool-call blocks carried by one assistant message. */
function assistantToolCalls(event) {
  if (event === undefined || event.type !== 'assistant/message') return []
  const content = event.data?.message?.content
  return Array.isArray(content)
    ? content.filter((block) => block !== null && typeof block === 'object' && block.type === 'tool-call')
    : []
}

/** Per-plugin-instance incremental scan state, keyed by plugin ctx then session id. */
const queueCaches = new WeakMap()

/**
 * Unacknowledged pending operations in log order, incrementally.
 *
 * The queue lives in the session log as plugin records, so a restart replays it
 * for free; within one process each event is examined exactly once.
 * @returns durable queue entries: { recordSeq, op, targetSeq }.
 */
function durableQueue(ctx, session) {
  let cache = queueCaches.get(ctx)
  if (cache === undefined) {
    cache = new Map()
    queueCaches.set(ctx, cache)
  }
  // `snapshotEvents(n)` consumes n already-read EVENTS, not seq N: keep a consumed
  // count (the same projection the agent loop uses) so the window can never land
  // past the end of the log and silently skip records.
  const state = cache.get(session.id) ?? { checkedCount: 0, pending: new Map() }
  const events = session.snapshotEvents(state.checkedCount)
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record === undefined) continue
    if (record.type === ACK_TYPE || LEGACY_ACK_TYPES.includes(record.type)) {
      const pendingSeq = record.data?.pendingSeq
      if (Number.isSafeInteger(pendingSeq)) state.pending.delete(pendingSeq)
    } else if (record.type === PENDING_TYPE || LEGACY_PENDING_TYPES.includes(record.type)) {
      const op = record.data?.op
      const targetSeq = record.data?.targetSeq
      const batchId = record.data?.batchId
      if (['delete', 'clean', 'restore', 'delete-turn', 'lighten'].includes(op) && Number.isSafeInteger(targetSeq)) {
        state.pending.set(record.seq, {
          recordSeq: record.seq,
          op,
          targetSeq,
          batchId: typeof batchId === 'string' ? batchId : undefined,
          expectedSeqs: Array.isArray(record.data?.expectedSeqs) ? record.data.expectedSeqs : undefined,
          groupSeqs: Array.isArray(record.data?.groupSeqs) ? record.data.groupSeqs : undefined,
          mode: record.data?.mode,
        })
      }
    }
  }
  if (events.length > 0) state.checkedCount += events.length
  cache.set(session.id, state)
  return [...state.pending.values()]
}

/** Target seqs of restore operations already sitting in the durable queue (unacknowledged). */
function pendingRestoreSeqSet(ctx, session) {
  const set = new Set()
  for (const entry of durableQueue(ctx, session)) {
    if (entry.op === 'restore') set.add(entry.targetSeq)
  }
  return set
}

/** Durably enqueue one operation; plugin records need no open turn/step. */
function appendPending(session, op, targetSeq, batchId = undefined, details = {}) {
  return appendPluginRecord(session, PENDING_TYPE, {
    op,
    targetSeq,
    ...typeof batchId === 'string' && batchId.length > 0 ? { batchId } : {},
    ...details,
  })
}

/** Acknowledge one pending record so restarts and replays leave it alone. */
function appendAck(session, pendingSeq, result, detail) {
  appendPluginRecord(session, ACK_TYPE, {
    pendingSeq,
    result,
    ...typeof detail === 'string' && detail.length > 0 ? { detail: detail.slice(0, 300) } : {},
  })
}

/** Append one audit ledger record; plugin records need no open turn/step. */
function appendBatchLedger(session, entry) {
  return appendPluginRecord(session, BATCH_TYPE, {
    batchId: entry.batchId,
    op: entry.op,
    seqs: Array.isArray(entry.seqs) ? entry.seqs.slice(0, 200) : [],
    // Keep every undo reference, even if the displayed target list is capped.
    tombstoneSeqs: Array.isArray(entry.tombstoneSeqs) ? entry.tombstoneSeqs : [],
    ...Number.isSafeInteger(entry.count) && entry.count > 0 ? { count: entry.count } : {},
    estimatedFreedTokens: Number.isSafeInteger(entry.estimatedFreedTokens) ? entry.estimatedFreedTokens : 0,
    result: entry.result,
    ...typeof entry.reason === 'string' && entry.reason.length > 0 ? { reason: entry.reason.slice(0, 300) } : {},
    // Coordinates where an automatic replacement actually landed. Older
    // records lack these fields and stay unknown instead of inheriting the
    // original result's turn by guesswork.
    ...Number.isSafeInteger(entry.appliedTurn) ? { appliedTurn: entry.appliedTurn } : {},
    ...Number.isSafeInteger(entry.appliedStep) ? { appliedStep: entry.appliedStep } : {},
  })
}

/** Stable final line a UI can parse to undo exactly the batch just performed. */
function withBatchMarker(text, batchId) {
  return typeof text === 'string' && typeof batchId === 'string' && batchId.length > 0
    ? `${text}\nbatch:${batchId}`
    : text
}

/**
 * Batch ledger entries in log order.
 *
 * The ledger is a plugin record inside the append-only session log, so the
 * audit trail travels with the session, survives restarts, and never rewrites
 * a past record. Each record carries the batch id, the target seqs, the
 * tombstones it wrote, the estimated relief, and the outcome.
 *
 * The whole log is rescanned on every call: `snapshotEvents(n)` takes a log
 * OFFSET, not a seq, so an incremental "scan from seq N" cursor silently
 * reads an empty window when N and the remaining count disagree. The ledger
 * is only read by a user-invoked command, and one pass over the in-memory log
 * is cheap, so correctness wins over a cursor here.
 */
/** Per-plugin-instance, per-session ledger cache: a record, once seen, never disappears. */
const ledgerCaches = new WeakMap()

function batchesFromLog(ctx, session) {
  const entries = []
  const events = session.snapshotEvents()
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record === undefined || record.type !== BATCH_TYPE) continue
    const data = record.data ?? {}
    if (typeof data.batchId !== 'string') continue
    entries.push({
      recordSeq: record.seq,
      time: event.time,
      batchId: data.batchId,
      op: typeof data.op === 'string' ? data.op : 'delete',
      seqs: Array.isArray(data.seqs) ? data.seqs : [],
      tombstoneSeqs: Array.isArray(data.tombstoneSeqs) ? data.tombstoneSeqs : [],
      count: Number.isSafeInteger(data.count) ? data.count : undefined,
      estimatedFreedTokens: Number.isSafeInteger(data.estimatedFreedTokens) ? data.estimatedFreedTokens : 0,
      result: typeof data.result === 'string' ? data.result : 'applied',
      reason: typeof data.reason === 'string' ? data.reason : undefined,
      appliedTurn: Number.isSafeInteger(data.appliedTurn) ? data.appliedTurn : null,
      appliedStep: Number.isSafeInteger(data.appliedStep) ? data.appliedStep : null,
    })
  }
  // The log is append-only, so a scan that suddenly yields fewer records than an
  // earlier scan in the same process is a read hiccup, not a deletion. Merge into
  // a per-session cache and only ever grow: `/ctxmgr batches` must not flip to
  // "empty ledger" while the records are demonstrably still in the log.
  let cache = ledgerCaches.get(ctx)
  if (cache === undefined) {
    cache = new Map()
    ledgerCaches.set(ctx, cache)
  }
  const known = cache.get(session.id) ?? new Map()
  for (const entry of entries) known.set(entry.recordSeq, entry)
  cache.set(session.id, known)
  return [...known.values()].sort((a, b) => a.recordSeq - b.recordSeq)
}

/** List the audit ledger for one live session. */
async function listBatches(ctx, agent) {
  const session = liveSession(ctx, agent)
  const batches = batchesFromLog(ctx, session)
  return { text: formatBatches(batches), batches }
}

/**
 * Compact exactly one user-selected surface span into a summary node.
 *
 * This is the only place this plugin borrows the official compaction engine,
 * and it stays deliberately narrow: the span is whatever the user named by
 * surface position, never a global pressure threshold (that is the compaction
 * backend's own policy). Both edges must already be tool-pairing balanced; the
 * engine rejects an unbalanced range, and we surface that reason verbatim.
 */
async function compactSelection(ctx, agent, start, end) {
  const session = liveSession(ctx, agent)
  const controller = new AbortController()
  try {
    // Resolve the optional service through ctx.get: compaction is not a hard
    // dependency of this plugin, and reading ctx.compaction would make Cordis
    // throw "cannot get property" for users who never loaded a backend.
    const engine = ctx.get('compaction')
    if (engine === undefined || engine === null || typeof engine.compactRegion !== 'function') {
      throw new Error('当前环境没有加载 compaction 服务（ctx.compaction）；请先启用 dsh-compaction-basic 之类的压缩后端。')
    }
    const nodes = session.surface.nodes
    if (!nodes.includes(start)) throw new Error(`起始序号 #${start} 不在当前表面上（/ctxmgr list 查看）。`)
    if (!nodes.includes(end)) throw new Error(`结束序号 #${end} 不在当前表面上（/ctxmgr list 查看）。`)
    if (nodes.indexOf(start) > nodes.indexOf(end)) {
      throw new Error('起始序号必须位于结束序号之前（按表面位置，不是数值大小）。')
    }
    assertUnpinned(session, nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1))
    const options = agent !== null && typeof agent === 'object'
      && agent.options !== null && typeof agent.options === 'object'
      ? agent.options
      : {}
    const agentCtx = { session, options }
    const result = await engine.compactRegion(start, end, agentCtx, controller.signal)
    const shadowedSeqs = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs : []
    const tokens = Number.isSafeInteger(result?.shadowedTokenCount) ? result.shadowedTokenCount : 0
    // Node count and token count use different scopes: our tombstones are real
    // surface nodes (so they are counted) but derive no message (so they cost 0).
    // Reporting only the live message count keeps the number meaningful.
    let liveCount = 0
    let tombstoneCount = 0
    for (const seq of shadowedSeqs) {
      if (isTombstone(session.eventAt(seq))) tombstoneCount += 1
      else liveCount += 1
    }
    appendBatchLedger(session, {
      batchId: randomUUID(),
      op: 'compact',
      seqs: [start, end],
      tombstoneSeqs: [],
      count: liveCount,
      estimatedFreedTokens: 0,
      result: 'applied',
      reason: `shadowed ${liveCount} messages + ${tombstoneCount} tombstones / ${tokens} tokens`,
    })
    const tombNote = tombstoneCount > 0 ? `（另有 ${tombstoneCount} 个墓碑节点一并折叠，它们本就不占上下文）` : ''
    return {
      text: `已把表面区间 #${start}…#${end}（${liveCount} 条消息，估算 ${tokens.toLocaleString('en-US')} tokens${tombNote}）压缩成一条摘要消息。原始会话日志与聊天记录仍保留；这只作用于你选中的区间，不做全局阈值压缩。`,
      count: liveCount,
      tokens,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // The backend prices the shrink check against model-visible content only, so
    // a span whose live content is mostly already deleted cannot be summarized.
    // Say that plainly, and keep the ledger in the same language as the reply.
    const shrink = /summary is not smaller than the shadowed content \((\d+) estimated framed tokens >= (\d+)\)/.exec(message)
    const explanation = shrink !== null
      ? `选区内模型可见内容只剩约 ${shrink[2]} tokens（墓碑不算内容），而摘要本身就约 ${shrink[1]} tokens，官方压缩会拒绝「摘要不比原文小」的情况。`
      : message
    appendBatchLedger(session, {
      batchId: randomUUID(),
      op: 'compact',
      seqs: [start, end],
      tombstoneSeqs: [],
      estimatedFreedTokens: 0,
      result: 'failed',
      reason: explanation,
    })
    if (shrink !== null) {
      throw new Error(`局部压缩失败：${explanation}建议改用 /ctxmgr delete 或 /ctxmgr clean 直接移出这段，而不是压缩它。`)
    }
    // The engine reports boundary problems in English; translate the two shapes it
    // emits so a Chinese user can act on them instead of reading engine internals.
    const boundary = /compactRegion: (start|end) seq (\d+) is not a balanced boundary \((.+?)\)/.exec(message)
    if (boundary !== null) {
      const edge = boundary[1] === 'start' ? '起始' : '结束'
      const why = boundary[3].includes('tool-call/result pair')
        ? '会把一个工具调用与其结果拆开'
        : '该步骤尚未结束，压缩不能截断一个进行中的步骤'
      throw new Error(`局部压缩失败：${edge}序号 #${boundary[2]} 不是整步边界（${why}）。请把端点换成已结束步骤的首/末条消息序号（/ctxmgr list 查看）。`)
    }
    throw new Error(`局部压缩失败：${message}`)
  }
}

/**
 * Undo one batch by restoring the tombstones it wrote.
 *
 * Undo never invents a new restore mechanism: it reuses the queued restore
 * path, so the raw log stays append-only and the restore keeps its usual
 * semantics (user/context at position, assistant content at the tail).
 */
async function undoBatch(ctx, agent, batchId) {
  const session = liveSession(ctx, agent)
  const batches = batchesFromLog(ctx, session)
  // Idle batches replay one record at a time. Merge their successful fragments
  // before resolving an id or only one fragment would be restorable.
  const grouped = new Map()
  for (const entry of matchUndoBatches(batches)) {
    const prior = grouped.get(entry.batchId)
    grouped.delete(entry.batchId)
    grouped.set(entry.batchId, { ...entry, tombstoneSeqs: [...new Set([...(prior?.tombstoneSeqs ?? []), ...entry.tombstoneSeqs])] })
  }
  const isNamed = typeof batchId === 'string' && batchId.length > 0
  // A named id is authoritative. If that exact id is already undone/skipped,
  // never let its text fall through as a prefix of some older, longer id.
  const exactKnown = isNamed && batches.some((entry) => (
    entry !== null && typeof entry === 'object' && entry.batchId === batchId
  ))
  const matches = exactKnown
    ? [...grouped.values()].filter((entry) => entry.batchId === batchId)
    : matchUndoBatches([...grouped.values()], batchId)
  if (isNamed && matches.length > 1 && !matches.some((entry) => entry.batchId === batchId)) {
    throw new Error(`批次前缀有歧义（匹配 ${matches.length} 条），请给更长的前缀或完整 batchId（/ctxmgr batches 查看台账）。`)
  }
  // A tombstone remains undoable while it is on the surface and NOT already
  // queued for restore. An undo ledger row written at queue time never hides
  // the batch permanently: if part of the restore fails later, the remaining
  // tombstones leave the restore queue and automatically become undoable again.
  const pendingRestore = pendingRestoreSeqSet(ctx, session)
  const stillOnSurface = matches.filter((entry) => undoableTombstonesOf(session, entry.tombstoneSeqs, pendingRestore).length > 0)
  const target = stillOnSurface.length === 0
    ? undefined
    : isNamed
      ? stillOnSurface.find((entry) => entry.batchId === batchId)
        ?? stillOnSurface.find((entry) => entry.batchId.startsWith(batchId))
      : stillOnSurface[stillOnSurface.length - 1]
  if (target === undefined) {
    throw new Error(isNamed
      ? exactKnown
      ? '该批次已没有可重复撤销的删除记录（可能已在恢复队列、已恢复，或本身未生效）。'
      : '找不到该批次记录（/ctxmgr batches 查看台账）。'
      : '还没有可撤销的批次记录（台账为空、墓碑均已在恢复队列或已恢复，或只有恢复类操作）。')
  }
  return restoreBatchTarget(ctx, agent, session, target)
}

/**
 * Seqs that are live restorable records on the surface: developer/message
 * tombstones not yet superseded by a restored assistant copy (via
 * `deletedFromSurface`), plus live auto-prune placeholders (which are replaced
 * in place on restore and therefore genuinely leave the surface).
 */
function activeTombstoneSeqSet(session) {
  const events = surfaceEventsSync(session)
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const set = new Set()
  for (const row of deletedFromSurface(events, bySeq)) set.add(row.tombstoneSeq)
  const autoSeqs = new Set(autoRecordsOf(session).map((record) => record.placeholderSeq))
  for (const event of events) {
    if (autoSeqs.has(event.seq) && isAutoPlaceholder(event)) set.add(event.seq)
  }
  return set
}

/**
 * Filter a batch's tombstoneSeqs down to those that can actually be restored
 * right now: still an active tombstone on the surface, not already queued for
 * restore, and accepted by planRestore (which rejects groups whose original
 * tool results are no longer in the log).
 */
function undoableTombstonesOf(session, tombstoneSeqs, pendingRestore, activeSet = undefined) {
  const active = activeSet ?? activeTombstoneSeqSet(session)
  const result = []
  const seen = new Set()
  for (const seq of Array.isArray(tombstoneSeqs) ? tombstoneSeqs : []) {
    if (!Number.isSafeInteger(seq) || seen.has(seq) || pendingRestore.has(seq) || !active.has(seq)) continue
    try {
      planRestore(session, seq)
      seen.add(seq)
      result.push(seq)
    } catch {
      // Already restored, unsupported or broken group: not an undo candidate.
    }
  }
  return result
}

/** Restore every not-yet-queued tombstone of one ledger batch and record the undo. */
async function restoreBatchTarget(ctx, agent, session, target) {
  const pendingRestore = pendingRestoreSeqSet(ctx, session)
  const restoreSeqs = undoableTombstonesOf(session, target.tombstoneSeqs, pendingRestore)
  if (restoreSeqs.length === 0) throw new Error('该批次已没有可重复撤销的删除记录（可能已在恢复队列或已恢复）。')
  const undoBatchId = randomUUID()
  const result = await restoreMessages(ctx, agent, restoreSeqs, { batchId: undoBatchId })
  appendBatchLedger(session, {
    batchId: undoBatchId,
    op: 'undo',
    seqs: restoreSeqs,
    tombstoneSeqs: [],
    count: restoreSeqs.length,
    estimatedFreedTokens: 0,
    // Reflect the real outcome: a pure user-message batch restores in place
    // immediately (applied); only batches that still queue developer/assistant/
    // tool restores are queued. The reason field keeps marking the batch undone.
    result: result.queued ? 'queued' : 'applied',
    reason: target.batchId,
  })
  const short = target.batchId.slice(0, 8)
  return {
    text: `撤销批次 ${short}（${target.op}）：${result.text}`,
    note: target.op === 'auto-prune' || target.op === 'lighten'
      ? '被自动清理的工具结果会原位恢复（占位符被原内容替换，序号会变、位置不变）。'
      : '用户与上下文消息回到原位；助手内容与工具结果会追加到末尾（序号会变）。',
    batchId: target.batchId,
    count: restoreSeqs.length,
  }
}

/** `/ctxmgr auto undo` — restore the most recent still-live auto-prune batch. */
async function undoAutoBatch(ctx, agent) {
  const session = liveSession(ctx, agent)
  const batches = batchesFromLog(ctx, session)
  const liveSet = new Set(session.surface.nodes)
  const autoOnlyLive = batches.map((entry) => entry.op === 'auto-prune'
    ? { ...entry, tombstoneSeqs: (entry.tombstoneSeqs ?? []).filter((seq) => liveSet.has(seq)) }
    : entry)
  const target = latestRestorableAutoBatch(autoOnlyLive, liveSet, pendingRestoreSeqSet(ctx, session))
  if (target === undefined) throw new Error('还没有可撤销的自动清理批次（或最近一批已恢复）。')
  return restoreBatchTarget(ctx, agent, session, target)
}

/**
 * Classify one tombstone into a restore plan without mutating the Session.
 * @throws when the tombstone or its original group cannot be restored safely.
 */
function planRestore(session, tombstoneSeq) {
  if (!session.surface.nodes.includes(tombstoneSeq)) throw new Error('该删除记录已不在当前表面，可能已被恢复。')
  const tombstone = session.eventAt(tombstoneSeq)
  // A real tool result may legitimately start with the placeholder prefix (for
  // example when it echoes this plugin's own source). Only the bookkeeping
  // record makes a surface node an auto placeholder; otherwise fall through to
  // the normal tombstone check instead of failing later.
  const autoRecord = isAutoPlaceholder(tombstone)
    ? autoRecordsOf(session).find((entry) => entry.placeholderSeq === tombstoneSeq)
    : undefined
  if (autoRecord !== undefined) {
    const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
    const original = bySeq.get(autoRecord.originalSeq)
    if (original === undefined || original.type !== 'tool/result') {
      throw new Error('自动清理的原始工具结果已不在会话日志中，无法恢复。')
    }
    return { kind: 'autoTool', placeholder: tombstone, original, record: autoRecord }
  }
  if (!isTombstone(tombstone)) throw new Error('该序号不是本插件的删除记录。')
  const targets = tombstone.sourceEventSeqs
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('删除记录缺少原始消息引用。')
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const originals = targets.map((seq) => bySeq.get(seq))
  if (originals.some((event) => event === undefined)) throw new Error('原始消息已不在会话日志中，无法恢复。')

  if (originals.length === 1) {
    const original = originals[0]
    if (original.type === 'user/message') return { kind: 'user', original }
    if (original.type === 'developer/message') {
      if (hasToolChange(original)) throw new Error('该上下文消息携带工具变更，不能恢复。')
      return { kind: 'developer', original }
    }
    if (original.type === 'assistant/message') {
      if (assistantToolCalls(original).length > 0) throw new Error('该助手消息属于工具调用组，无法单独恢复。')
      if (!Array.isArray(original.data?.message?.content) || original.data.message.content.length === 0) {
        throw new Error('该助手消息没有可恢复的内容。')
      }
      return { kind: 'assistant', original }
    }
    throw new Error('该类型的消息暂不支持恢复。')
  }

  const assistant = originals[0]
  if (assistant.type !== 'assistant/message') throw new Error('删除组不是可恢复的助手消息组。')
  const calls = assistantToolCalls(assistant)
  if (calls.length === 0) throw new Error('删除组不是可恢复的助手消息组。')
  const results = originals.slice(1)
  if (results.some((event) => event.type !== 'tool/result')) throw new Error('删除组包含不支持恢复的消息类型。')
  const callIds = new Set(calls.map((block) => block.id))
  const resultIds = new Set()
  for (const result of results) {
    const callId = result.data?.message?.toolCallId
    if (!callIds.has(callId)) throw new Error('删除组的工具调用与结果不匹配，无法恢复。')
    resultIds.add(callId)
  }
  if (resultIds.size !== callIds.size) throw new Error('删除组的工具调用不完整，无法恢复。')
  return { kind: 'group', assistant, calls, results }
}

/** Append an assistant copy at the tail and return its marker message id. */
function appendAssistantCopy(session, original, tombstoneSeq, turn, step) {
  const messageId = `${RESTORED_PREFIX}${tombstoneSeq}-${randomUUID()}`
  session.append('assistant/message', {
    turn,
    step,
    message: {
      id: messageId,
      role: 'assistant',
      content: original.data.message.content,
      source: original.data.message.source,
    },
    stream: [],
  }, { surfaceOp: 'append' })
  return messageId
}

/** Restore one tombstone inside the request's open step. */
function restoreOne(session, tombstoneSeq, turn, step) {
  const plan = planRestore(session, tombstoneSeq)
  if (plan.kind === 'autoTool') {
    // A tool/result may only be surface-replaced by changing message.content:
    // keep every other field exactly as the placeholder carried it and put the
    // original content back. Pin the toolCallId so the next auto-prune pass
    // does not silently clear a restore the user just asked for.
    const placeholderData = plan.placeholder.data
    session.append('tool/result', {
      ...placeholderData,
      message: { ...placeholderData.message, content: plan.original.data.message.content },
    }, {
      surfaceOp: { op: 'replace', startSeq: tombstoneSeq, endSeq: tombstoneSeq },
      sourceEventSeqs: [tombstoneSeq],
    })
    const callId = placeholderData.message?.toolCallId
    if (typeof callId === 'string' && callId.length > 0) {
      appendPluginRecord(session, AUTO_PIN_TYPE, { callId })
    }
    return
  }
  if (plan.kind === 'user') {
    session.append(
      'user/message',
      { ...plan.original.data, id: randomUUID() },
      {
        surfaceOp: { op: 'replace', startSeq: tombstoneSeq, endSeq: tombstoneSeq },
        sourceEventSeqs: [tombstoneSeq],
      },
    )
    return
  }
  if (plan.kind === 'developer') {
    const data = {
      ...plan.original.data,
      turn,
      step,
      message: { ...plan.original.data.message, id: randomUUID() },
    }
    delete data.headerSeq
    session.append(
      'developer/message',
      data,
      {
        surfaceOp: { op: 'replace', startSeq: tombstoneSeq, endSeq: tombstoneSeq },
        sourceEventSeqs: [tombstoneSeq],
      },
    )
    return
  }
  if (plan.kind === 'assistant') {
    const marker = `${RESTORED_PREFIX}${tombstoneSeq}-`
    if (surfaceEventsSync(session).some((event) => event.type === 'assistant/message'
      && typeof event.data?.message?.id === 'string'
      && event.data.message.id.startsWith(marker))) {
      throw new Error('该消息已经恢复。')
    }
    appendAssistantCopy(session, plan.original, tombstoneSeq, turn, step)
    return
  }
  if (plan.kind === 'group') {
    const marker = `${RESTORED_PREFIX}${tombstoneSeq}-`
    if (surfaceEventsSync(session).some((event) => event.type === 'assistant/message'
      && typeof event.data?.message?.id === 'string'
      && event.data.message.id.startsWith(marker))) {
      throw new Error('该消息组已经恢复。')
    }
    appendAssistantCopy(session, plan.assistant, tombstoneSeq, turn, step)
    for (const call of plan.calls) {
      session.append('tool/call', {
        turn,
        step,
        callId: call.id,
        name: call.name,
        arguments: call.arguments,
      })
    }
    for (const result of plan.results) {
      const message = result.data.message
      const data = {
        turn,
        step,
        message: {
          id: randomUUID(),
          role: 'tool',
          content: message.content,
          source: message.source,
          toolCallId: message.toolCallId,
          ...message.isError === true ? { isError: true } : {},
        },
        ...result.data.error === undefined ? {} : { error: result.data.error },
      }
      session.append('tool/result', data, { surfaceOp: 'append' })
    }
    return
  }
  throw new Error('不支持恢复该删除记录。')
}

/**
 * Quiet background pass: replace older, eligible tool results with compact
 * placeholders right before a request is derived (inside the open step).
 * Never throws into the request path: any failure is logged and skipped.
 */
function autoPrunePass(ctx, agent, session, turn, step) {
  try {
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return
    const effective = resolvedAutoConfig(ctx, session)
    if (effective.enabled !== true) return
    const events = surfaceEventsSync(session)
    const bySeq = new Map(events.map((event) => [event.seq, event]))
    const plan = planAutoPrune(events, {
      currentTurn: turn,
      config: { ...effective, enabled: true },
      toolNames: sessionIndex(session).toolNames,
      pinnedCallIds: autoPinnedCallIds(session, events),
      maxCandidates: AUTO_MAX_PER_PASS,
    })
    if (plan.candidates.length === 0) return
    const batchId = randomUUID()
    const placeholderSeqs = []
    const originalSeqs = []
    let freedTokens = 0
    for (const candidate of plan.candidates) {
      try {
        const original = bySeq.get(candidate.seq)
        if (original === undefined || original.type !== 'tool/result') continue
        const placeholderSeq = replaceToolResult(session, original, candidate, batchId, turn, step)
        placeholderSeqs.push(placeholderSeq)
        originalSeqs.push(candidate.seq)
        freedTokens += candidate.freedTokens
      } catch (error) {
        ctx.logger?.warn?.(`context-manager: auto-prune #${candidate.seq} 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (placeholderSeqs.length === 0) return
    appendBatchLedger(session, {
      batchId,
      op: 'auto-prune',
      seqs: originalSeqs,
      tombstoneSeqs: placeholderSeqs,
      count: placeholderSeqs.length,
      estimatedFreedTokens: freedTokens,
      result: 'applied',
      appliedTurn: turn,
      appliedStep: step,
    })
    ctx.logger?.info?.(`context-manager: auto-pruned ${placeholderSeqs.length} tool result(s) from older turns, ≈${freedTokens} tok (turn ${turn})`)
  } catch (error) {
    ctx.logger?.warn?.(`context-manager: auto-prune 跳过：${error instanceof Error ? error.message : String(error)}`)
  }
}

function replaceToolResult(session, original, candidate, batchId, appliedTurn = undefined, appliedStep = undefined) {
  // Host accepts same-kind tool rewrites only when message.content changes.
  const data = original.data
  const replacement = session.append('tool/result', {
    ...data, message: { ...data.message, content: candidate.placeholderContent },
  }, {
    surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
    sourceEventSeqs: [original.seq],
  })
  const placeholderSeq = replacement?.seq
  if (!Number.isSafeInteger(placeholderSeq)) throw new Error('宿主未返回占位记录序号。')
  appendPluginRecord(session, AUTO_RECORD_TYPE, {
    placeholderSeq, originalSeq: original.seq, callId: candidate.callId, tool: candidate.tool,
    turn: candidate.turn, charsBefore: candidate.charsBefore, tokensBefore: candidate.tokensBefore,
    tokensAfter: candidate.tokensAfter, freedTokens: candidate.freedTokens, batchId,
    ...candidate.mode === undefined ? {} : { mode: candidate.mode },
    ...Number.isSafeInteger(appliedTurn) ? { appliedTurn } : {},
    ...Number.isSafeInteger(appliedStep) ? { appliedStep } : {},
  })
  return placeholderSeq
}

function planLighten(session, seq, mode) {
  if (!lightenModes.includes(mode)) throw new Error('轻量化模式须为 metadata、head 或 edges。')
  if (!session.surface.nodes.includes(seq)) throw new Error(`#${seq} 已不在当前表面。`)
  assertUnpinned(session, [seq])
  const original = session.eventAt(seq)
  const data = original?.data
  const message = data?.message
  const callId = message?.toolCallId
  if (original?.type !== 'tool/result' || isAutoPlaceholder(original) || typeof callId !== 'string' || !callId) {
    throw new Error('只支持尚未轻量化的有效工具结果。')
  }
  const content = message.content
  if (data.error || message.isError === true || (typeof content !== 'string' && (!Array.isArray(content)
    || !content.every((block) => block?.type === 'text' && typeof block.text === 'string')))) {
    throw new Error('错误或含非文本块的工具结果不能轻量化。')
  }
  const text = typeof content === 'string' ? content : content.map((block) => block.text).join('\n')
  const tool = sessionIndex(session).toolNames.get(callId) ?? message.toolName ?? 'tool'
  const charsBefore = text.length
  const tokensBefore = estimateTextTokens(text)
  let summary = autoPlaceholderText({ tool, turn: data.turn, charsBefore, tokensBefore })
  // Inspect bounded windows rather than materializing the full code-point array.
  if (mode === 'head') summary += `\nhead: ${safeExcerpt(text.slice(0, 320))}${text.length > 320 ? '…' : ''}`
  if (mode === 'edges') summary += `\nhead: ${safeExcerpt(text.slice(0, 160))}\n…\ntail: ${safeExcerpt(text.slice(-160))}`
  const tokensAfter = estimateTextTokens(summary)
  if (summary.length >= charsBefore || tokensAfter >= tokensBefore) throw new Error('选定模式不能减少这条工具结果的上下文占用。')
  return { original, candidate: { mode, callId, tool, turn: data.turn, charsBefore, tokensBefore, tokensAfter,
    freedTokens: tokensBefore - tokensAfter,
    placeholderContent: typeof content === 'string' ? summary : [{ type: 'text', text: summary }] } }
}

function safeExcerpt(text) {
  return text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
}

function applyLighten(session, seq, mode, batchId) {
  const { original, candidate } = planLighten(session, seq, mode)
  const placeholderSeq = replaceToolResult(session, original, candidate, batchId)
  appendBatchLedger(session, { batchId, op: 'lighten', seqs: [seq], tombstoneSeqs: [placeholderSeq],
    count: 1, estimatedFreedTokens: candidate.freedTokens, result: 'applied' })
  return { text: withBatchMarker(`已轻量化 #${seq}，估算释放 ${candidate.freedTokens} tokens。可用 /ctxmgr restore ${placeholderSeq} 或 /ctxmgr undo-batch ${batchId} 原位恢复。`, batchId) }
}

function lightenMessage(ctx, agent, seq, mode = 'metadata') {
  const session = liveSession(ctx, agent)
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('lighten 需要一个非负整数消息序号。')
  planLighten(session, seq, mode)
  const batchId = randomUUID()
  const open = openStepOf(session)
  if (open && seq < open.startSeq) return applyLighten(session, seq, mode, batchId)
  if (durableQueue(ctx, session).some((entry) => entry.targetSeq === seq && entry.op === 'lighten')) {
    return { text: `#${seq} 已在轻量化队列中。` }
  }
  if (!ensureAgentListener(ctx, agent)) throw new Error('当前会话无法排队，请重试。')
  appendPending(session, 'lighten', seq, batchId, { mode })
  return { text: withBatchMarker(`已排队轻量化 #${seq}，将在下一次请求前尝试执行。原始结果保留。`, batchId) }
}

/** Snapshot the auto-prune state for status / brief output. */
function autoStatusInfo(ctx, session) {
  const base = autoConfigOf(ctx)
  const enabledOverride = autoSessionOverride(session)
  const turnsOverride = autoSessionTurnsOverride(session)
  const effective = resolvedAutoConfig(ctx, session)
  const enabled = effective.enabled
  const records = autoRecordsOf(session).filter((record) => record.mode === undefined)
  return {
    enabled,
    config: effective,
    defaultKeepRecentTurns: base.keepRecentTurns,
    override: enabledOverride !== undefined || turnsOverride !== undefined,
    enabledOverridden: enabledOverride !== undefined,
    keepTurnsOverridden: turnsOverride !== undefined,
    count: records.length,
    freedTokens: records.reduce((sum, entry) => sum + entry.freedTokens, 0),
    pins: autoPinnedCallIds(session).size,
    lockedCount: sessionIndex(session).pins.size,
    restoredProtectedCount: sessionIndex(session).restoredCalls.size,
    recent: records,
  }
}

/**
 * Structured state for the management dialog. It is deliberately read-only:
 * every value is derived from the session log, config and live surface, so a
 * client never has to infer a batch id or guess a missing historical turn.
 */
function uiStatusInfo(ctx, session) {
  const base = autoConfigOf(ctx)
  const info = autoStatusInfo(ctx, session)
  const override = autoSessionOverride(session)
  const turnsOverride = autoSessionTurnsOverride(session)
  const effective = resolvedAutoConfig(ctx, session)
  const live = session.surface.nodes
  const liveSet = live instanceof Set ? live : new Set(live)
  const pendingRestore = pendingRestoreSeqSet(ctx, session)
  const activeTombstones = activeTombstoneSeqSet(session)
  const batches = batchesFromLog(ctx, session)
  const recent = info.recent.slice(-8).reverse().map((entry) => ({
    placeholderSeq: entry.placeholderSeq,
    originalTurn: Number.isSafeInteger(entry.originalTurn)
      ? entry.originalTurn
      : Number.isSafeInteger(entry.turn) && entry.turn >= 0 ? entry.turn : null,
    appliedTurn: Number.isSafeInteger(entry.appliedTurn) ? entry.appliedTurn : null,
    appliedStep: Number.isSafeInteger(entry.appliedStep) ? entry.appliedStep : null,
    tool: entry.tool,
    charsBefore: entry.charsBefore,
    freedTokens: entry.freedTokens,
    batchId: typeof entry.batchId === 'string' ? entry.batchId : null,
    restorable: liveSet.has(entry.placeholderSeq),
  }))
  // Only include auto batches whose placeholders still exist on the surface as
  // live auto placeholders (restored ones have been replaced by real content,
  // so they already left the surface).
  const restorable = latestRestorableAutoBatch(batches, activeTombstones, pendingRestore)
  return {
    sessionId: session.id,
    openStep: openStepOf(session) ?? null,
    openTurn: openTurnNumOf(session) ?? null,
    auto: {
      effective: info.enabled ? 'on' : 'off',
      on: info.enabled,
      off: !info.enabled,
      source: override === undefined ? 'config' : 'session',
      override: override !== undefined,
      enabledSource: override === undefined ? 'config' : 'session',
      turnsSource: turnsOverride === undefined ? 'config' : 'session',
      turnsOverride: turnsOverride !== undefined,
      defaultKeepRecentTurns: base.keepRecentTurns,
      visible: {
        ...effective,
        enabled: info.enabled,
        excludedTools: Array.isArray(effective.excludedTools) ? [...effective.excludedTools] : [],
      },
      ruleSummary: autoRuleSummary({ ...effective, enabled: info.enabled }),
      count: info.count,
      freedTokens: info.freedTokens,
      pins: info.pins,
      recent,
      recentRestorable: restorable === undefined
        ? { batchId: null, count: 0, restorableSeqs: [] }
        : { batchId: restorable.batchId, count: restorable.count, restorableSeqs: [...restorable.restorableSeqs] },
    },
    undo: {
      manual: manualUndoCandidates(batches, activeTombstones, pendingRestore)
        .map((candidate) => {
          const verified = undoableTombstonesOf(session, candidate.restorableSeqs, pendingRestore, activeTombstones)
          return verified.length === candidate.restorableCount
            ? candidate
            : { ...candidate, restorableCount: verified.length, restorableSeqs: verified }
        })
        .filter((candidate) => candidate.restorableCount > 0),
    },
  }
}

/** `/ctxmgr auto status|brief` */
async function autoStatusCommand(ctx, agent, brief) {
  const session = liveSession(ctx, agent)
  const info = autoStatusInfo(ctx, session)
  return { text: brief === true ? formatAutoBrief(info) : formatAutoStatus(info), info }
}

/** `/ctxmgr auto preview` — run the same planner against the current surface. */
async function autoPreviewCommand(ctx, agent) {
  const session = liveSession(ctx, agent)
  const base = resolvedAutoConfig(ctx, session)
  const events = await readSurfaceEvents(ctx, session)
  // Use openTurnNumOf (not openStepOf): between step/end and turn/end a turn is
  // still open even though no step is currently running, and must not be
  // counted as a finished tool turn (nor its results offered as candidates).
  const openTurn = openTurnNumOf(session)
  let maxTurn = 0
  for (const event of events) {
    if (Number.isSafeInteger(event?.data?.turn)) maxTurn = Math.max(maxTurn, event.data.turn)
  }
  const currentTurn = openTurn !== undefined ? openTurn : maxTurn + 1
  const plan = planAutoPrune(events, {
    currentTurn,
    config: { ...base, enabled: true },
    toolNames: sessionIndex(session).toolNames,
    pinnedCallIds: autoPinnedCallIds(session, events),
  })
  plan.maxPerPass = AUTO_MAX_PER_PASS
  return { text: formatAutoPreview(plan, base), plan }
}

/** `/ctxmgr auto on|off` — durable per-session override; no open step needed. */
function setAutoEnabled(ctx, agent, enabled) {
  const session = liveSession(ctx, agent)
  appendPluginRecord(session, AUTO_SETTING_TYPE, { enabled })
  const effective = resolvedAutoConfig(ctx, session)
  const info = autoStatusInfo(ctx, session)
  return {
    text: enabled
      ? `本会话已开启自动清理（${autoRuleSummary(effective)}）；下一次请求开始时生效。${formatAutoBrief(info)}`
      : `本会话已关闭自动清理；下一次请求起不再清理（已清理的占位符保持原样，可用 /ctxmgr auto undo 恢复）。${formatAutoBrief(info)}`,
    enabled,
  }
}

/** Clear the session-level enabled override so the session follows the global config again. */
function resetAutoEnabled(ctx, agent) {
  const session = liveSession(ctx, agent)
  appendPluginRecord(session, AUTO_SETTING_TYPE, { enabledReset: true })
  const effective = resolvedAutoConfig(ctx, session)
  return {
    text: `本会话自动清理开关已恢复跟随全局默认（当前${effective.enabled ? '开启' : '关闭'}）。${formatAutoBrief(autoStatusInfo(ctx, session))}`,
  }
}

/** `/ctxmgr auto turns <0-50|default>` — durable per-session keepRecentTurns override. */
function setAutoTurns(ctx, agent, value) {
  const session = liveSession(ctx, agent)
  if (value === null) {
    appendPluginRecord(session, AUTO_SETTING_TYPE, { keepRecentTurns: null })
    const effective = resolvedAutoConfig(ctx, session)
    return { text: `本会话保留轮数已恢复跟随全局默认（当前 ${effective.keepRecentTurns} 个有工具结果的轮次）。${formatAutoBrief(autoStatusInfo(ctx, session))}` }
  }
  appendPluginRecord(session, AUTO_SETTING_TYPE, { keepRecentTurns: value })
  const info = autoStatusInfo(ctx, session)
  const turnsNote = value === 0
    ? '保留 0 个已结束工具轮：刚结束的有工具结果轮在下一次请求也会纳入清理'
    : `保留最近 ${value} 个有工具结果的已结束轮次（纯文字/空轮不占名额）`
  return { text: `本会话已设定保留 ${value} 轮：${turnsNote}，下一次请求开始时生效。${formatAutoBrief(info)}` }
}

/** Shared dispatcher for `/ctxmgr auto …` and the top-level `/autoprune*` shortcuts. */
async function runAutoSubcommand(ctx, agent, parsed) {
  try {
    if (parsed.op === 'auto-status') return { kind: 'success', text: (await autoStatusCommand(ctx, agent, false)).text }
    if (parsed.op === 'auto-brief') return { kind: 'success', text: (await autoStatusCommand(ctx, agent, true)).text }
    if (parsed.op === 'auto-preview') return { kind: 'success', text: (await autoPreviewCommand(ctx, agent)).text }
    if (parsed.op === 'auto-on') return { kind: 'success', text: setAutoEnabled(ctx, agent, true).text }
    if (parsed.op === 'auto-off') return { kind: 'success', text: setAutoEnabled(ctx, agent, false).text }
    if (parsed.op === 'auto-follow') return { kind: 'success', text: resetAutoEnabled(ctx, agent).text }
    if (parsed.op === 'auto-turns') return { kind: 'success', text: setAutoTurns(ctx, agent, parsed.turns).text }
    if (parsed.op === 'auto-toggle') {
      const session = liveSession(ctx, agent)
      const next = !resolvedAutoConfig(ctx, session).enabled
      return { kind: 'success', text: setAutoEnabled(ctx, agent, next).text }
    }
    if (parsed.op === 'auto-undo') return { kind: 'success', text: (await undoAutoBatch(ctx, agent)).text }
    return { kind: 'error', text: '未知的自动清理子命令。' }
  } catch (error) {
    return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
  }
}

/** List current surface messages plus deleted records and durable queue. */
async function listMessages(ctx, agent) {
  const session = liveSession(ctx, agent)
  const events = await readSurfaceEvents(ctx, session)
  const tokensBySeq = buildTokensBySeq(ctx, session)
  const items = itemsFromSurface(events, tokensBySeq)
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const deleted = deletedFromSurface(events, bySeq)
  const pending = durableQueue(ctx, session)
  return { text: formatList(items, deleted, pending), items, deleted, pending }
}

function assertUnpinned(session, seqs) {
  const { pins } = sessionIndex(session)
  const blocked = seqs.find((seq) => pins.has(seq))
  if (blocked !== undefined) throw new Error(`消息 #${blocked} 已锁定；请先解锁。`)
}

function assertTurnTargetsUnpinned(session, events, seqs) {
  if (sessionIndex(session).pins.size === 0) return
  assertUnpinned(session, seqs)
  const checked = new Set()
  for (const seq of seqs) {
    if (checked.has(seq)) continue
    const plan = planDeletion(events, seq)
    if (!plan.ok) continue
    const group = plan.runs.flatMap((run) => run.seqs)
    assertUnpinned(session, group)
    for (const member of group) checked.add(member)
  }
}

function pinMessages(ctx, agent, seqs, pinned) {
  const session = liveSession(ctx, agent)
  if (pinned === undefined) {
    const live = new Set(session.surface.nodes)
    const pins = [...sessionIndex(session).pins].filter((seq) => live.has(seq)).sort((a, b) => a - b)
    return { text: `${pins.length === 0 ? '当前会话没有已锁定消息。' : `已锁定：${pins.map((seq) => `#${seq}`).join('、')}`}\npins:${pins.join(',')}` }
  }
  const unique = [...new Set(seqs)]
  if (unique.length === 0 || unique.some((seq) => !Number.isSafeInteger(seq) || seq < 0)) {
    throw new Error('需要非负整数消息序号。')
  }
  if (pinned) {
    const live = new Set(session.surface.nodes)
    for (const seq of unique) {
      const event = live.has(seq) ? session.eventAt(seq) : undefined
      if (!event || isTombstone(event) || isAutoPlaceholder(event) || !['user/message', 'assistant/message', 'developer/message', 'tool/result'].includes(event.type)) {
        throw new Error(`#${seq} 不是可锁定的当前上下文消息。`)
      }
    }
  }
  appendPluginRecord(session, PIN_TYPE, { seqs: unique, pinned })
  return { text: `已${pinned ? '锁定' : '解锁'} ${unique.length} 条消息。` }
}

/** Delete one or more messages now when safe, otherwise queue them durably. */
async function deleteMessages(ctx, agent, seqs, options = {}) {
  const unique = [...new Set(seqs)]
  if (unique.length === 0 || unique.some((seq) => !Number.isSafeInteger(seq) || seq < 0)) {
    throw new Error('序号必须是非负整数。')
  }
  const batchId = typeof options.batchId === 'string' && options.batchId.length > 0
    ? options.batchId
    : randomUUID()
  const opName = typeof options.op === 'string' && options.op.length > 0 ? options.op : 'delete'
  const session = liveSession(ctx, agent)
  const events = options.events ?? await readSurfaceEvents(ctx, session)
  if (options.events && !surfaceMatches(session, events)) throw new Error('上下文已变化，请重新预览。')
  const tokensBySeq = options.tokensBySeq ?? buildTokensBySeq(ctx, session)
  const targets = []
  const affected = new Set()
  for (const seq of unique) {
    if (affected.has(seq)) continue
    const plan = planDeletion(events, seq)
    if (!plan.ok) {
      if (plan.reason === 'system') throw new Error('系统提示词不是可删除的对话消息。')
      if (plan.reason === 'tombstone') {
        throw new Error('该序号是一条删除记录（墓碑），不是消息；要回到上下文请用 /ctxmgr restore。')
      }
      if (plan.reason === 'not-found') {
        if (unique.length === 1) throw new Error('该消息已不在当前模型上下文中，可能已被删除；请刷新后重试。')
        continue
      }
      throw new Error('这条消息不支持单独删除。')
    }
    const groupSeqs = plan.runs.flatMap((run) => run.seqs)
    assertUnpinned(session, groupSeqs)
    const expectedSeqs = groupSeqs.filter((member) => !affected.has(member))
    for (const member of groupSeqs) affected.add(member)
    targets.push({ seq, plan, expectedSeqs, groupSeqs })
  }
  if (targets.length === 0) throw new Error('选中的消息都已不在当前模型上下文中。')
  if (options.expectedSeqs && (options.expectedSeqs.length !== affected.size
    || options.expectedSeqs.some((seq) => !affected.has(seq)))) throw new Error('清理范围已变化；请重新预览。')

  // Items are always priced (meter when available, else the local heuristic),
  // so the reported relief never collapses to 0 when the meter is absent.
  const tokensOfSeq = new Map(itemsFromSurface(events, tokensBySeq).map((item) => [item.seq, item.tokens ?? 0]))
  const estimatedFreedTokens = [...affected].reduce((sum, seq) => sum + (tokensOfSeq.get(seq) ?? 0), 0)

  const open = openStepOf(session)
  const touchesOpenStep = open !== undefined
    && targets.some((target) => target.plan.indices.some((index) => events[index].seq >= open.startSeq))
  if (open !== undefined && !touchesOpenStep) {
    let count = 0
    const tombstoneSeqs = []
    for (const target of targets) {
      // Re-plan against the live surface because an earlier target may have
      // already removed this target as part of the same tool group.
      const current = surfaceEventsSync(session)
      const plan = planDeletion(current, target.seq)
      if (!plan.ok) continue
      tombstoneSeqs.push(...appendTombstones(session, plan.runs, open.turn, open.step, batchId))
      count += plan.count
    }
    appendBatchLedger(session, {
      batchId,
      op: opName,
      seqs: targets.map((target) => target.seq),
      tombstoneSeqs,
      count,
      estimatedFreedTokens,
      result: 'applied',
    })
    return {
      text: withBatchMarker(`已从模型上下文删除 ${count} 条消息，估算释放约 ${estimatedFreedTokens.toLocaleString('en-US')} tokens（会话日志与聊天记录仍保留）。批次 ${batchId.slice(0, 8)}，可用 /ctxmgr undo-batch ${batchId} 撤销。`, batchId),
      count,
      estimatedFreedTokens,
      batchId,
      queued: false,
    }
  }

  if (!ensureAgentListener(ctx, agent)) {
    throw new Error('当前会话没有可用的 Agent 请求作用域，无法排队删除；请重试。')
  }
  const queuedTargets = new Set(durableQueue(ctx, session)
    .filter((entry) => entry.op === 'delete' || entry.op === 'clean')
    .map((entry) => entry.targetSeq))
  let added = 0
  const enqueued = new Set()
  for (const target of targets) {
    if (queuedTargets.has(target.seq)) continue
    // Keep "clean" in the pending record so replay can record the batch with the
    // operation the user actually ran, not a generic delete.
    appendPending(session, opName === 'clean' ? 'clean' : 'delete', target.seq, batchId,
      opName === 'clean' ? { expectedSeqs: target.expectedSeqs, groupSeqs: target.groupSeqs } : undefined)
    queuedTargets.add(target.seq)
    for (const seq of target.expectedSeqs) enqueued.add(seq)
    added += 1
  }
  const queuedTokens = [...enqueued].reduce((sum, seq) => sum + (tokensOfSeq.get(seq) ?? 0), 0)
  return {
    text: added === 0
      ? '选中的目标已在删除队列中，没有重复入队。'
      : withBatchMarker(`已排队 ${added} 个目标，涉及 ${enqueued.size} 条消息，估算最多释放 ${queuedTokens.toLocaleString('en-US')} tokens。将在下一次请求前校验并尝试移除；原始日志保留。批次 ${batchId.slice(0, 8)}，生效后可用 /ctxmgr undo-batch ${batchId} 撤销。${added < targets.length ? `另有 ${targets.length - added} 个目标已排队。` : ''}`, batchId),
    count: enqueued.size,
    estimatedFreedTokens: queuedTokens,
    batchId,
    queued: true,
  }
}

/** Token-budget cleanup: plan candidates, then preview or delete them via the normal pipeline. */
async function cleanMessages(ctx, agent, targetTokens, options) {
  const session = liveSession(ctx, agent)
  if (!Number.isSafeInteger(targetTokens) || targetTokens <= 0) throw new Error('目标 token 数必须是正整数。')
  for (const value of [options?.minCandidateTokens, options?.protectRecent]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error('清理阈值和保护条数必须为非负整数。')
  }
  if (options?.strategy !== undefined && !cleanStrategies.includes(options.strategy)) throw new Error('未知清理策略。')
  // Use the same live surface as the writer; no async yield between pricing,
  // preview validation and scheduling the exact selected targets.
  const events = surfaceEventsSync(session)
  const tokensBySeq = buildTokensBySeq(ctx, session)
  const items = itemsFromSurface(events, tokensBySeq)
  const cleanPlan = planGroupedClean(events, items, {
    ...options, targetTokens, strategy: options?.strategy ?? 'space', pinnedSeqs: sessionIndex(session).pins,
  })
  const previewId = createHash('sha256').update(JSON.stringify([
    session.id, targetTokens, cleanPlan.strategy, options?.protectRecent ?? 3,
    options?.minCandidateTokens ?? 100, events.map((event) => event.seq), cleanPlan.pricing,
  ])).digest('hex').slice(0, 32)
  if (options?.dryRun === true) {
    // Preview only: nothing is deleted and no ledger entry is written, so a
    // dry run never pollutes the audit trail.
    return {
      text: `${formatCleanupPlan(cleanPlan)}${cleanPlan.count > 0 ? `\nplan:${previewId}` : ''}`,
      count: 0,
      estimatedFreedTokens: cleanPlan.estimatedFreedTokens,
      queued: false,
      dryRun: true,
    }
  }
  if (options?.expect !== undefined && options.expect !== previewId) throw new Error('预览已过期或参数已变化；请重新预览。')
  if (cleanPlan.chosen.length === 0) {
    return {
      text: '没有可清理的整组消息：剩余消息可能受保护、已锁定或低于最小候选阈值。',
      count: 0,
      estimatedFreedTokens: 0,
      queued: false,
    }
  }
  const targets = cleanPlan.groups.flatMap((group) => group.targetSeqs)
  const result = await deleteMessages(ctx, agent, targets, { op: 'clean', events, tokensBySeq, expectedSeqs: cleanPlan.seqs })
  return {
    text: `clean：目标 ${targetTokens.toLocaleString('en-US')} tokens。${result.text}`,
    count: result.count,
    estimatedFreedTokens: result.estimatedFreedTokens,
    queued: result.queued,
  }
}

function recommendMessages(ctx, agent) {
  const session = liveSession(ctx, agent)
  const events = surfaceEventsSync(session)
  const items = itemsFromSurface(events, buildTokensBySeq(ctx, session))
  const result = recommendCleanup(events, items, { pinnedSeqs: sessionIndex(session).pins })
  return { text: formatCleanupRecommendations(result) }
}

/** Queue one or more tombstones for restore at the next request. */
async function restoreMessages(ctx, agent, tombstoneSeqs, options = {}) {
  const batchId = typeof options.batchId === 'string' && options.batchId.length > 0
    ? options.batchId
    : undefined
  const unique = [...new Set(tombstoneSeqs)]
  if (unique.length === 0 || unique.some((seq) => !Number.isSafeInteger(seq) || seq < 0)) {
    throw new Error('删除记录序号必须是非负整数。')
  }
  const session = liveSession(ctx, agent)
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const accepted = []
  for (const seq of unique) {
    const tombstone = bySeq.get(seq)
    if (tombstone === undefined) {
      if (unique.length === 1) throw new Error('找不到该删除记录。')
      continue
    }
    if (!session.surface.nodes.includes(seq)) continue
    // Validate now so unsupported groups fail before queueing.
    planRestore(session, seq)
    accepted.push(seq)
  }
  if (accepted.length === 0) throw new Error('没有可恢复的删除记录（可能已经恢复）。')
  // Split the batch by what the log format allows right now. `user/message` is
  // the ONLY surface type that needs no open turn/step: the format's step event
  // types do not include `user` (H @deepseek-ai/dsh-session-format-v3-to-v4
  // src/relationships.ts:8) and its user branch (:322-326) accepts a message
  // without turn/step coordinates. So a user tombstone can be replaced in place
  // even while the Session is idle, and no step coordinates are written at all.
  // Developer tombstones, assistant copies and tool groups are validated against
  // an open turn/step when the log is loaded, so they MUST stay queued and be
  // replayed inside the next request's step. Never move developer/assistant
  // restores onto this instant path: writing them without turn/step breaks log
  // loading.
  const open = openStepOf(session)
  const instant = []
  const queued = []
  for (const seq of accepted) {
    const plan = planRestore(session, seq)
    // A compaction checkpoint is a synthetic user message owned by the official
    // compaction engine: it must be re-created together with its open
    // compaction span, so it keeps the queued path.
    const checkpoint = plan.kind === 'user' && plan.original?.data?.source?.kind === 'compact-checkpoint'
    if (plan.kind === 'user' && !checkpoint) instant.push(seq)
    else queued.push(seq)
  }
  // Pre-flight BEFORE any side effect (instant restores or pending records) so
  // a mixed batch without an agent request scope never lands half-applied.
  if (queued.length > 0 && !ensureAgentListener(ctx, agent)) {
    throw new Error('当前会话没有可用的 Agent 请求作用域，无法排队恢复；请重试。')
  }
  for (const seq of instant) {
    // The user branch of restoreOne appends `user/message` with a surface
    // replacement and reads no turn/step, so undefined coordinates are safe.
    restoreOne(session, seq, open?.turn, open?.step)
    appendBatchLedger(session, {
      batchId: batchId ?? randomUUID(),
      op: 'undo',
      seqs: [seq],
      tombstoneSeqs: [],
      count: 1,
      estimatedFreedTokens: 0,
      result: 'applied',
    })
  }
  if (queued.length === 0) {
    return {
      text: `已即时恢复 ${instant.length} 条用户消息（原位替换）：用户消息是唯一不受「回合步骤」约束的类型，所以它们已经直接回到模型上下文，无需等到下一回合。`,
      count: instant.length,
      instant: instant.length,
      queued: false,
    }
  }
  const queuedTargets = new Set(durableQueue(ctx, session)
    .filter((entry) => entry.op === 'restore')
    .map((entry) => entry.targetSeq))
  let added = 0
  for (const seq of queued) {
    if (queuedTargets.has(seq)) continue
    appendPending(session, 'restore', seq, batchId)
    queuedTargets.add(seq)
    added += 1
  }
  if (instant.length > 0) {
    // Mixed batch: report the two halves separately. The instant half already
    // landed above, so it must never be described as "已在队列中".
    const instantNote = `已即时恢复 ${instant.length} 条用户消息（原位替换）；`
    const queueNote = added > 0
      ? `其余 ${queued.length} 条已加入恢复队列，下一回合生效（助手/工具/开发者消息须写在回合步骤内）。${added < queued.length ? `其中 ${queued.length - added} 条此前已排队，不重复入队。` : ''}`
      : `其余 ${queued.length} 条此前已排队（未重复入队），下一回合生效（助手/工具/开发者消息须写在回合步骤内）。`
    return {
      text: `${instantNote}${queueNote}`,
      count: instant.length + added,
      instant: instant.length,
      queued: true,
    }
  }
  return {
    text: added === 0
      ? '选中的删除记录已在恢复队列中，将在下一次请求开始时恢复。说明：DSH 要求恢复记录写在回合步骤内，当前会话没有可安全写入的步骤（会话空闲，或目标含进行中的步骤），所以恢复在下一回合开始时生效；弹窗「已删除」行与转录「已移出」卡的恢复按钮现在就会显示「已排队」，生效后原文回到模型上下文（助手消息追加为末尾副本）。'
      : `已加入恢复队列：${added} 条删除记录将在下一次请求开始时恢复到模型上下文。说明：DSH 要求恢复记录写在回合步骤内，当前会话没有可安全写入的步骤（会话空闲，或目标含进行中的步骤），所以恢复在下一回合开始时生效；弹窗「已删除」行与转录「已移出」卡的恢复按钮现在就会显示「已排队」，生效后原文回到模型上下文（助手消息追加为末尾副本）。`,
    count: added,
    instant: 0,
    queued: true,
  }
}

/** List current conversation turns as text. */
async function listTurns(ctx, agent) {
  const session = liveSession(ctx, agent)
  const events = await readSurfaceEvents(ctx, session)
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const open = openStepOf(session)
  const openTurnNum = openTurnNumOf(session)
  const tokensBySeq = buildTokensBySeq(ctx, session)
  const items = itemsFromSurface(events, tokensBySeq)
  const turns = addTurnTokens(
    turnsFromSurface(events, bySeq).map((turn) => ({
      ...turn,
      inProgress: openTurnNum !== undefined && turn.turn === openTurnNum,
    })),
    items,
  )
  return { text: formatTurns(turns), turns }
}

/** Delete whole conversation turns now when safe, otherwise queue them durably. */
async function deleteTurns(ctx, agent, turnNums, options = {}) {
  const unique = [...new Set(turnNums)]
  if (unique.length === 0 || unique.some((num) => !Number.isSafeInteger(num) || num < 0)) {
    throw new Error('轮号必须是非负整数（list-turns 查看）。')
  }
  const session = liveSession(ctx, agent)
  const events = await readSurfaceEvents(ctx, session)
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const open = openStepOf(session)
  const tokensBySeq = buildTokensBySeq(ctx, session)
  const batchId = typeof options.batchId === 'string' && options.batchId.length > 0
    ? options.batchId
    : randomUUID()
  const items = itemsFromSurface(events, tokensBySeq)
  // Attribute each item's tokens to its turn (same rule as turn grouping).
  const tokensByTurn = new Map()
  for (const item of items) {
    tokensByTurn.set(item.turn, (tokensByTurn.get(item.turn) ?? 0) + (item.tokens ?? 0))
  }
  const all = turnsFromSurface(events, bySeq).map((turn) => ({
    ...turn,
    tokens: tokensByTurn.get(turn.turn) ?? 0,
  }))
  const targets = []
  for (const num of unique) {
    const turn = all.find((entry) => entry.turn === num)
    if (turn === undefined) {
      if (unique.length === 1) throw new Error('该轮已不在当前上下文中（可能已删除）；list-turns 查看现有轮。')
      continue
    }
    targets.push(turn)
  }
  if (targets.length === 0) throw new Error('选中的轮都已不在当前上下文中。')
  assertTurnTargetsUnpinned(session, events, targets.flatMap((turn) => turn.seqs))

  const estimatedFreedTokens = targets.reduce((total, turn) => total + (turn.tokens ?? 0), 0)

  const touchesOpen = open !== undefined
    && targets.some((turn) => turn.seqs.some((seq) => seq >= open.startSeq))
  if (open !== undefined && !touchesOpen) {
    let turns = 0
    let messages = 0
    const tombstoneSeqs = []
    for (const turn of targets) {
      const done = deleteTurnNow(session, turn.turn, open.turn, open.step, batchId)
      if (done !== null) {
        turns += 1
        messages += done.count
        tombstoneSeqs.push(...done.tombstoneSeqs)
      }
    }
    appendBatchLedger(session, {
      batchId,
      op: 'delete-turn',
      seqs: targets.map((turn) => turn.turn),
      tombstoneSeqs,
      count: messages,
      estimatedFreedTokens,
      result: 'applied',
    })
    return {
      text: withBatchMarker(`已从模型上下文删除 ${turns} 轮对话（共 ${messages} 条消息，估算释放约 ${estimatedFreedTokens.toLocaleString('en-US')} tokens；会话日志与聊天记录仍保留）。批次 ${batchId.slice(0, 8)}，可用 /ctxmgr undo-batch ${batchId} 撤销。`, batchId),
      turns,
      messages,
      estimatedFreedTokens,
      batchId,
      queued: false,
    }
  }

  const queued = new Set(durableQueue(ctx, session)
    .filter((entry) => entry.op === 'delete-turn')
    .map((entry) => entry.targetSeq))
  if (!ensureAgentListener(ctx, agent)) {
    throw new Error('当前会话没有可用的 Agent 请求作用域，无法排队删除；请重试。')
  }
  let added = 0
  for (const turn of targets) {
    if (queued.has(turn.turn)) continue
    appendPending(session, 'delete-turn', turn.turn, batchId)
    queued.add(turn.turn)
    added += 1
  }
  return {
    text: added === 0
      ? '选中的轮已在删除队列中，将在下一次请求开始时生效。说明：DSH 要求删除记录写在回合步骤内，当前会话没有可安全写入的步骤（会话空闲，或目标含进行中的步骤），所以删除记录在下一回合开始时写入；弹窗「待生效」区与转录「已排队」卡现在就能看到，写入后即成为可恢复记录。'
      : withBatchMarker(`已加入删除队列：${added} 轮对话将在下一次请求开始时从模型上下文移除，估算释放约 ${estimatedFreedTokens.toLocaleString('en-US')} tokens（会话日志与聊天记录仍保留）。说明：DSH 要求删除记录写在回合步骤内，当前会话没有可安全写入的步骤（会话空闲，或目标含进行中的步骤），所以删除记录在下一回合开始时写入；弹窗「待生效」区与转录「已排队」卡现在就能看到，写入后即成为可恢复记录。`, batchId),
    turns: added,
    estimatedFreedTokens,
    batchId,
    queued: true,
  }
}

/**
 * Delete every remaining content node of one conversation turn, grouping the
 * nodes through the same planner used for single-message deletion so each
 * tombstone keeps its own restore semantics (user in place, assistant groups
 * and text at the tail). Tombstones already on the surface stay untouched.
 * @returns the number of messages removed, or null when none remain.
 */
function deleteTurnNow(session, turnNum, curTurn, curStep, batchId = undefined, options = {}) {
  const bySeq = new Map(session.snapshotEvents().map((event) => [event.seq, event]))
  const events = surfaceEventsSync(session)
  const turn = turnsFromSurface(events, bySeq)
    .find((entry) => entry.turn === turnNum)
  if (turn === undefined || turn.seqs.length === 0) return null
  if (options.skipPinned !== true) assertTurnTargetsUnpinned(session, events, turn.seqs)
  const pins = sessionIndex(session).pins
  const planned = new Set()
  const tombstoneSeqs = []
  const skippedPinned = new Set()
  let count = 0
  for (const seq of turn.seqs) {
    if (planned.has(seq)) continue
    // Re-plan against the live surface: an earlier group may already have
    // absorbed this target, and each append invalidates stale ranges.
    const current = surfaceEventsSync(session)
    const plan = planDeletion(current, seq)
    if (!plan.ok) continue
    const groupSeqs = plan.runs.flatMap((run) => run.seqs)
    if (options.skipPinned === true && groupSeqs.some((member) => pins.has(member))) {
      for (const member of groupSeqs) planned.add(member)
      for (const member of groupSeqs) if (pins.has(member)) skippedPinned.add(member)
      continue
    }
    tombstoneSeqs.push(...appendTombstones(session, plan.runs, curTurn, curStep, batchId))
    for (const index of plan.indices) planned.add(current[index].seq)
    count += plan.count
  }
  // Return a non-null result when groups were skipped due to pins so the caller
  // can report "all skipped because locked" distinctly from "no content left".
  return { count, tombstoneSeqs, skippedPinned: [...skippedPinned].sort((a, b) => a - b) }
}

/** Per-plugin-instance agent listener registries, keyed by plugin ctx. */
const listenerRegistries = new WeakMap()

/** The listener registry owned by one plugin ctx. */
function listenerRegistry(ctx) {
  let registry = listenerRegistries.get(ctx)
  if (registry === undefined) {
    registry = new Map()
    listenerRegistries.set(ctx, registry)
  }
  return registry
}

/**
 * Replay every durable pending delete/restore for one Agent's Session inside
 * the request's open step, then acknowledge each record so it never replays
 * again. Replayed operations whose target already vanished are acked as
 * skipped; genuine failures are acked with the reason.
 */
function applyQueuedOperations(ctx, agent, turn, step) {
  const session = ctx.sessions.get(agent.id)
  if (session === undefined) return
  const queue = durableQueue(ctx, session)
  if (queue.length === 0) return
  // Price the current surface once, so a replayed entry records the relief it
  // actually produced instead of a zero placeholder.
  const pricedItems = itemsFromSurface(surfaceEventsSync(session), buildTokensBySeq(ctx, session))
  const tokensOfSeq = new Map(pricedItems.map((item) => [item.seq, item.tokens ?? 0]))
  const tokensByTurn = new Map()
  for (const item of pricedItems) {
    tokensByTurn.set(item.turn, (tokensByTurn.get(item.turn) ?? 0) + (item.tokens ?? 0))
  }
  const freedOfPlan = (plan) => plan.runs.reduce((sum, run) => sum
    + run.seqs.reduce((inner, seq) => inner + (tokensOfSeq.get(seq) ?? 0), 0), 0)
  const pinSet = () => sessionIndex(session).pins
  const pinMessage = (blockedSeq) => `目标组含已锁定消息 #${blockedSeq}，已跳过该目标以保护锁定（其余目标照常执行；如需删除请先 /ctxmgr unpin）`
  for (const entry of queue) {
    try {
      if (entry.op === 'delete' || entry.op === 'clean') {
        // Replay records the batch under the operation the user actually ran;
        // a queued budget clean must not read as a plain delete afterwards.
        const ledgerOp = entry.op === 'clean' ? 'clean' : 'delete'
        const plan = planDeletion(surfaceEventsSync(session), entry.targetSeq)
        const affected = plan.ok ? plan.runs.flatMap((run) => run.seqs) : []
        if (plan.ok && affected.some((seq) => pinSet().has(seq))) {
          const blocked = affected.find((seq) => pinSet().has(seq))
          const detail = pinMessage(blocked)
          appendAck(session, entry.recordSeq, 'skipped', detail)
          appendBatchLedger(session, {
            batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
            op: ledgerOp,
            seqs: [entry.targetSeq],
            tombstoneSeqs: [],
            estimatedFreedTokens: 0,
            result: 'skipped',
            reason: detail,
          })
          continue
        }
        // Group stability check: a target's remaining closure may be a subset of
        // its expected members (an earlier target in the same batch or a manual
        // edit already removed part of it). Only refuse when a NEW unaccounted
        // message joined the group or the expected group context vanished.
        // Note: legacy pre-2.2 clean records only stored `expectedSeqs` (a diff of
        // newly added members per target, not the full closure) and never
        // validated it on replay; keep their historical behavior rather than
        // misclassifying members already covered by a sibling target as new.
        const expected = Array.isArray(entry.groupSeqs) ? entry.groupSeqs
          : Array.isArray(entry.expectedSeqs) && entry.op !== 'clean' ? entry.expectedSeqs : undefined
        const unexpected = expected !== undefined ? affected.filter((seq) => !expected.includes(seq)) : []
        if (plan.ok && entry.op !== 'clean' && entry.expectedSeqs
          && (entry.expectedSeqs.length !== affected.length
            || entry.expectedSeqs.some((seq, index) => seq !== affected[index]))) {
          appendAck(session, entry.recordSeq, 'skipped', '清理组已经变化，请重新预览。')
          continue
        }
        if (plan.ok && entry.op === 'clean' && expected !== undefined && unexpected.length > 0) {
          appendAck(session, entry.recordSeq, 'skipped', '清理组已并入新消息，请重新预览。')
          continue
        }
        if (!plan.ok) {
          appendAck(session, entry.recordSeq, 'skipped', `target #${entry.targetSeq} ${plan.reason}`)
          appendBatchLedger(session, {
            batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
            op: ledgerOp,
            seqs: [entry.targetSeq],
            tombstoneSeqs: [],
            estimatedFreedTokens: 0,
            result: 'skipped',
            reason: `target #${entry.targetSeq} ${plan.reason}`,
          })
          continue
        }
        const tombstoneSeqs = appendTombstones(session, plan.runs, turn, step, entry.batchId)
        appendAck(session, entry.recordSeq, 'applied')
        appendBatchLedger(session, {
          batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
          op: ledgerOp,
          seqs: [entry.targetSeq],
          tombstoneSeqs,
          count: plan.count,
          estimatedFreedTokens: freedOfPlan(plan),
          result: 'applied',
        })
      } else if (entry.op === 'delete-turn') {
        const done = deleteTurnNow(session, entry.targetSeq, turn, step, entry.batchId, { skipPinned: true })
        const skippedNote = done !== null && Array.isArray(done.skippedPinned) && done.skippedPinned.length > 0
          ? `；已跳过含锁定消息 #${done.skippedPinned.join('、#')} 的组，如需删除请先解锁`
          : ''
        if (done === null || done.tombstoneSeqs.length === 0) {
          const detail = skippedNote.length > 0
            ? `turn #${entry.targetSeq} 剩余组均含已锁定消息，本轮未删除任何内容${skippedNote}`
            : `turn #${entry.targetSeq} has no remaining content`
          appendAck(session, entry.recordSeq, 'skipped', detail)
          appendBatchLedger(session, {
            batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
            op: 'delete-turn',
            seqs: [entry.targetSeq],
            tombstoneSeqs: [],
            estimatedFreedTokens: 0,
            result: 'skipped',
            reason: detail,
          })
        } else {
          appendAck(session, entry.recordSeq, 'applied', skippedNote.length > 0 ? `部分生效${skippedNote}` : undefined)
          appendBatchLedger(session, {
            batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
            op: 'delete-turn',
            seqs: [entry.targetSeq],
            tombstoneSeqs: done.tombstoneSeqs,
            count: done.count,
            estimatedFreedTokens: tokensByTurn.get(entry.targetSeq) ?? 0,
            result: 'applied',
            ...skippedNote.length > 0 ? { reason: skippedNote.replace(/^；/, '') } : {},
          })
        }
      } else if (entry.op === 'lighten') {
        try {
          applyLighten(session, entry.targetSeq, entry.mode, entry.batchId ?? `pending-${entry.recordSeq}`)
          appendAck(session, entry.recordSeq, 'applied')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const skip = message.includes('已锁定') || IDEMPOTENT_MARKERS.some((m) => message.includes(m))
          if (!skip) throw error
          appendAck(session, entry.recordSeq, 'skipped', message)
          appendBatchLedger(session, {
            batchId: entry.batchId ?? `pending-${entry.recordSeq}`,
            op: 'lighten',
            seqs: [entry.targetSeq],
            tombstoneSeqs: [],
            estimatedFreedTokens: 0,
            result: 'skipped',
            reason: message,
          })
        }
      } else {
        restoreOne(session, entry.targetSeq, turn, step)
        appendAck(session, entry.recordSeq, 'applied')
        // Close the undo ledger entry once the restore actually landed, so the
        // audit trail does not stay stuck at "queued".
        if (typeof entry.batchId === 'string') {
          appendBatchLedger(session, {
            batchId: entry.batchId,
            op: 'undo',
            seqs: [entry.targetSeq],
            tombstoneSeqs: [],
            count: 1,
            estimatedFreedTokens: 0,
            result: 'applied',
          })
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const lockRefusal = message.includes('已锁定')
      const result = lockRefusal || IDEMPOTENT_MARKERS.some((marker) => message.includes(marker)) ? 'skipped' : 'failed'
      appendAck(session, entry.recordSeq, result, message)
      if (result === 'failed') {
        ctx.logger?.warn?.(`context-manager: queued ${entry.op} ${entry.targetSeq} failed: ${message}`)
      }
    }
  }
  // Refresh the incremental cache with the acks just appended.
  durableQueue(ctx, session)
}

/**
 * Register one Agent-scoped `agent/request` listener for queued operations.
 * The request hook runs after `step/start` and before request derivation.
 * @returns whether the listener is available.
 */
function ensureAgentListener(ctx, agent) {
  if (agent === undefined || agent === null || typeof agent.id !== 'string') return false
  const agentListeners = listenerRegistry(ctx)
  const id = agent.id
  if (agentListeners.has(id)) return true
  const liveAgent = ctx.agents.get(id) ?? agent
  const owner = liveAgent.ctx ?? agent.ctx
  if (owner === undefined || owner === null || typeof owner.on !== 'function') return false
  const stop = owner.on('agent/request', (payload, next) => {
    if (payload === undefined || payload.agent === undefined || payload.agent.id !== id) return next()
    applyQueuedOperations(ctx, liveAgent, payload.turn, payload.step)
    // Runs after queued restores (so a just-restored result is pinned first)
    // and before the request is derived, inside the open step.
    const activeSession = ctx.sessions.get(id)
    if (activeSession !== undefined) autoPrunePass(ctx, liveAgent, activeSession, payload.turn, payload.step)
    return next()
  })
  const disposeOwnerEffect = typeof owner.effect === 'function'
    ? owner.effect(() => () => {
      stop()
      agentListeners.delete(id)
    }, 'context-manager: queued operations')
    : () => {
      stop()
      agentListeners.delete(id)
    }
  agentListeners.set(id, { stop, disposeOwnerEffect })
  return true
}

/** Parse `/ctxmgr` input into an operation. */
function parseCommand(rawInput) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : ''
  if (text.length === 0) return { op: 'list' }
  const parts = text.split(/\s+/)
  const head = parts[0].toLowerCase()
  if (head === 'list' || head === 'ls') return { op: 'list' }
  if (head === 'turns' || head === 'list-turns' || head === 'ls-turns') return { op: 'list-turns' }
  if (head === 'ui-status' || head === 'uistatus') {
    return parts.length === 1 ? { op: 'ui-status' } : { op: 'invalid', reason: 'ui-status 不接受参数。' }
  }
  if (head === 'auto') {
    const rest = text.slice(head.length).trim()
    const lower = rest.toLowerCase()
    if (lower === '' || lower === 'status') return { op: 'auto-status' }
    if (lower === 'brief') return { op: 'auto-brief' }
    if (lower === 'preview' || lower === 'dry-run' || lower === 'dryrun') return { op: 'auto-preview' }
    if (lower === 'on' || lower === 'enable') return { op: 'auto-on' }
    if (lower === 'off' || lower === 'disable') return { op: 'auto-off' }
    if (lower === 'toggle') return { op: 'auto-toggle' }
    if (lower === 'follow' || lower === 'default' || lower === 'reset') return { op: 'auto-follow' }
    if (lower === 'undo' || lower === 'restore') return { op: 'auto-undo' }
    const turnsMatch = /^turns\s+(.+)$/.exec(rest)
    if (turnsMatch !== null) {
      const arg = turnsMatch[1].trim().toLowerCase()
      if (arg === 'default' || arg === 'follow' || arg === 'reset') return { op: 'auto-turns', turns: null }
      if (!/^\d+$/.test(arg)) return { op: 'invalid', reason: 'auto turns 需要 0..50 的整数，或 default 恢复默认。' }
      const turns = Number(arg)
      if (!isValidKeepRecentTurns(turns)) return { op: 'invalid', reason: 'auto turns 的保留轮数需在 0..50 之间。' }
      return { op: 'auto-turns', turns }
    }
    return { op: 'invalid', reason: `auto 不认识的子命令 “${parts[1] ?? ''}”。可用：status | preview | on | off | follow | turns <0-50|default> | undo。` }
  }
  if (head === 'clean') {
    const rest = text.slice(head.length).trim()
    if (rest.length === 0) return { op: 'invalid', reason: '缺少要释放的 token 预算。' }
    const values = rest.split(/\s+/)
    if (!/^\d+$/.test(values[0])) return { op: 'invalid', reason: '目标 token 数必须是正整数。' }
    const parsed = { op: 'clean', targetTokens: Number(values[0]), dryRun: false }
    for (let index = 1; index < values.length; index += 1) {
      const flag = values[index].toLowerCase()
      if (flag === '--strategy' || flag === '--expect') {
        const next = values[++index]
        const isStrategy = flag === '--strategy'
        if (isStrategy ? !cleanStrategies.includes(next) : !/^[a-f0-9]{32}$/.test(next ?? '')) {
          return { op: 'invalid', reason: isStrategy ? '--strategy 需要 space、balanced 或 cache。' : '--expect 需要预览返回的计划编号。' }
        }
        parsed[isStrategy ? 'strategy' : 'expect'] = next
        continue
      }
      if (flag === '--dry-run' || flag === '--dryrun' || flag === '-d' || flag === 'dryrun' || flag === '预览') {
        parsed.dryRun = true
        continue
      }
      if (flag === '--min' || flag === '--min-candidates' || flag === '--mincandidates') {
        const next = values[index + 1]
        if (next === undefined || !/^\d+$/.test(next)) {
          return { op: 'invalid', reason: '--min 需要一个非负整数（候选的最小估算 tokens）。' }
        }
        parsed.minCandidateTokens = Number(next)
        index += 1
        continue
      }
      if (flag === '--protect' || flag === '--protect-recent' || flag === '--protectrecent') {
        const next = values[index + 1]
        if (next === undefined || !/^\d+$/.test(next)) {
          return { op: 'invalid', reason: '--protect 需要一个非负整数（保护最近几条）。' }
        }
        parsed.protectRecent = Number(next)
        index += 1
        continue
      }
      return {
        op: 'invalid',
        reason: `clean 不认识的选项 “${values[index]}”。可用：--dry-run / --min <n> / --protect <n>。`,
      }
    }
    return parsed
  }
  if (head === 'pins' || head === 'recommend') {
    return parts.length === 1 ? { op: head } : { op: 'invalid', reason: `${head} 不接受参数。` }
  }
  if (head === 'pin' || head === 'unpin') {
    const values = text.slice(head.length).trim().split(/[\s,]+/).filter(Boolean)
    if (!values.length || values.some((value) => !/^\d+$/.test(value))) return { op: 'invalid', reason: `${head} 需要消息序号。` }
    return { op: head, seqs: values.map(Number) }
  }
  if (head === 'lighten') {
    const [, seq, mode = 'metadata'] = parts
    if (parts.length > 3 || !/^\d+$/.test(seq ?? '') || !lightenModes.includes(mode)) {
      return { op: 'invalid', reason: '用法：lighten <序号> [metadata|head|edges]。' }
    }
    return { op: head, seq: Number(seq), mode }
  }
  if (head === 'compact') {
    const rest = text.slice(head.length).trim()
    const values = rest.length === 0 ? [] : rest.split(/[,\s]+/).filter(Boolean)
    if (values.length !== 2) return { op: 'invalid', reason: 'compact 需要两个序号：起始与结束（按表面位置）。' }
    if (values.some((value) => !/^\d+$/.test(value))) return { op: 'invalid', reason: 'compact 的两个序号必须是数字。' }
    return { op: 'compact', start: Number(values[0]), end: Number(values[1]) }
  }
  if (head === 'batches' || head === 'ledger' || head === 'audit') return { op: 'batches' }
  if (head === 'undo-batch' || head === 'undobatch' || head === 'undo-last' || head === 'undolast') {
    const rest = text.slice(head.length).trim()
    return rest.length === 0 ? { op: 'undo-batch' } : { op: 'undo-batch', batchId: rest }
  }
  const deleteTurn = head === 'deleteturn' || head === 'delturn' || head === 'dt'
  if (head === 'delete' || head === 'rm' || head === 'restore' || head === 'undo' || deleteTurn) {
    const rest = text.slice(head.length).trim()
    const values = rest.length === 0 ? [] : rest.split(/[,\s]+/).filter(Boolean)
    if (values.length === 0) return { op: 'invalid', reason: deleteTurn ? '缺少要删除的轮号。' : '缺少要处理的序号。' }
    if (values.some((value) => !/^\d+$/.test(value))) return { op: 'invalid', reason: '轮号/序号必须是数字，多个用逗号分隔。' }
    return {
      op: deleteTurn ? 'delete-turns' : head === 'restore' || head === 'undo' ? 'restore' : 'delete',
      seqs: values.map(Number),
    }
  }
  return { op: 'invalid', reason: `未知子命令 “${parts[0]}”。` }
}

export function apply(ctx, config) {
  let syncTranscript
  const refreshConfig = () => {
    const plain = plainConfigOf(config)
    autoConfigs.set(ctx, autoPruneConfig(plain, ctx.logger))
    syncTranscript = syncTranscriptEnabled(plain, ctx.logger)
  }
  refreshConfig()
  const stampSessionSettings = (session) => {
    if (session === undefined || session === null || typeof session.id !== 'string') return
    try {
      ensureSettingsRecord(ctx, session, syncTranscript)
    } catch (error) {
      ctx.logger?.warn?.(`context-manager: 无法写入转录同步设置记录：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  for (const liveAgent of ctx.agents.list()) ensureAgentListener(ctx, liveAgent)
  // Publish the switch into every live Session's log so the client half can follow
  // it without a config channel; a Session receives one record per value only.
  ctx.effect(() => {
    for (const liveSession of ctx.sessions.list()) stampSessionSettings(liveSession)
    return () => {}
  }, 'context-manager: transcript sync settings')
  const stopConfig = ctx.on('loader/volatile-update', () => {
    refreshConfig()
    for (const liveSession of ctx.sessions.list()) stampSessionSettings(liveSession)
  })
  const stopCreated = ctx.on('agent/created', (payload) => {
    if (payload === undefined) return
    ensureAgentListener(ctx, payload.agent)
    const createdSession = payload.session ?? (payload.agent !== undefined && payload.agent !== null
      && typeof payload.agent.id === 'string'
      ? ctx.sessions.get(payload.agent.id)
      : undefined)
    stampSessionSettings(createdSession)
  })

  /**
   * Shared command body executed by both the `/ctxmgr` slash command and the
   * panel's direct HTTP API (`POST /api/ctxmgr.panel`).
   *
   * Calling this directly from the panel never passes through
   * `ctx.commands.execute`, so read-only queries and panel actions never append
   * `command/run` / `command/done` lifecycle records (which the chat renders as
   * command cards on every tab).
   */
  const executeRaw = async (agent, rawInput) => {
      try {
        const parsed = parseCommand(rawInput)
        if (typeof parsed.op === 'string' && parsed.op.startsWith('auto-')) {
          return runAutoSubcommand(ctx, agent, parsed)
        }
        if (parsed.op === 'ui-status') {
          const info = uiStatusInfo(ctx, liveSession(ctx, agent))
          return { kind: 'success', text: JSON.stringify(info), data: info }
        }
        if (parsed.op === 'list') {
          const result = await listMessages(ctx, agent)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'list-turns') {
          const result = await listTurns(ctx, agent)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'delete') {
          const result = await deleteMessages(ctx, agent, parsed.seqs)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'delete-turns') {
          const result = await deleteTurns(ctx, agent, parsed.seqs)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'clean') {
          const result = await cleanMessages(ctx, agent, parsed.targetTokens, {
            dryRun: parsed.dryRun === true,
            minCandidateTokens: parsed.minCandidateTokens,
            protectRecent: parsed.protectRecent,
            strategy: parsed.strategy,
            expect: parsed.expect,
          })
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'recommend') return { kind: 'success', ...recommendMessages(ctx, agent) }
        if (parsed.op === 'pins' || parsed.op === 'pin' || parsed.op === 'unpin') {
          const result = pinMessages(ctx, agent, parsed.seqs, parsed.op === 'pins' ? undefined : parsed.op === 'pin')
          if (parsed.op === 'pins') {
            const seqs = result.text.match(/\npins:((?:\d+(?:,\d+)*)?)$/m)?.[1]
            return { kind: 'success', text: result.text, seqs: seqs === undefined || seqs === '' ? [] : seqs.split(',').map(Number) }
          }
          return { kind: 'success', ...result }
        }
        if (parsed.op === 'lighten') return { kind: 'success', ...lightenMessage(ctx, agent, parsed.seq, parsed.mode) }
        if (parsed.op === 'compact') {
          const result = await compactSelection(ctx, agent, parsed.start, parsed.end)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'batches') {
          const result = await listBatches(ctx, agent)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'undo-batch') {
          const result = await undoBatch(ctx, agent, parsed.batchId)
          return { kind: 'success', text: result.text }
        }
        if (parsed.op === 'restore') {
          const result = await restoreMessages(ctx, agent, parsed.seqs)
          return { kind: 'success', text: result.text }
        }
        return { kind: 'error', text: `${parsed.reason} 用法：/ctxmgr list | /ctxmgr turns | /ctxmgr delete <序号,...> | /ctxmgr deleteturn <轮号,...> | /ctxmgr clean <目标tokens> [--dry-run] [--min n] [--protect n] | /ctxmgr compact <起序号> <止序号> | /ctxmgr batches | /ctxmgr undo-batch [batchId] | /ctxmgr restore <删除记录序号,...> | /ctxmgr auto [status|preview|on|off|undo]` }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
  }

  // Direct panel API: authenticated by the Host connection layer, writes no
  // command/run or command/done lifecycle events into the session log.
  // Bind through ctx.inject so registration waits for the connection provider
  // fiber to become active even if this plugin starts earlier.
  const PANEL_API_PATH = '/api/ctxmgr.panel'
  const registerPanelRoute = (scope) => {
    const connection = scope?.connection ?? (typeof ctx.get === 'function' ? ctx.get('connection') : undefined)
    if (connection === undefined || connection.fetch === undefined || typeof connection.fetch.register !== 'function') {
      ctx.logger?.warn?.('context-manager: connection.fetch.register unavailable; panel uses slash-command fallback for writes and local state for reads')
      return
    }
    scope?.effect?.(() => connection.fetch.register({
      path: PANEL_API_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const jsonHeaders = { 'content-type': 'application/json', 'cache-control': 'no-store' }
        try {
          const contentLength = Number(request.headers.get('content-length') ?? '0')
          if (Number.isFinite(contentLength) && contentLength > 65536) {
            return new Response(JSON.stringify({ kind: 'error', text: 'Request body too large.' }), { status: 413, headers: jsonHeaders })
          }
          const body = await request.json()
          const sessionId = body !== null && typeof body === 'object' ? body.sessionId : undefined
          const line = body !== null && typeof body === 'object' ? body.line : undefined
          if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128
            || typeof line !== 'string' || line.length === 0 || line.length > 4096) {
            return new Response(JSON.stringify({ kind: 'error', text: 'Invalid panel request.' }), { status: 400, headers: jsonHeaders })
          }
          if (ctx.sessions.get(sessionId) === undefined) {
            return new Response(JSON.stringify({ kind: 'error', text: '当前会话未处于运行状态。' }), { status: 404, headers: jsonHeaders })
          }
          const agent = ctx.agents.get(sessionId) ?? { id: sessionId }
          const result = await executeRaw(agent, line.replace(/^\s*(?:\/ctxmgr\b)?\s*/, ''))
          return new Response(JSON.stringify(result), { status: 200, headers: jsonHeaders })
        } catch (error) {
          return new Response(JSON.stringify({ kind: 'error', text: error instanceof Error ? error.message : String(error) }), { status: 400, headers: jsonHeaders })
        }
      },
    }), 'context-manager: panel direct API')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['connection'], registerPanelRoute)
  else registerPanelRoute(ctx)

  const command = ctx.commands.register({
    name: 'ctxmgr',
    description: '列出、批量删除或恢复当前会话中的单条消息，并按轮删除整轮对话，支持按 token 预算自动清理、可选的后台自动清理旧工具结果（仅移出/恢复/占位模型上下文，保留原始日志）。',
    input: { hint: 'list | turns | delete <序号,...> | deleteturn <轮号,...> | clean <目标tokens> [--dry-run] [--strategy space|balanced|cache] | recommend | pin <序号,...> | unpin <序号,...> | pins | lighten <序号> [metadata|head|edges] | compact <起序号> <止序号> | batches | undo-batch [batchId] | restore <记录序号,...> | auto [status|preview|on|off|follow|turns <0-50|default>|undo] | ui-status' },
    recordInput: false,
    async handler(invocation) {
      return executeRaw(invocation.agent, invocation.rawInput)
    },
  })

  // DSH's command registry is flat (one registered name per slash entry, no
  // subcommand autocomplete), so the auto-prune actions also get their own
  // top-level shortcuts that show up directly in the `/` menu.
  const autoAlias = (name, description, buildParsed) => ctx.commands.register({
    name,
    description,
    recordInput: false,
    async handler(invocation) {
      const parsed = buildParsed(invocation.rawInput)
      if (parsed.op === 'invalid') return { kind: 'error', text: parsed.reason }
      return runAutoSubcommand(ctx, invocation.agent, parsed)
    },
  })
  const autoCommands = [
    autoAlias('autoprune', '自动清理旧工具结果：查看状态，或带参数 status | preview | on | off | undo（默认 status）', (raw) => {
      const rest = typeof raw === 'string' ? raw.trim() : ''
      return parseCommand(rest.length > 0 ? `auto ${rest}` : 'auto')
    }),
    autoAlias('autoprune_on', '开启本会话的自动清理：旧工具结果内容换成可恢复占位符', () => ({ op: 'auto-on' })),
    autoAlias('autoprune_off', '关闭本会话的自动清理（已清理的占位符保持原样，可用 /autoprune_undo 恢复）', () => ({ op: 'auto-off' })),
    autoAlias('autoprune_preview', '预览下一轮自动清理会处理哪些旧工具结果（不改动任何内容）', () => ({ op: 'auto-preview' })),
    autoAlias('autoprune_undo', '恢复最近一批被自动清理的工具结果', () => ({ op: 'auto-undo' })),
  ]

  const tool = ctx.tools.register({
    name: 'context_manager',
    description: 'Manage model context in the current live session. Use only when explicitly requested. list/list-turns inspect context; recommend gives read-only rule-based suggestions; clean plans tool/assistant groups under a token budget (dryRun previews, optional expect checks preview id; user/context/recent/locked messages are protected). pin/unpin/pins manage per-session message locks. lighten replaces one plain-text tool result in place with a recoverable placeholder. delete removes associated tool groups; delete-turns removes whole turns; compact summarizes only the selected span. restore and undo-batch recover retained content where supported. Operations may queue until the next request. Raw logs are retained; token and prefix-impact figures are estimates, not billing predictions.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'list-turns', 'delete', 'delete-turns', 'clean', 'compact', 'batches', 'undo-batch', 'restore', 'recommend', 'pins', 'pin', 'unpin', 'lighten'],
          description: 'list messages, list conversation turns, delete message seqs, delete whole turns by turn number, clean by token budget, list the batch audit ledger, undo a batch, or restore tombstone seqs.',
        },
        seq: {
          type: 'integer',
          description: 'One message seq for delete (legacy single-target form).',
        },
        seqs: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Message seqs for delete, turn numbers for delete-turns, or tombstone seqs for restore (from list/turns output).',
        },
        targetTokens: {
          type: 'integer',
          description: 'For clean: the token budget (target number of tokens to free).',
        },
        minCandidateTokens: {
          type: 'integer',
           description: 'For clean: minimum estimated tokens for a candidate group (default 100).',
        },
        protectRecent: {
          type: 'integer',
          description: 'For clean: optional number of most recent messages to protect (default 3).',
        },
        dryRun: {
          type: 'boolean',
          description: 'For clean: preview only — lists the seqs and estimated tokens a confirmed clean would remove, deletes nothing and writes no ledger entry.',
        },
        strategy: { type: 'string', enum: cleanStrategies, description: 'For clean: prioritize space (default), balance, or prefer tail groups for prefix preservation.' },
        expect: { type: 'string', description: 'For clean: optional preview id; rejects a changed plan.' },
        mode: { type: 'string', enum: lightenModes, description: 'For lighten: metadata only (default), head excerpt, or head/tail excerpts.' },
        batchId: {
          type: 'string',
          description: 'For undo-batch: optional batch id (or unambiguous prefix) from the ledger; omit to undo the most recent applied batch.',
        },
        start: {
          type: 'integer',
          description: 'For compact: first surface seq of the span to compact (inclusive, from list).',
        },
        end: {
          type: 'integer',
          description: 'For compact: last surface seq of the span to compact (inclusive, from list); both edges must be tool-pairing balanced.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'Whether the operation succeeded.' },
          text: { type: 'string', description: 'Human-readable result or message list.' },
        },
        required: ['ok', 'text'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: typeof value?.text === 'string' ? value.text : '' }]
      },
    },
    async execute(args, exec) {
      const action = args?.action
      const list = Array.isArray(args?.seqs)
        ? args.seqs
        : Number.isSafeInteger(args?.seq) ? [args.seq] : []
      if (action === 'list') {
        const result = await listMessages(ctx, exec.agent)
        return { ok: true, text: result.text }
      }
      if (action === 'list-turns') {
        const result = await listTurns(ctx, exec.agent)
        return { ok: true, text: result.text }
      }
      if (action === 'delete') {
        if (list.length === 0) throw new Error('delete 需要 list 返回的整数 seq 或 seqs。')
        const result = await deleteMessages(ctx, exec.agent, list)
        return { ok: true, text: result.text }
      }
      if (action === 'delete-turns') {
        if (list.length === 0) throw new Error('delete-turns 需要 list-turns 返回的整数轮号。')
        const result = await deleteTurns(ctx, exec.agent, list)
        return { ok: true, text: result.text }
      }
      if (action === 'clean') {
        if (!Number.isSafeInteger(args?.targetTokens) || args.targetTokens <= 0) {
          throw new Error('clean 需要正整数 targetTokens（要释放的 token 预算）。')
        }
        const result = await cleanMessages(ctx, exec.agent, args.targetTokens, {
          dryRun: args?.dryRun === true,
          minCandidateTokens: args?.minCandidateTokens,
          protectRecent: args?.protectRecent,
          strategy: args?.strategy,
          expect: args?.expect,
        })
        return { ok: true, text: result.text }
      }
      if (action === 'compact') {
        if (!Number.isSafeInteger(args?.start) || !Number.isSafeInteger(args?.end)) {
          throw new Error('compact 需要整数 start 与 end（list 返回的表面序号）。')
        }
        const result = await compactSelection(ctx, exec.agent, args.start, args.end)
        return { ok: true, text: result.text }
      }
      if (action === 'batches') {
        const result = await listBatches(ctx, exec.agent)
        return { ok: true, text: result.text }
      }
      if (action === 'undo-batch') {
        const result = await undoBatch(ctx, exec.agent,
          typeof args?.batchId === 'string' ? args.batchId : undefined)
        return { ok: true, text: result.text }
      }
      if (action === 'restore') {
        if (list.length === 0) throw new Error('restore 需要已删除记录返回的整数 tombstone seq。')
        const result = await restoreMessages(ctx, exec.agent, list)
        return { ok: true, text: result.text }
      }
      if (action === 'recommend') return { ok: true, ...recommendMessages(ctx, exec.agent) }
      if (action === 'pins' || action === 'pin' || action === 'unpin') {
        return { ok: true, ...pinMessages(ctx, exec.agent, list, action === 'pins' ? undefined : action === 'pin') }
      }
      if (action === 'lighten') return { ok: true, ...lightenMessage(ctx, exec.agent, list.length === 1 ? list[0] : undefined, args?.mode) }
      throw new Error('未知的上下文管理 action。')
    },
  })

  ctx.effect(() => () => {
    tool()
    command()
    for (const dispose of autoCommands) dispose()
    stopConfig()
    stopCreated()
    const agentListeners = listenerRegistry(ctx)
    for (const entry of [...agentListeners.values()]) {
      entry.stop()
      entry.disposeOwnerEffect()
    }
    agentListeners.clear()
  }, 'context-manager: command, tool, and queued operations')
}
