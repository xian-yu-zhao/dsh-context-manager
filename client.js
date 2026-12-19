/**
 * Client half of the Session Context Manager.
 *
 * The header utility opens a frame-wide dialog listing the messages currently
 * loaded into the view. It folds surface replacements locally so a deleted row
 * disappears immediately, and it performs the deletion through the Host command
 * that owns the authoritative surface rewrite.
 */
window.__ModuleLoader__.load({
  id: '@xian-yu-zhao/dsh-context-manager',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    const NS = 'context-manager'

// #region shared:hidden-transcript
// Everything between these markers is copied byte for byte into the client
// bundle (client.js), which is a classic script and cannot import this module.
// Keep the region free of `export`, imports, and any dependency outside it: the
// drift guard in test/shared.test.mjs compares both copies literally.

/** Surface event types that participate in the model-visible surface. */
const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/** Source kind this plugin writes for its invisible tombstones. */
const TOMBSTONE_KIND = 'context-manager'
/** Source kinds older releases wrote; their tombstones stay restorable. */
const LEGACY_TOMBSTONE_KINDS = Object.freeze(['message-manager'])

/** Whether one message source kind belongs to this plugin, current or legacy. */
function isTombstoneKind(kind) {
  return kind === TOMBSTONE_KIND || LEGACY_TOMBSTONE_KINDS.includes(kind)
}

/** Whether one event is an empty context-manager tombstone, current or legacy kind. */
function isTombstone(event) {
  return event !== undefined
    && event !== null
    && event.type === 'developer/message'
    && Array.isArray(event.data?.message?.content)
    && event.data.message.content.length === 0
    && isTombstoneKind(event.data?.message?.source?.kind)
    && event.surfaceOp !== null
    && typeof event.surfaceOp === 'object'
    && event.surfaceOp.op === 'replace'
}

/** Parse a `restored-assistant-<tombstoneSeq>-…` marker id back to its tombstone seq. */
function parseRestoredTombstoneId(id) {
  if (typeof id !== 'string' || !id.startsWith('restored-assistant-')) return undefined
  const rest = id.slice('restored-assistant-'.length)
  const dash = rest.indexOf('-')
  if (dash <= 0) return undefined
  const seq = Number(rest.slice(0, dash))
  return Number.isSafeInteger(seq) ? seq : undefined
}

/** Fold raw log events into the current surface sequence list. */
function foldSurface(events) {
  const nodes = []
  const bySeq = new Map()
  let uncertain = false
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (!Number.isSafeInteger(event.seq)) continue // a log object without a seq cannot be indexed
    bySeq.set(event.seq, event)
    if (!SURFACE_TYPES.has(event.type)) continue
    const op = event.surfaceOp
    if (op === undefined) continue
    if (op === 'append') {
      nodes.push(event.seq)
      continue
    }
    if (op !== null && typeof op === 'object' && op.op === 'replace') {
      const start = nodes.indexOf(op.startSeq)
      const end = nodes.indexOf(op.endSeq)
      if (start >= 0 && end >= start) nodes.splice(start, end - start + 1, event.seq)
      else uncertain = true
    }
  }
  return { nodes, bySeq, uncertain }
}

/** Message UUID carried by one event, or undefined when the event has none. */
function messageIdOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  const raw = event.type === 'user/message' ? event.data?.id : event.data?.message?.id
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

/** Tool-call id carried by one event, or undefined when the event has none. */
function callIdOf(event) {
  if (event === null || typeof event !== 'object') return undefined
  let raw
  if (event.type === 'tool/call') {
    raw = event.data?.callId
  } else if (event.type === 'tool/result') {
    raw = event.data?.message?.source?.callId ?? event.data?.message?.toolCallId
  } else if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
    raw = event.data?.rootCallId
  }
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

/**
 * Compute the transcript rows the Chat view must hide to mirror the surface.
 *
 * The Chat transcript renders append-origin events only, so a surface
 * replacement (the plugin's tombstone) is invisible to it: deleted rows keep
 * rendering, and the tombstone itself renders as an empty context line (the
 * developer message definition has no append-only filter). This helper turns
 * one session window into the exact sets the client needs: message UUIDs
 * (`ids`) and tool call ids (`callIds`).
 *
 * Rules, all derived from the same log:
 * - every tombstone is hidden, wherever it sits and whether or not it still
 *   owns its surface slot;
 * - a developer restore copy is hidden too: restore writes an in-place
 *   replacement that the host renders as a second context row;
 * - the originals a tombstone still shadows are resolved through
 *   `sourceEventSeqs` (chained, cycle-safe, depth-capped);
 * - assistant rows are hidden only when every assistant of their turn is
 *   shadowed and that turn's start is inside the window: a partial deletion
 *   keeps the assistant visible on purpose, so the transcript never shows half
 *   a turn;
 * - tool call ids stay hidden only while the tombstone that owns them sits on
 *   the surface and no assistant restore copy released the group; the replayed
 *   lifecycle reuses the same callId, so claiming it would hide the replay.
 *
 * Pure: never throws on malformed input, never mutates it, and never reads
 * plugin settings.
 * @param input - session window: bare events or {type:'event'|'transient',event}.
 * @param options - { maxChainDepth } cap for sourceEventSeqs walks (default 8).
 * @returns hidden sets plus the diagnostics the Host and the tests need.
 */
function hiddenTranscriptEntries(input, options = {}) {
  const maxChainDepth = Number.isSafeInteger(options?.maxChainDepth) && options.maxChainDepth >= 0
    ? options.maxChainDepth
    : 8
  const events = []
  if (Array.isArray(input)) {
    for (const raw of input) {
      if (raw === null || typeof raw !== 'object') continue
      // Transient rows never become log events; wrappers are unwrapped so a
      // client can pass its window entries unchanged.
      const event = raw.type === 'transient' ? null : (raw.event ?? raw)
      if (event === null || typeof event !== 'object') continue
      if (!Number.isSafeInteger(event.seq)) continue
      events.push(event)
    }
  }

  const folded = foldSurface(events)
  const nodes = folded.nodes
  const bySeq = folded.bySeq
  const nodeSet = new Set(nodes)
  const nodeEvents = []
  for (const seq of nodes) {
    const event = bySeq.get(seq)
    if (event !== undefined) nodeEvents.push(event)
  }
  let uncertain = folded.uncertain === true

  const tombstones = events.filter(isTombstone)
  const tombstoneSeqSet = new Set()
  const tombstoneSeqs = []
  for (const tombstone of tombstones) {
    tombstoneSeqSet.add(tombstone.seq)
    tombstoneSeqs.push(tombstone.seq)
  }

  // Restore evidence per tombstone: an assistant copy at the tail names its
  // tombstone in the message id; an in-place restore replaces the tombstone
  // node itself and names it in sourceEventSeqs.
  const restoredByCopy = new Set()
  const restoredInPlace = new Set()
  const replaySeqs = []
  for (const event of nodeEvents) {
    if (event.type === 'assistant/message') {
      const seq = parseRestoredTombstoneId(event.data?.message?.id)
      if (seq !== undefined) {
        restoredByCopy.add(seq)
        replaySeqs.push(event.seq)
      }
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'developer/message') continue
    if (isTombstone(event)) continue
    const op = event.surfaceOp
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    if (op.startSeq !== op.endSeq) continue
    const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    if (tombstoneSeqSet.has(op.startSeq) && sources.includes(op.startSeq)) {
      restoredInPlace.add(op.startSeq)
    }
  }

  // In-place developer restore copies render forever (no append filter), so
  // they are hidden on their own, independently of any surface state.
  const devRestoreCopies = []
  for (const event of events) {
    if (event.type !== 'developer/message' || isTombstone(event)) continue
    const op = event.surfaceOp
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    if (op.startSeq !== op.endSeq) continue
    const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    if (sources.some((seq) => tombstoneSeqSet.has(seq))) devRestoreCopies.push(event)
  }

  const restoredTombstoneSeqs = []
  for (const seq of restoredByCopy) restoredTombstoneSeqs.push(seq)
  for (const seq of restoredInPlace) {
    if (!restoredByCopy.has(seq)) restoredTombstoneSeqs.push(seq)
  }
  const isRestored = (seq) => restoredByCopy.has(seq) || restoredInPlace.has(seq)

  const shadowedUuids = new Map() // uuid -> shadowed row seq
  const candidateAssistants = new Map() // uuid -> { seq, turn, tombstoneSeq }
  const candidateCallIds = new Map() // callId -> { tombstoneSeqs: Set, toolSeqs: [] }
  const missingSeqs = []
  const degradedTombstoneSeqs = []
  const detachedTombstoneSeqs = []

  const classify = (target, tombstoneSeq) => {
    if (target.type === 'user/message' || target.type === 'developer/message') {
      if (target.type === 'developer/message') {
        const content = target.data?.message?.content
        const empty = !Array.isArray(content) || content.length === 0
        // An empty developer row that is not one of our tombstones is host
        // context with nothing to hide; never claim it.
        if (empty && !isTombstone(target)) return
      }
      const id = messageIdOf(target)
      if (id !== undefined) shadowedUuids.set(id, target.seq)
      return
    }
    if (target.type === 'assistant/message') {
      const id = messageIdOf(target)
      if (id === undefined) return
      const turn = Number.isSafeInteger(target.data?.turn) ? target.data.turn : undefined
      candidateAssistants.set(id, { seq: target.seq, turn, tombstoneSeq })
      // Scan the blocks here rather than reusing a helper defined below this
      // region: the region is copied into the classic-script client and must
      // not reach outside itself.
      const content = target.data?.message?.content
      if (!Array.isArray(content)) return
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type !== 'tool-call' || typeof block.id !== 'string' || block.id.length === 0) continue
        const callEntry = candidateCallIds.get(block.id)
        if (callEntry === undefined) {
          candidateCallIds.set(block.id, { tombstoneSeqs: new Set([tombstoneSeq]), toolSeqs: [] })
        } else {
          callEntry.tombstoneSeqs.add(tombstoneSeq)
        }
      }
      return
    }
    if (target.type === 'tool/result') {
      const callId = callIdOf(target)
      if (callId === undefined) return
      const existing = candidateCallIds.get(callId)
      if (existing !== undefined) {
        existing.tombstoneSeqs.add(tombstoneSeq)
        existing.toolSeqs.push(target.seq)
        return
      }
      candidateCallIds.set(callId, { tombstoneSeqs: new Set([tombstoneSeq]), toolSeqs: [target.seq] })
    }
  }

  for (const tombstone of tombstones) {
    const seq = tombstone.seq
    const onSurface = nodeSet.has(seq)
    if (!onSurface && isRestored(seq)) continue // released by a restore
    // Not on the surface and not restored: an outer replacement (compaction)
    // swallowed the tombstone. The deletion still stands, so its targets stay
    // hidden and the tombstone joins the hidden set like any other.
    if (!onSurface) detachedTombstoneSeqs.push(seq)
    const targets = Array.isArray(tombstone.sourceEventSeqs) ? tombstone.sourceEventSeqs : []
    const usable = targets.filter((target) => Number.isSafeInteger(target))
    if (usable.length === 0) {
      // No usable pointers: hide the tombstone itself and guess nothing.
      degradedTombstoneSeqs.push(seq)
      continue
    }
    const visited = new Set()
    const walk = (fromSeq, depth) => {
      if (!Number.isSafeInteger(fromSeq)) return
      if (visited.has(fromSeq)) return
      if (depth > maxChainDepth) {
        uncertain = true
        return
      }
      visited.add(fromSeq)
      const target = bySeq.get(fromSeq)
      if (target === undefined) {
        missingSeqs.push(fromSeq)
        return
      }
      const op = target.surfaceOp
      if (op === undefined) return // not a surface row: nothing to shadow
      if (op === 'append') {
        classify(target, seq)
        return
      }
      if (op !== null && typeof op === 'object' && op.op === 'replace') {
        // Chained deletion: follow the replacement's own sources (restore
        // copies, older tombstones, compaction nodes).
        const sources = Array.isArray(target.sourceEventSeqs) ? target.sourceEventSeqs : []
        for (const source of sources) walk(source, depth + 1)
      }
    }
    for (const target of usable) walk(target, 0)
  }

  // Per-turn gate: an assistant row is only claimed when the whole turn's
  // append-origin assistant rows are shadowed and the turn start is in the
  // window. A truncated window (turn/start missing) keeps everything visible.
  const assistantsByTurn = new Map()
  const startedTurns = new Set()
  for (const event of events) {
    if (event.type === 'turn/start') {
      const turn = event.data?.turn
      if (Number.isSafeInteger(turn)) startedTurns.add(turn)
      continue
    }
    if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') continue
    // Assistant restore copies are visible by design: they must not count as an
    // unshadowed assistant of their turn, or restoring would block hiding the
    // original it re-materialises.
    if (parseRestoredTombstoneId(event.data?.message?.id) !== undefined) continue
    const turn = event.data?.turn
    if (!Number.isSafeInteger(turn)) continue
    const id = messageIdOf(event)
    if (id === undefined) continue
    const list = assistantsByTurn.get(turn) ?? []
    list.push(id)
    assistantsByTurn.set(turn, list)
  }

  const candidatesByTurn = new Map()
  const gatedAssistantSeqs = []
  for (const [id, info] of candidateAssistants) {
    if (info.turn === undefined) {
      gatedAssistantSeqs.push(info.seq)
      continue
    }
    const list = candidatesByTurn.get(info.turn) ?? []
    list.push([id, info])
    candidatesByTurn.set(info.turn, list)
  }
  const hiddenAssistants = new Map() // uuid -> { seq }
  for (const [turn, candidates] of candidatesByTurn) {
    const inventory = assistantsByTurn.get(turn) ?? []
    const covered = inventory.every((id) => candidateAssistants.has(id))
    if (startedTurns.has(turn) && covered) {
      for (const [id, info] of candidates) hiddenAssistants.set(id, { seq: info.seq })
    } else {
      for (const [, info] of candidates) gatedAssistantSeqs.push(info.seq)
    }
  }

  // Call ids are released together with a restored group: the replay reuses
  // the same callId, so claiming it would hide the replayed tool row too.
  const releasedCallIds = []
  const finalCallIds = []
  for (const [callId, info] of candidateCallIds) {
    let active = false
    for (const ts of info.tombstoneSeqs) {
      if (!restoredByCopy.has(ts)) { active = true; break }
    }
    if (!active) {
      releasedCallIds.push(callId)
      continue
    }
    finalCallIds.push(callId)
  }

  const keyBySeq = new Map()
  const pushKey = (entry) => {
    const key = `${entry.seq}:${entry.kind}`
    if (!keyBySeq.has(key)) keyBySeq.set(key, entry)
  }
  for (const tombstone of tombstones) pushKey({ seq: tombstone.seq, kind: 'tombstone', id: messageIdOf(tombstone) })
  for (const event of devRestoreCopies) pushKey({ seq: event.seq, kind: 'dev-restore-copy', id: messageIdOf(event) })
  for (const [id, seq] of shadowedUuids) pushKey({ seq, kind: 'shadowed', id })
  for (const [id, info] of hiddenAssistants) pushKey({ seq: info.seq, kind: 'assistant', id })
  for (const callId of finalCallIds) {
    for (const seq of candidateCallIds.get(callId).toolSeqs) pushKey({ seq, kind: 'shadowed', callId })
  }
  const keys = [...keyBySeq.values()].sort((a, b) => (a.seq - b.seq) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
  for (const entry of keys) {
    if (entry.id === undefined) delete entry.id
  }

  const ids = []
  for (const tombstone of tombstones) {
    const id = messageIdOf(tombstone)
    if (id !== undefined) ids.push(id)
  }
  for (const event of devRestoreCopies) {
    const id = messageIdOf(event)
    if (id !== undefined) ids.push(id)
  }
  for (const id of shadowedUuids.keys()) ids.push(id)
  for (const id of hiddenAssistants.keys()) ids.push(id)

  const seqs = []
  for (const seq of shadowedUuids.values()) seqs.push(seq)
  for (const seq of tombstoneSeqs) seqs.push(seq)
  for (const event of devRestoreCopies) seqs.push(event.seq)
  for (const info of hiddenAssistants.values()) seqs.push(info.seq)

  const sortedNumbers = (values) => [...new Set(values)].sort((a, b) => a - b)
  return {
    ids: [...new Set(ids)].sort(),
    callIds: [...new Set(finalCallIds)].sort(),
    seqs: sortedNumbers(seqs),
    keys,
    shadowedSeqs: sortedNumbers([...shadowedUuids.values()]),
    tombstoneSeqs: sortedNumbers(tombstoneSeqs),
    devRestoreCopySeqs: sortedNumbers(devRestoreCopies.map((event) => event.seq)),
    restoredTombstoneSeqs: sortedNumbers(restoredTombstoneSeqs),
    replaySeqs: sortedNumbers(replaySeqs),
    missingSeqs: sortedNumbers(missingSeqs),
    degradedTombstoneSeqs: sortedNumbers(degradedTombstoneSeqs),
    detachedTombstoneSeqs: sortedNumbers(detachedTombstoneSeqs),
    gatedAssistantSeqs: sortedNumbers(gatedAssistantSeqs),
    releasedCallIds: [...new Set(releasedCallIds)].sort(),
    uncertain,
  }
}

/** Durable queue record types this plugin reads, current and legacy kinds. */
const RECALL_PENDING_TYPES = Object.freeze([
  'plugin:context-manager/pending',
  'plugin:message-manager/pending',
])
/** Acknowledgement record types; the legacy kind keeps old queues replayable. */
const RECALL_ACK_TYPES = Object.freeze([
  'plugin:context-manager/ack',
  'plugin:message-manager/ack',
])
/** Queue operations a transcript card knows how to describe. */
const RECALL_PENDING_OPS = Object.freeze(['delete', 'clean', 'restore', 'delete-turn'])

/**
 * Normalize one session window exactly like {@link hiddenTranscriptEntries}:
 * bare events or { type: 'event', event } wrappers, transient rows dropped, and
 * every row without a safe-integer seq discarded. Pure; the input is untouched.
 */
function recallCardEvents(input) {
  const events = []
  if (!Array.isArray(input)) return events
  for (const raw of input) {
    if (raw === null || typeof raw !== 'object') continue
    const event = raw.type === 'transient' ? null : (raw.event ?? raw)
    if (event === null || typeof event !== 'object') continue
    if (!Number.isSafeInteger(event.seq)) continue
    events.push(event)
  }
  return events
}

/**
 * Unacknowledged durable queue entries of one window, in record order.
 *
 * The queue lives in the append-only log as plugin records, so it is readable
 * from the transcript window itself. Malformed records (bad op, non-integer
 * target) are skipped silently: anything the Host would refuse to replay must
 * neither produce a card nor throw.
 * @returns { recordSeq, op, targetSeq, batchId? } in ascending record order.
 */
function recallPendingEntries(events) {
  const acked = new Set()
  const seen = []
  for (const event of events) {
    if (typeof event.type !== 'string') continue
    if (RECALL_ACK_TYPES.includes(event.type)) {
      const pendingSeq = event.data?.pendingSeq
      if (Number.isSafeInteger(pendingSeq)) acked.add(pendingSeq)
      continue
    }
    if (!RECALL_PENDING_TYPES.includes(event.type)) continue
    const op = event.data?.op
    const targetSeq = event.data?.targetSeq
    if (!RECALL_PENDING_OPS.includes(op)) continue
    if (!Number.isSafeInteger(targetSeq)) continue
    const batchId = event.data?.batchId
    seen.push({
      recordSeq: event.seq,
      op,
      targetSeq,
      batchId: typeof batchId === 'string' && batchId.length > 0 ? batchId : undefined,
    })
  }
  const pending = []
  for (const entry of seen) {
    if (!acked.has(entry.recordSeq)) pending.push(entry)
  }
  return pending.sort((a, b) => a.recordSeq - b.recordSeq)
}

/** Tool-call ids one assistant message requests; scanned locally (region-only). */
function recallCallIdsOf(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return []
  const ids = []
  for (const block of content) {
    if (block?.type === 'tool-call' && typeof block.id === 'string') ids.push(block.id)
  }
  return ids
}

/** Whether one message event carries a tool-addition/removal block (region-only). */
function recallHasToolChange(event) {
  const content = event?.data?.message?.content
  return Array.isArray(content)
    && content.some((block) => block?.type === 'tool-addition' || block?.type === 'tool-removal')
}

/**
 * Coarse restore verdict for one tombstone, using region primitives only.
 *
 * The classification mirrors what the Host modal reports for the same record
 * (single user/context rows restore in place, a lone text assistant and a
 * complete assistant+results group restore at the tail, tool rows and gaps do
 * not), reduced to the two fields a transcript card needs. It is deliberately a
 * coarse reading: the Host stays the authority at click time.
 * @param targets - the tombstone's sourceEventSeqs.
 * @param bySeq - full-log index from {@link foldSurface}.
 * @returns { restorable, reason? } — `reason` is named only when it explains a
 *   refusal ('tool' | 'missing' | 'group') or an append restore ('appended').
 */
function tombstoneRestorableOf(targets, bySeq) {
  const seqs = Array.isArray(targets) ? targets : []
  const originals = []
  let missing = 0
  for (const seq of seqs) {
    const original = Number.isSafeInteger(seq) ? bySeq.get(seq) : undefined
    if (original === undefined) {
      missing += 1
      continue
    }
    originals.push(original)
  }

  if (seqs.length === 1) {
    const original = originals[0]
    if (original === undefined) return { restorable: true } // nothing left to refuse
    if (original.type === 'user/message') return { restorable: true }
    if (original.type === 'developer/message') {
      return recallHasToolChange(original)
        ? { restorable: false, reason: 'group' }
        : { restorable: true }
    }
    if (original.type === 'assistant/message') {
      if (recallCallIdsOf(original).length > 0) return { restorable: false, reason: 'group' }
      const content = original.data?.message?.content
      return Array.isArray(content) && content.length > 0
        ? { restorable: true, reason: 'appended' }
        : { restorable: false, reason: 'appended' }
    }
    if (original.type === 'tool/result') return { restorable: false, reason: 'tool' }
    return { restorable: false, reason: 'group' }
  }

  const assistant = originals.find((original) => original.type === 'assistant/message')
  const calls = assistant === undefined ? [] : recallCallIdsOf(assistant)
  const results = originals.filter((original) => original.type === 'tool/result')
  if (assistant !== undefined && calls.length > 0 && missing === 0
    && results.length === seqs.length - 1) {
    const callIds = new Set(calls)
    const resultIds = new Set()
    for (const result of results) resultIds.add(result.data?.message?.toolCallId)
    const restorable = callIds.size === resultIds.size
      && [...callIds].every((id) => resultIds.has(id))
    return { restorable, reason: restorable ? 'appended' : 'group' }
  }
  return { restorable: false, reason: missing > 0 ? 'missing' : 'group' }
}

/**
 * Cards for the deletion records that still own a surface slot.
 *
 * A tombstone is carded only while it sits in the folded surface: an in-place
 * restore, a compaction swallow or a chained replacement all move it off the
 * surface, and the deletion is then no longer addressable from the transcript.
 * A tombstone already released by an assistant restore copy renders no card
 * either — the copy re-materialised the content. Tombstones sharing a batchId
 * are one user action, so they fold into ONE card anchored at the group head
 * (the smallest tombstone seq, the only key in `cards`); a legacy tombstone
 * without a batchId is its own one-member group. A queued (unacknowledged)
 * restore for any tombstone of the group is folded in as `pendingRestore`, so
 * the card can show its queued badge without a second data source.
 * @param input - session window: bare events or {type:'event'|'transient',event}.
 * @returns { bySeq, cards } — bySeq is the fold's seq index; cards maps each
 *   group head seq to { phase:'deleted', batchId?, headSeq, tombstoneSeqs,
 *   groupCount, totalCount, restorable, restorableSeqs, partial, pendingRestore,
 *   reason? } in ascending head order.
 */
function surfacedRecallCards(input) {
  const events = recallCardEvents(input)
  const folded = foldSurface(events)
  const bySeq = folded.bySeq

  // Restore copies name their tombstone in the message id; a copy anywhere in
  // the window proves the content is back, whether or not it kept its slot.
  const restoredByCopy = new Set()
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const restored = parseRestoredTombstoneId(event.data?.message?.id)
    if (restored !== undefined) restoredByCopy.add(restored)
  }
  const queuedRestores = new Set()
  for (const entry of recallPendingEntries(events)) {
    if (entry.op === 'restore') queuedRestores.add(entry.targetSeq)
  }

  // Collect the cardable tombstones in surface order, folding the ones that
  // share a batchId. The batch is keyed globally (not run-wise): one delete or
  // clean pass writes the same batchId on every tombstone it lands.
  const collected = []
  const batches = new Map()
  for (const seq of folded.nodes) {
    const event = bySeq.get(seq)
    if (event === undefined || !isTombstone(event)) continue
    if (restoredByCopy.has(seq)) continue
    const targets = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    const verdict = tombstoneRestorableOf(targets, bySeq)
    const member = {
      seq,
      count: targets.length,
      restorable: verdict.restorable === true,
      reason: verdict.reason,
    }
    const batchId = event.data?.message?.source?.batchId
    if (typeof batchId !== 'string' || batchId.length === 0) {
      // A legacy tombstone carries no batch id: on its own it is a whole group.
      collected.push({ batchId: undefined, members: [member] })
      continue
    }
    const open = batches.get(batchId)
    if (open === undefined) batches.set(batchId, { batchId, members: [member] })
    else open.members.push(member)
  }
  for (const group of batches.values()) collected.push(group)

  const ordered = []
  for (const group of collected) {
    // The head is the smallest tombstone seq, not the first seen: a batch may
    // straddle other events. Member lists stay ascending for a stable contract.
    const members = group.members.slice().sort((a, b) => a.seq - b.seq)
    ordered.push({ batchId: group.batchId, members, headSeq: members[0].seq })
  }
  ordered.sort((a, b) => a.headSeq - b.headSeq)

  const cards = new Map()
  for (const group of ordered) {
    const members = group.members
    const tombstoneSeqs = members.map((member) => member.seq)
    const restorableSeqs = []
    let totalCount = 0
    for (const member of members) {
      totalCount += member.count
      if (member.restorable) restorableSeqs.push(member.seq)
    }
    const card = {
      phase: 'deleted',
      headSeq: group.headSeq,
      tombstoneSeqs,
      groupCount: tombstoneSeqs.length,
      totalCount,
      restorable: restorableSeqs.length > 0,
      restorableSeqs,
      partial: restorableSeqs.length < tombstoneSeqs.length,
      pendingRestore: members.some((member) => queuedRestores.has(member.seq)),
    }
    if (group.batchId !== undefined) card.batchId = group.batchId
    const refused = members.find((member) => member.reason !== undefined)
    if (refused !== undefined) card.reason = refused.reason
    cards.set(group.headSeq, card)
  }
  return { bySeq, cards }
}

/**
 * Cards for the durable queue: one card per queued user action.
 *
 * Queue records are plugin records, so they are readable the instant an
 * operation is queued — long before its tombstone can be written. Consecutive
 * entries sharing a batchId and an op fold into one card (one batch is one user
 * action), and only the group head goes into `cards`, keyed by its record seq.
 * @param input - session window: bare events or {type:'event'|'transient',event}.
 * @returns { groups, cards, pendingRestoreByTomb } — groups keep the folded
 *   record/target lists; cards maps head recordSeq to { phase:'pending', op,
 *   recordSeq, targetSeqs, count, batchId? }; pendingRestoreByTomb maps every
 *   queued restore target seq to true (pair it with the deleted cards).
 */
function pendingRecallCards(input) {
  const events = recallCardEvents(input)
  const pending = recallPendingEntries(events)

  const groups = []
  let open = null
  for (const entry of pending) {
    // A record without a batchId is its own action: folding by op alone would
    // merge unrelated user actions queued back to back.
    const foldable = entry.batchId !== undefined
    if (foldable && open !== null && open.batchId === entry.batchId && open.op === entry.op) {
      open.recordSeqs.push(entry.recordSeq)
      open.targetSeqs.push(entry.targetSeq)
      continue
    }
    open = {
      op: entry.op,
      recordSeq: entry.recordSeq,
      recordSeqs: [entry.recordSeq],
      targetSeqs: [entry.targetSeq],
      batchId: entry.batchId,
    }
    groups.push(open)
  }

  const cards = new Map()
  for (const group of groups) {
    const card = {
      phase: 'pending',
      op: group.op,
      recordSeq: group.recordSeq,
      targetSeqs: [...group.targetSeqs],
      count: group.targetSeqs.length,
    }
    if (group.batchId !== undefined) card.batchId = group.batchId
    cards.set(group.recordSeq, card)
  }

  const pendingRestoreByTomb = new Map()
  for (const entry of pending) {
    if (entry.op === 'restore') pendingRestoreByTomb.set(entry.targetSeq, true)
  }
  return { groups, cards, pendingRestoreByTomb }
}
// #endregion shared:hidden-transcript

    const EMPTY_WINDOW = Object.freeze({
      entries: [],
      hasMore: false,
      revision: 0,
      change: Object.freeze({ kind: 'replace', entries: [] }),
    })

    const zh = {
      open: '上下文管理',
      title: '上下文管理',
      subtitle: '管理当前会话的模型上下文：按条删除、按整轮删除，之后都能恢复。',
      close: '关闭',
      empty: '当前上下文没有可管理的消息。',
      notReady: '会话尚未就绪，请稍后再试。',
      count: '共 {count} 条消息',
      hint: '删除只影响后续模型请求，原始日志和聊天记录会保留。',
      delete: '删除这条消息',
      cancel: '取消',
      confirmDelete: '确认删除',
      confirmQuestion: '从模型上下文中移除？',
      groupHint: '相关的工具结果会一并移除。',
      user: '用户',
      assistant: '助手',
      tool: '工具',
      context: '上下文',
      system: '系统',
      emptyMessage: '（空消息）',
      failed: '操作失败',
      deleted: '已删除 {count} 条消息。',
      restoreQueued: '已加入恢复队列：{count} 条将在下一回合恢复。',
      busy: '正在处理…',
      usage: '删除：/ctxmgr delete <序号,...> · 整轮：/ctxmgr deleteturn <轮号,...>',
      currentSection: '当前消息',
      deletedSection: '已删除',
      selectAll: '全选',
      clearSelection: '清空',
      deleteSelected: '删除选中 ({count})',
      restoreSelected: '恢复选中 ({count})',
      restore: '恢复',
      confirmBatch: '确认删除选中的 {count} 条消息？',
      deletedGroup: '删除组',
      contentNotLoaded: '内容未加载',
      restoreAppended: '恢复到末尾',
      unrestorableTool: '工具结果不可单独恢复',
      unrestorableGroup: '该删除组不可恢复',
      deletedRecord: '删除记录 #{seq}',
      selected: '已选 {count}',
      unavailable: '不可恢复',
      confirmTotal: '共移除 {count} 条消息',
      turnsSection: '对话轮（整轮删除）',
      turnBadge: '轮 {turn}',
      deleteTurn: '删除本轮',
      confirmBatchTurns: '确认删除选中的 {count} 轮对话？',
      turnsDeleted: '已提交删除 {count} 轮对话。',
      inProgressNote: '进行中，下一次请求生效',
      noUserMessage: '（无用户提问）',
      turnMeta: '{count} 条',
      expandSection: '展开',
      collapseSection: '折叠',
      cleanSelected: '按 token 优化 ({count})',
      tokens: 'tokens（估算）',
      estimated: '估算值：ASCII 按 4 字符 ≈ 1 token、中日韩与全角字符约 1 字符 1 token，密集 JSON 仍是近似值',
      totalTokens: '当前总占用 ≈{tokens} tokens（估算）',
      cleanHint: '清理仅选取大体积工具/助手消息，按估算 token 降序，用户消息与最近 3 条受保护',
      autoToggleHint: '点击开启或关闭本会话的自动清理（旧工具结果占位，可恢复）',
      protectedUser: '用户消息受保护',
      filterLabel: '过滤',
      filterAll: '全部',
      filterRole: '只看 {role}',
      filterEmpty: '没有符合过滤条件的消息。',
      filterCount: '显示 {shown}/{total}',
      protectedChip: '受保护',
      recallChip: '可召回 #{seq}',
      userTokens: '用户 tokens（保护）：{tokens}',
      tokenSuffix: '≈{tokens} tok',
      cleanNote: '清理使用启发式估算，实际释放可能略有偏差',
      cleaned: '已按预算清理，目标释放 {tokens} tokens（估算）',
      undoLast: '撤销上次操作',
      undoDone: '已提交撤销，下一回合恢复。',
      batchLabel: '批次 {id}',
      cleanBudget: '预算',
      cleanInvalid: '请输入正整数 token 预算。',
      cleanPreview: '预览',
      cleanPreviewDone: '按预算清理预览完成，未删除任何消息（目标 ≈{tokens} tokens）。',
      recallTitle: '已移出 {count} 条',
      recallGroups: '· {count} 处',
      recallPartial: '{done}/{total} 可恢复',
      recallExpand: '展开明细',
      recallCollapse: '收起明细',
      recallPending: '已排队 · {count} 条 · 下一回合生效',
      recallQueued: '已排队 · 下一回合生效',
      recallRestore: '↩ 恢复',
      recallUnrestorable: '不可恢复',
      pendingSection: '待生效（下一回合）',
      pendingRow: '下一回合生效',
      pendingHint: '删除记录须写入回合步骤内，故下一回合生效；生效后变为可恢复条目。',
      restoreQueuedBadge: '恢复已排队',
      pendingOpDelete: '删除',
      pendingOpClean: '按 token 清理',
      pendingOpRestore: '恢复',
      pendingOpDeleteTurn: '整轮删除',
    }

    const en = {
      open: 'Context manager',
      title: 'Context manager',
      subtitle: 'Manage the model context of this session: delete messages or whole turns, and restore them later.',
      close: 'Close',
      empty: 'There are no manageable messages in the current context.',
      notReady: 'The session is not ready yet.',
      count: '{count} messages',
      hint: 'Deletion only affects later model requests; the raw log and chat transcript are retained.',
      delete: 'Delete this message',
      cancel: 'Cancel',
      confirmDelete: 'Delete',
      confirmQuestion: 'Remove from the model context?',
      groupHint: 'Related tool results are removed together.',
      user: 'User',
      assistant: 'Assistant',
      tool: 'Tool',
      context: 'Context',
      system: 'System',
      emptyMessage: '(empty)',
      failed: 'Operation failed',
      deleted: 'Deleted {count} messages.',
      restoreQueued: 'Queued {count} message(s) for restore on the next turn.',
      busy: 'Working…',
      usage: 'Delete: /ctxmgr delete <seq,...> · turns: /ctxmgr deleteturn <turn,...>',
      currentSection: 'Current messages',
      deletedSection: 'Deleted',
      selectAll: 'Select all',
      clearSelection: 'Clear',
      deleteSelected: 'Delete selected ({count})',
      restoreSelected: 'Restore selected ({count})',
      restore: 'Restore',
      confirmBatch: 'Delete the {count} selected messages?',
      deletedGroup: 'Deleted group',
      contentNotLoaded: 'content not loaded',
      restoreAppended: 'restored at the tail',
      unrestorableTool: 'A tool result cannot be restored alone',
      unrestorableGroup: 'This deleted group cannot be restored',
      deletedRecord: 'Deleted record #{seq}',
      selected: '{count} selected',
      unavailable: 'Not restorable',
      confirmTotal: '{count} messages will be removed in total',
      turnsSection: 'Turns (delete whole turn)',
      turnBadge: 'Turn {turn}',
      deleteTurn: 'Delete turn',
      confirmBatchTurns: 'Delete the {count} selected turns?',
      turnsDeleted: 'Queued {count} turn(s) for deletion.',
      inProgressNote: 'in progress, applies next turn',
      noUserMessage: '(no user prompt)',
      turnMeta: '{count} messages',
      expandSection: 'Expand',
      collapseSection: 'Collapse',
      cleanSelected: 'Optimize by tokens ({count})',
      tokens: 'tokens (estimated)',
      estimated: 'Estimate: ASCII ≈ 4 characters per token, CJK / full-width ≈ 1 token per character; dense JSON stays approximate',
      totalTokens: 'Current usage ≈{tokens} tokens (estimated)',
      cleanHint: 'Cleaning picks only large tool/assistant messages ranked by estimated tokens; user messages and the most recent 3 messages are protected',
      autoToggleHint: 'Click to toggle auto-prune for this session (older tool results become recoverable placeholders)',
      protectedUser: 'User messages protected',
      filterLabel: 'Filter',
      filterAll: 'All',
      filterRole: '{role} only',
      filterEmpty: 'No messages match the filter.',
      filterCount: 'showing {shown}/{total}',
      protectedChip: 'protected',
      recallChip: 'recall #{seq}',
      userTokens: 'User tokens (protected): {tokens}',
      tokenSuffix: '≈{tokens} tok',
      cleanNote: 'Cleaning uses heuristic estimates; actual relief may differ',
      cleaned: 'Cleaned toward {tokens} tokens (estimated)',
      undoLast: 'Undo last batch',
      undoDone: 'Undo queued; restores on the next turn.',
      batchLabel: 'batch {id}',
      cleanBudget: 'Budget',
      cleanInvalid: 'Enter a positive integer token budget.',
      cleanPreview: 'Preview',
      cleanPreviewDone: 'Budget clean preview finished; nothing was deleted (target ≈{tokens} tokens).',
      recallTitle: 'Removed {count} message(s)',
      recallGroups: '· {count} spots',
      recallPartial: '{done}/{total} restorable',
      recallExpand: 'Show details',
      recallCollapse: 'Hide details',
      recallPending: 'Queued · {count} · applies on the next turn',
      recallQueued: 'Queued · applies on the next turn',
      recallRestore: '↩ Restore',
      recallUnrestorable: 'Not restorable',
      pendingSection: 'Pending (next turn)',
      pendingRow: 'applies next turn',
      pendingHint: 'Deletion records must be written inside a turn step, so they apply on the next turn; once written they become restorable entries.',
      restoreQueuedBadge: 'restore queued',
      pendingOpDelete: 'Delete',
      pendingOpClean: 'Clean by tokens',
      pendingOpRestore: 'Restore',
      pendingOpDeleteTurn: 'Delete turn',
    }

    const CSS = `
.dshmm-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;flex:none}
.dshmm-btn:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-btn[data-open="true"]{background:color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);color:var(--dsw-alias-brand-primary)}
.dshmm-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-backdrop{position:fixed;inset:0;z-index:1200;display:flex;align-items:center;justify-content:center;padding:24px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 58%, transparent);backdrop-filter:blur(2px);pointer-events:auto}
.dshmm-panel{box-sizing:border-box;width:min(720px,100%);max-height:min(82vh,780px);display:flex;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:0.5px solid var(--dsw-alias-border-l2);border-radius:16px;box-shadow:var(--dsw-elevation-prominent,0 24px 64px rgba(0,0,0,.28));font-family:inherit;outline:none}
.dshmm-head{padding:16px 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:none}
.dshmm-titleRow{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dshmm-title{margin:0;font-size:15px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dshmm-subtitle{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dshmm-close{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dshmm-close:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-banner{margin:10px 20px 0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);flex:none;overflow-wrap:anywhere}
.dshmm-banner[data-kind="success"]{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)}
.dshmm-banner[data-kind="error"]{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)}
.dshmm-list{flex:auto;min-height:120px;overflow-y:auto;padding:4px 0;background:var(--dsw-alias-bg-overlay)}
.dshmm-row{display:flex;align-items:flex-start;gap:12px;padding:10px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0}
.dshmm-row:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)}
.dshmm-role{flex:none;min-width:52px;text-align:center;font-size:11px;line-height:18px;padding:1px 8px;margin-top:1px;border-radius:6px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-secondary) 10%, transparent);white-space:nowrap}
.dshmm-row[data-role="user"] .dshmm-role{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent)}
.dshmm-row[data-role="assistant"] .dshmm-role{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)}
.dshmm-main{flex:auto;min-width:0}
.dshmm-preview{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmm-meta{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshmm-actions{flex:none;display:flex;align-items:center;justify-content:flex-end;min-width:28px}
.dshmm-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dshmm-iconbtn:hover{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);color:var(--dsw-alias-state-error-primary)}
.dshmm-iconbtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-confirm{display:flex;flex-direction:column;align-items:flex-end;gap:6px;max-width:260px}
.dshmm-confirmText{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:right}
.dshmm-confirmActions{display:flex;align-items:center;gap:6px}
.dshmm-small{appearance:none;border:0;border-radius:6px;padding:4px 9px;font:inherit;font-size:11px;line-height:16px;cursor:pointer;background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-small:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 13%, transparent)}
.dshmm-small:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-small[data-danger="true"]{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base)}
.dshmm-small[data-danger="true"]:hover{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 84%, var(--dsw-alias-label-primary))}
.dshmm-small:disabled{opacity:.55;cursor:default}
.dshmm-empty{padding:40px 20px;text-align:center;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dshmm-foot{padding:10px 20px;border-top:1px solid var(--dsw-alias-border-l1);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;flex:none}
.dshmm-footCount{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dshmm-footHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:right;flex:auto;min-width:0}
.dshmm-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}
.dshmm-section{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:10px;padding:8px 20px;background:var(--dsw-alias-bg-overlay);border-bottom:1px solid var(--dsw-alias-border-l1);box-shadow:0 1px 0 var(--dsw-alias-border-l1)}
.dshmm-sectionTitle{font-size:12px;line-height:18px;font-weight:600;color:var(--dsw-alias-label-primary);white-space:nowrap}
.dshmm-sectionCount{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dshmm-sectionActions{display:flex;align-items:center;gap:6px;margin-left:auto;min-width:0}
.dshmm-sectionToggle{display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;padding:0;margin:0;font:inherit;color:inherit;cursor:pointer}
.dshmm-sectionToggle:hover{color:var(--dsw-alias-label-primary)}
.dshmm-sectionToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-chevron{font-size:10px;line-height:16px;color:var(--dsw-alias-label-secondary);width:10px;text-align:center}
.dshmm-sectionToggle:hover .dshmm-chevron{color:var(--dsw-alias-label-primary)}
.dshmm-selectAll{display:inline-flex;align-items:center;gap:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap}
.dshmm-check{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer;flex:none}
.dshmm-check:disabled{cursor:default;opacity:.45}
.dshmm-checkWrap{display:flex;align-items:center;padding-top:2px;flex:none}
.dshmm-deletedRow .dshmm-preview{color:var(--dsw-alias-label-secondary);text-decoration:line-through;text-decoration-color:color-mix(in srgb, var(--dsw-alias-label-secondary) 60%, transparent)}
.dshmm-deletedChip{flex:none;min-width:52px;text-align:center;font-size:11px;line-height:18px;padding:1px 8px;margin-top:1px;border-radius:6px;color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);white-space:nowrap}
.dshmm-reason{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);text-align:right;max-width:160px}
.dshmm-restore{appearance:none;border:0;border-radius:6px;padding:4px 10px;font:inherit;font-size:11px;line-height:16px;cursor:pointer;background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);color:var(--dsw-alias-state-success-primary);white-space:nowrap}
.dshmm-restore:hover{background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent)}
.dshmm-restore:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-confirmBar{display:flex;align-items:center;gap:10px;margin:10px 20px 0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;flex:none}
.dshmm-confirmBar .dshmm-confirmActions{margin-left:auto}
.dshmm-subtle{font-size:11px;color:var(--dsw-alias-label-secondary)}
.dshmm-cleanbar{display:flex;align-items:center;gap:8px;margin:8px 20px 0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);flex:none;flex-wrap:wrap}
.dshmm-cleanlabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);flex:auto;min-width:0}
.dshmm-cleaninput{appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;line-height:16px;width:96px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dshmm-cleaninput:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-autoline{appearance:none;border:0;background:none;padding:0;font:inherit;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);opacity:.75;cursor:pointer;white-space:nowrap;font-variant-numeric:tabular-nums;text-align:left}
.dshmm-autoline:hover:not(:disabled){opacity:1;text-decoration:underline}
.dshmm-autoline:disabled{cursor:default;opacity:.45}
.dshmm-chip{flex:none;font-size:10px;line-height:15px;padding:0 6px;margin-top:2px;border-radius:5px;white-space:nowrap}
.dshmm-chipProtect{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}
.dshmm-filterbar{display:flex;align-items:center;gap:8px;margin:8px 20px 0;flex:none;flex-wrap:wrap}
.dshmm-filterLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshmm-select{appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;line-height:16px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);cursor:pointer}
.dshmm-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-filterCount{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
@media (max-width:520px){.dshmm-backdrop{padding:10px}.dshmm-panel{max-height:90vh}.dshmm-footHint{display:none}.dshmm-reason{display:none}}
`

    function icon(paths, size) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size || 16,
          height: size || 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        paths.map((path, index) => h('path', { key: index, d: path })),
      )
    }

    const IconList = () => icon(['M4 6h11', 'M4 12h9', 'M4 18h7', 'M17 15.5l4 4', 'M21 15.5l-4 4'])
    const IconClose = () => icon(['M6 6l12 12', 'M18 6L6 18'])
    const IconTrash = () => icon(['M4 7h16', 'M9 7V5h6v2', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'])

    function createManager(sessions, remote) {
      let snapshot = { open: false, sessionId: undefined }
      const listeners = new Set()
      const publish = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (_error) {
            /* one failing listener must not block the others */
          }
        }
      }
      return {
        sessions,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        getSnapshot() {
          return snapshot
        },
        open(sessionId) {
          snapshot = { open: true, sessionId }
          publish()
        },
        close() {
          if (!snapshot.open) return
          snapshot = { open: false, sessionId: undefined }
          publish()
        },
        async executeCommand(sessionId, line) {
          const commands = remote?.commands
          if (commands === undefined || typeof commands.execute !== 'function') {
            throw new Error('commands Remote is unavailable.')
          }
          const controller = new AbortController()
          const response = await commands.execute(sessionId, line, [], controller.signal)
          if (response !== null && typeof response === 'object' && response.ok === false) {
            const message = response.error !== null && typeof response.error === 'object' && typeof response.error.message === 'string'
              ? response.error.message
              : 'Remote command failed.'
            throw new Error(message)
          }
          const execution = response !== null && typeof response === 'object' && response.ok === true
            ? response.value
            : response
          if (execution === undefined || execution === null) throw new Error('Command was not recognized.')
          return execution
        },
      }
    }

    function useManagerState(manager) {
      return useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getSnapshot)
    }

    function useSessionWindow(sessions, sessionId) {
      const subscribe = useCallback((notify) => {
        const binding = sessions.binding(sessionId)
        if (binding === undefined) return () => {}
        return binding.eventSource.subscribe(notify)
      }, [sessions, sessionId])
      const read = useCallback(() => {
        const binding = sessions.binding(sessionId)
        return binding === undefined ? EMPTY_WINDOW : binding.eventSource.getSnapshot()
      }, [sessions, sessionId])
      return useSyncExternalStore(subscribe, read, read)
    }

    function roleOf(event) {
      if (event.type === 'user/message') return event.data?.source?.kind === 'user' ? 'user' : 'context'
      if (event.type === 'assistant/message') return 'assistant'
      if (event.type === 'tool/result') return 'tool'
      if (event.type === 'developer/message') return 'context'
      return 'system'
    }

    function previewOf(message, limit) {
      const content = Array.isArray(message?.content) ? message.content : []
      const parts = []
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
        else if (block.type === 'tool-call') parts.push(`tool:${typeof block.name === 'string' ? block.name : '?'}`)
        else if (block.type === 'image') parts.push('[image]')
        else if (block.type === 'file') parts.push(`[file${block.attachment?.name ? `: ${block.attachment.name}` : ''}]`)
        else if (block.type === 'tool-addition') parts.push(`+${String(block.toolName)}`)
        else if (block.type === 'tool-removal') parts.push(`-${String(block.toolName)}`)
      }
      const text = parts.join(' ').replace(/\s+/g, ' ').trim()
      if (text.length === 0) return ''
      const max = limit === undefined ? 120 : limit
      return text.length > max ? `${text.slice(0, max - 1)}…` : text
    }

    function toolCallIdsOf(event) {
      if (event === undefined || event.type !== 'assistant/message') return []
      const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      return content
        .filter((block) => block !== null && typeof block === 'object' && block.type === 'tool-call' && typeof block.id === 'string')
        .map((block) => block.id)
    }

    function hasToolChange(event) {
      const content = event?.data?.message?.content
      return Array.isArray(content)
        && content.some((block) => block?.type === 'tool-addition' || block?.type === 'tool-removal')
    }

    /** Fixed text-density estimate: 4 characters per token (token-meter heuristic). */
    const ESTIMATE_CHARS_PER_TOKEN = 4

    // CJK / full-width characters price far denser than ASCII: roughly one token
    // per character instead of four. Pricing them separately keeps the ASCII price
    // identical to the token-meter heuristic (so plain English text is unchanged)
    // while making Chinese text, which every 4-chars-per-token rule badly
    // underprices, land close to reality.
    const CJK_TOKEN_RANGES = [
      [0x1100, 0x11ff], // Hangul Jamo
      [0x2e80, 0x303e], // CJK radicals and punctuation
      [0x3041, 0x33ff], // Hiragana, Katakana, CJK compatibility
      [0x3400, 0x4dbf], // CJK unified ideographs extension A
      [0x4e00, 0x9fff], // CJK unified ideographs
      [0xa000, 0xa4cf], // Yi syllables
      [0xac00, 0xd7a3], // Hangul syllables
      [0xf900, 0xfaff], // CJK compatibility ideographs
      [0xfe30, 0xfe4f], // CJK compatibility forms
      [0xff00, 0xffef], // Full-width / half-width forms
      [0x20000, 0x3ffff], // CJK unified ideographs extension B and beyond
    ]

    /** Whether one code point prices at roughly one token per character. */
    function isCjkCodePoint(codePoint) {
      if (!Number.isSafeInteger(codePoint)) return false
      for (const range of CJK_TOKEN_RANGES) {
        if (codePoint >= range[0] && codePoint <= range[1]) return true
      }
      return false
    }

    /** Character density in quarter-token units: CJK counts 4, every other char 1. */
    function textUnits(text) {
      const value = typeof text === 'string' ? text : ''
      if (value.length === 0) return 0
      let units = 0
      for (const character of value) {
        units += isCjkCodePoint(character.codePointAt(0)) ? ESTIMATE_CHARS_PER_TOKEN : 1
      }
      return units
    }

    /** Heuristic price for one text fragment: CJK ≈ 1 token/char, all other chars 1/4 token. */
    function estimateTextTokens(text) {
      return Math.ceil(textUnits(text) / ESTIMATE_CHARS_PER_TOKEN)
    }

    /**
     * Heuristic token estimate, mirrors the Host estimate: ASCII text prices at
     * 4 characters per token, CJK / full-width characters at about one token each,
     * plus per-block and role framing overhead. Still an estimate only.
     */
    function estimateTokens(message, isSystem) {
      if (message === undefined || message === null) return 0
      const content = Array.isArray(message.content) ? message.content : []
      if (content.length === 0) return 0
      if (isSystem) {
        let units = 0
        for (const block of content) units += textUnits(block?.type === 'text' ? (block.text ?? '') : JSON.stringify(block))
        return Math.ceil(units / ESTIMATE_CHARS_PER_TOKEN) + 4
      }
      let tokens = 0
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        if (block.type === 'text' || block.type === 'reasoning') tokens += estimateTextTokens(block.text ?? '') + 4
        else if (block.type === 'tool-call') tokens += estimateTextTokens(block.name ?? '') + estimateTextTokens(block.arguments ?? '') + 4
        else tokens += 4 + estimateTextTokens(JSON.stringify(block))
      }
      return tokens + 4
    }

    function foldEntries(entries) {
      const seqs = []
      const bySeq = new Map()
      const groups = []
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
        const event = entry.event
        if (event === null || typeof event !== 'object' || typeof event.seq !== 'number') continue
        bySeq.set(event.seq, event)
        if (!SURFACE_TYPES.has(event.type)) continue
        const op = event.surfaceOp
        if (op === undefined) continue
        if (op === 'append') {
          seqs.push(event.seq)
          continue
        }
        if (op !== null && typeof op === 'object' && op.op === 'replace') {
          const start = seqs.indexOf(op.startSeq)
          const end = seqs.indexOf(op.endSeq)
          if (start < 0 || end < start) continue
          const removed = seqs.slice(start, end + 1)
          if (isTombstone(event)) {
            groups.push({
              tombstoneSeq: event.seq,
              targetSeqs: removed,
              batchId: typeof event.data?.message?.source?.batchId === 'string'
                ? event.data.message.source.batchId
                : undefined,
              recall: Array.isArray(event.data?.message?.source?.recall)
                ? event.data.message.source.recall
                : [],
            })
          }
          seqs.splice(start, end - start + 1, event.seq)
        }
      }

      const items = []
      let turn = 0
      let step = 0
      for (let index = 0; index < seqs.length; index += 1) {
        const seq = seqs[index]
        const event = bySeq.get(seq)
        if (event === undefined) continue
        if (Number.isSafeInteger(event.data?.turn)) turn = event.data.turn
        if (Number.isSafeInteger(event.data?.step)) step = event.data.step
        if (event.type === 'system/message') continue
        const message = event.type === 'user/message' ? event.data : event.data?.message
        if (message === null || typeof message !== 'object') continue
        const content = Array.isArray(message.content) ? message.content : []
        if ((event.type === 'developer/message' || event.type === 'assistant/message') && content.length === 0) continue
        let itemTurn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined
        let itemStep = Number.isSafeInteger(event.data?.step) ? event.data.step : undefined
        if (itemTurn === undefined || itemStep === undefined) {
          for (let next = index + 1; next < seqs.length; next += 1) {
            const data = bySeq.get(seqs[next])?.data
            if (Number.isSafeInteger(data?.turn) && Number.isSafeInteger(data?.step)) {
              itemTurn = data.turn
              itemStep = data.step
              break
            }
          }
        }
        items.push({
          seq: event.seq,
          time: event.time,
          type: event.type,
          role: roleOf(event),
          turn: itemTurn ?? turn,
          step: itemStep ?? step,
          messageId: typeof message.id === 'string' ? message.id : undefined,
          preview: previewOf(message),
          blocks: content.length,
          callIds: toolCallIdsOf(event),
          toolCallId: event.type === 'tool/result' && typeof message.toolCallId === 'string' ? message.toolCallId : undefined,
          tokens: content.length === 0 ? 0 : estimateTokens(message, event.type === 'system/message'),
        })
      }

      const restored = new Set()
      for (const item of items) {
        const tombstoneSeq = parseRestoredTombstoneId(item.messageId)
        if (tombstoneSeq !== undefined) restored.add(tombstoneSeq)
      }

      const deleted = []
      for (const group of groups) {
        if (restored.has(group.tombstoneSeq)) continue
        const originalEvents = group.targetSeqs.map((seq) => bySeq.get(seq))
        const known = originalEvents.filter((event) => event !== undefined)
        const missing = group.targetSeqs.length - known.length
        const assistant = known.find((event) => event.type === 'assistant/message')
        const calls = assistant === undefined ? [] : toolCallIdsOf(assistant)
        const results = known.filter((event) => event.type === 'tool/result')
        let restorable = false
        let reason = ''
        if (group.targetSeqs.length === 1) {
          const event = known[0]
          if (event === undefined) restorable = true
          else if (event.type === 'user/message') restorable = true
          else if (event.type === 'developer/message' && !hasToolChange(event)) restorable = true
          else if (event.type === 'assistant/message' && calls.length === 0) {
            restorable = true
            reason = 'appended'
          } else if (event.type === 'tool/result') reason = 'tool'
          else reason = 'group'
        } else if (assistant !== undefined && calls.length > 0 && missing === 0 && results.length === group.targetSeqs.length - 1) {
          const ids = new Set(calls.map((block) => block.id))
          const resultIds = new Set(results.map((event) => event.data?.message?.toolCallId))
          restorable = ids.size === resultIds.size && [...ids].every((id) => resultIds.has(id))
          reason = restorable ? 'appended' : 'group'
        } else {
          reason = missing > 0 ? 'missing' : 'group'
        }
        deleted.push({
          tombstoneSeq: group.tombstoneSeq,
          targetSeqs: [...group.targetSeqs],
          count: group.targetSeqs.length,
          items: known.map((event) => {
            const message = event.type === 'user/message' ? event.data : event.data?.message
            return {
              seq: event.seq,
              role: roleOf(event),
              preview: previewOf(message),
              time: event.time,
            }
          }),
          missing,
          restorable,
          reason,
        })
      }
      return { items, deleted }
    }

    function formatTime(time, locale) {
      if (!Number.isFinite(time)) return ''
      try {
        return new Date(time).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
      } catch (_error) {
        return ''
      }
    }

    /**
     * Expand one selection the way the Host deletion planner will: deleting an
     * assistant message takes its tool results along, and deleting a tool result
     * takes the owning assistant message and its sibling results along.
     * @returns the full set of seqs the Host would remove.
     */
    function expansionFor(items, selectedSeqs) {
      const bySeq = new Map(items.map((item) => [item.seq, item]))
      const chosen = new Set(selectedSeqs)
      const takeGroup = (assistant) => {
        chosen.add(assistant.seq)
        for (const sibling of items) {
          if (sibling.role === 'tool' && sibling.toolCallId !== undefined
            && assistant.callIds !== undefined && assistant.callIds.includes(sibling.toolCallId)) {
            chosen.add(sibling.seq)
          }
        }
      }
      for (const seq of selectedSeqs) {
        const item = bySeq.get(seq)
        if (item === undefined) continue
        if (item.role === 'tool' && item.toolCallId !== undefined) {
          for (const candidate of items) {
            if (candidate.role === 'assistant' && candidate.callIds !== undefined
              && candidate.callIds.includes(item.toolCallId)) {
              takeGroup(candidate)
            }
          }
        } else if (item.role === 'assistant' && item.callIds !== undefined && item.callIds.length > 0) {
          takeGroup(item)
        }
      }
      return chosen
    }

    function ContextManagerButton({ sessionId, manager, t }) {
      const state = useManagerState(manager)
      const translate = typeof t === 'function' ? t : manager.translate
      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'button',
          {
            type: 'button',
            className: 'dshmm-btn',
            title: translate('open'),
            'aria-label': translate('open'),
            'data-open': state.open ? 'true' : 'false',
            onClick: () => {
              if (sessionId === undefined) return
              manager.open(sessionId)
            },
          },
          h(IconList),
        ),
      )
    }

    /**
     * Card styling for the transcript recall node.
     *
     * The modal stylesheet is only mounted while the dialog is open, so the
     * chat card carries its own style block; it leaves with the component. Only
     * `--dsw-alias-*` theme tokens are used, like the rest of the plugin.
     */
    const RECALL_CSS = `
.dshmm-recall{display:flex;flex-direction:column;gap:6px;margin:4px 0;padding:8px 12px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);font-family:inherit;min-width:0}
.dshmm-recallRow{display:flex;align-items:center;gap:12px;min-width:0}
.dshmm-recallMain{flex:auto;min-width:0}
.dshmm-recallTitle{font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.dshmm-recallIcon{margin-right:4px;color:var(--dsw-alias-label-secondary)}
.dshmm-recall[data-phase="pending"] .dshmm-recallTitle{color:var(--dsw-alias-state-warn-primary)}
.dshmm-recallMeta{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshmm-recallError{margin-top:2px;font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}
.dshmm-recallDetail{display:flex;flex-direction:column;gap:2px;padding:6px 8px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshmm-recallDetailHead{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dshmm-recallDetailRow{font-variant-numeric:tabular-nums}
.dshmm-recall .dshmm-restore{appearance:none;border:0;border-radius:6px;padding:4px 10px;font:inherit;font-size:11px;line-height:16px;cursor:pointer;background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent);color:var(--dsw-alias-state-success-primary);white-space:nowrap;flex:none}
.dshmm-recall .dshmm-restore:hover{background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 22%, transparent)}
.dshmm-recall .dshmm-restore:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-recall .dshmm-restore:disabled{opacity:.55;cursor:default}
.dshmm-recall .dshmm-recallToggle{appearance:none;border:0;border-radius:6px;padding:4px 6px;font:inherit;font-size:11px;line-height:16px;cursor:pointer;background:transparent;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:none}
.dshmm-recall .dshmm-recallToggle:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-recall .dshmm-recallToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
@media (max-width:520px){.dshmm-recallRow{gap:8px}.dshmm-recall{padding:6px 10px}}
`

    /**
     * Render one recall card in the chat transcript.
     *
     * Two phases share one component: `pending` mirrors a queued durable record
     * (visible the moment the command returns, even while the session is idle),
     * `deleted` mirrors one folded deletion batch whose tombstones still own a
     * surface slot. A deleted batch renders as ONE collapsed row no matter how
     * many tombstones it carries — a clean pass over a long turn used to stack a
     * card per tombstone and flood the transcript — and expands on demand into
     * its per-tombstone detail. The restore button queues the whole restorable
     * part of the batch at once and stays honest about the queue: a successful
     * command disables the button instead of hiding the card, because the actual
     * restore only lands on the next turn. A failed command shows the Host
     * result text in place.
     */
    function RecallCardNodeView({ node, t, recall }) {
      const card = node?.data
      const [status, setStatus] = useState('idle') // idle | busy | queued | error
      const [failure, setFailure] = useState(undefined)
      // Collapsed by default: the batch detail is one click away, the row is not.
      const [expanded, setExpanded] = useState(false)
      const translate = typeof t === 'function' ? t : (key) => key
      if (card === undefined || card === null) return null
      const phase = card.phase === 'pending' ? 'pending' : 'deleted'
      // The group contract is read defensively: a card folded by an older window
      // shape (single tombstone) must still render instead of throwing inside the
      // transcript renderer.
      const groupCount = Number.isSafeInteger(card.groupCount) && card.groupCount > 0 ? card.groupCount : 1
      const totalCount = Number.isSafeInteger(card.totalCount)
        ? card.totalCount
        : (Number.isSafeInteger(card.count) ? card.count : 0)
      const tombstoneSeqs = (Array.isArray(card.tombstoneSeqs) ? card.tombstoneSeqs : [card.headSeq])
        .filter((seq) => Number.isSafeInteger(seq))
      const restorableSeqs = (Array.isArray(card.restorableSeqs) ? card.restorableSeqs : [])
        .filter((seq) => Number.isSafeInteger(seq))
      // Only the restorable part is queued: a tombstone the fold refused would
      // make the batch fail as a whole, so a partial batch restores what it can.
      const restoreSeqs = restorableSeqs.length > 0
        ? restorableSeqs
        : (tombstoneSeqs.length > 0 ? tombstoneSeqs : [card.headSeq])
      const partial = card.partial === true || (groupCount > 1 && restorableSeqs.length < groupCount)
      const queued = status === 'queued' || card.pendingRestore === true
      const busy = status === 'busy'
      const disabled = phase === 'pending' || card.restorable !== true || queued || busy
      const reasonKey = card.reason === 'appended'
        ? 'restoreAppended'
        : card.reason === 'tool'
          ? 'unrestorableTool'
          : card.reason === 'missing'
            ? 'contentNotLoaded'
            : card.reason === 'group'
              ? 'unrestorableGroup'
              : undefined
      const title = phase === 'pending'
        ? translate('recallPending', { count: card.count })
        : translate('recallTitle', { count: totalCount })
      const groups = phase === 'deleted' && groupCount > 1
        ? translate('recallGroups', { count: groupCount })
        : undefined
      const buttonLabel = queued
        ? translate('recallQueued')
        : card.restorable !== true
          ? translate('recallUnrestorable')
          : translate('recallRestore')
      const restoreLabelOf = (seq) => (restorableSeqs.includes(seq)
        ? translate('recallRestore')
        : (reasonKey !== undefined ? translate(reasonKey) : translate('recallUnrestorable')))
      const onRestore = async () => {
        if (disabled) return
        setStatus('busy')
        setFailure(undefined)
        try {
          const execution = await recall.restore(restoreSeqs)
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'error') {
            setStatus('error')
            setFailure(typeof result.text === 'string' && result.text.length > 0 ? result.text : translate('failed'))
            return
          }
          // Do not optimistically hide the card: the tombstone disappears only
          // once the Host replays the restore on the next turn.
          setStatus('queued')
        } catch (error) {
          setStatus('error')
          setFailure(error instanceof Error ? error.message : String(error))
        }
      }
      return h(
        'div',
        {
          className: 'dshmm-recall',
          'data-phase': phase,
          'data-recall-seq': card.headSeq ?? card.recordSeq,
          'data-expanded': expanded ? 'true' : 'false',
        },
        h('style', null, RECALL_CSS),
        h(
          'div',
          { className: 'dshmm-recallRow' },
          h(
            'div',
            { className: 'dshmm-recallMain' },
            h(
              'div',
              { className: 'dshmm-recallTitle' },
              phase === 'deleted' ? h('span', { className: 'dshmm-recallIcon', 'aria-hidden': 'true' }, '↩') : null,
              title,
              groups === undefined ? null : ` ${groups}`,
            ),
            phase === 'deleted' && partial
              ? h('div', { className: 'dshmm-recallMeta' }, translate('recallPartial', { done: restorableSeqs.length, total: groupCount }))
              : null,
            phase === 'deleted' && card.restorable !== true && reasonKey !== undefined
              ? h('div', { className: 'dshmm-recallMeta' }, translate(reasonKey))
              : null,
            failure === undefined ? null : h('div', { className: 'dshmm-recallError', role: 'status' }, failure),
          ),
          phase === 'pending'
            ? null
            : h(
              'button',
              {
                type: 'button',
                className: 'dshmm-restore',
                disabled,
                onClick: onRestore,
              },
              buttonLabel,
            ),
          phase === 'pending'
            ? null
            : h(
              'button',
              {
                type: 'button',
                className: 'dshmm-recallToggle',
                'aria-expanded': expanded ? 'true' : 'false',
                'aria-label': expanded ? translate('recallCollapse') : translate('recallExpand'),
                title: expanded ? translate('recallCollapse') : translate('recallExpand'),
                onClick: () => setExpanded((value) => !value),
              },
              expanded ? '▾' : '▸',
            ),
        ),
        phase === 'deleted' && expanded
          ? h(
            'div',
            { className: 'dshmm-recallDetail' },
            typeof card.batchId === 'string' && card.batchId.length > 0
              ? h('div', { className: 'dshmm-recallDetailHead' }, translate('batchLabel', { id: card.batchId.slice(0, 8) }))
              : null,
            tombstoneSeqs.map((seq) => h(
              'div',
              { className: 'dshmm-recallDetailRow', key: `tomb:${seq}` },
              `#${seq}`,
              ' · ',
              restoreLabelOf(seq),
            )),
          )
          : null,
      )
    }

    function ManagerDialog({ manager, sessionId, locale, t, onBackdrop }) {
      const window = useSessionWindow(manager.sessions, sessionId)
      const folded = useMemo(() => foldEntries(window.entries), [window])
      const items = folded.items
      // Recall cards are folded from the same window as the transcript cards:
      // the queued rows and the transcript cards share one source of truth.
      const recallFold = useMemo(() => ({
        surfaced: surfacedRecallCards(window.entries),
        pending: pendingRecallCards(window.entries),
      }), [window])
      const pendingGroups = recallFold.pending.groups
      // A batch caught mid-replay can show both its queued record and the
      // tombstone the Host just wrote; prefer the queued row so one action
      // never renders twice.
      const pendingBatchIds = useMemo(() => {
        const ids = new Set()
        for (const group of pendingGroups) {
          if (typeof group.batchId === 'string' && group.batchId.length > 0) ids.add(group.batchId)
        }
        return ids
      }, [pendingGroups])
      // Every tombstone of a folded batch resolves to the same card: the modal
      // lists one deleted row per tombstone, the transcript one card per batch.
      const cardOfTombstone = useMemo(() => {
        const bySeq = new Map()
        for (const card of recallFold.surfaced.cards.values()) {
          if (Number.isSafeInteger(card.headSeq)) bySeq.set(card.headSeq, card)
          for (const seq of Array.isArray(card.tombstoneSeqs) ? card.tombstoneSeqs : []) bySeq.set(seq, card)
        }
        return bySeq
      }, [recallFold])
      const deleted = pendingBatchIds.size === 0
        ? folded.deleted
        : folded.deleted.filter((group) => {
          // The transcript card is folded per batch and keyed by the head
          // tombstone, while the dialog keeps one deleted row per tombstone, so
          // resolve a member seq back to its batch card before comparing.
          const card = cardOfTombstone.get(group.tombstoneSeq)
          return !(card !== undefined && typeof card.batchId === 'string' && pendingBatchIds.has(card.batchId))
        })
      const [selectedItems, setSelectedItems] = useState(() => new Set())
      const [selectedDeleted, setSelectedDeleted] = useState(() => new Set())
      const [selectedTurnSet, setSelectedTurnSet] = useState(() => new Set())
      const [pending, setPending] = useState(undefined)
      const [status, setStatus] = useState(undefined)
      const [busy, setBusy] = useState(false)
      const listRef = useRef(null)
      const panelRef = useRef(null)
      // The per-message list is secondary to the turns view; start collapsed.
      const [currentCollapsed, setCurrentCollapsed] = useState(true)
      const [cleanBudget, setCleanBudget] = useState('20000')
      const [roleFilter, setRoleFilter] = useState('all')
      const [autoBrief, setAutoBrief] = useState(undefined)
      const [autoBusy, setAutoBusy] = useState(false)

      const refreshAutoBrief = useCallback(async () => {
        try {
          const execution = await manager.executeCommand(sessionId, '/ctxmgr auto brief')
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'success' && typeof result.text === 'string') {
            setAutoBrief(result.text)
          }
        } catch (_error) {
          // Quiet by design: without the brief the muted line simply stays hidden.
        }
      }, [manager, sessionId])

      useEffect(() => {
        refreshAutoBrief()
      }, [refreshAutoBrief])

      const toggleAuto = async () => {
        if (busy || autoBusy || autoBrief === undefined) return
        setAutoBusy(true)
        try {
          const execution = await manager.executeCommand(sessionId, '/ctxmgr auto toggle')
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'error') {
            setStatus({ kind: 'error', text: typeof result.text === 'string' && result.text.length > 0 ? result.text : t('failed') })
          }
          await refreshAutoBrief()
        } catch (_error) {
          // Quiet by design: a transport failure does not interrupt the dialog.
        } finally {
          setAutoBusy(false)
        }
      }

      useEffect(() => {
        const panel = panelRef.current
        if (panel !== null && typeof panel.focus === 'function') panel.focus()
        const list = listRef.current
        if (list !== null) list.scrollTop = list.scrollHeight
      }, [])

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (busy) return
          event.stopPropagation()
          manager.close()
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => { document.removeEventListener('keydown', onKeyDown, true) }
      }, [manager, busy])

      const totalTokens = items.reduce((sum, item) => sum + (item.tokens ?? 0), 0)
      // Filtering is a view concern only: selection, token totals and the Host
      // planner still see the complete list.
      const visibleItems = roleFilter === 'all' ? items : items.filter((item) => item.role === roleFilter)
      const currentSelectedSeqs = items.filter((item) => selectedItems.has(item.seq)).map((item) => item.seq)
      const restorableDeleted = deleted.filter((group) => group.restorable)
      const deletedSelectedSeqs = restorableDeleted
        .filter((group) => selectedDeleted.has(group.tombstoneSeq))
        .map((group) => group.tombstoneSeq)
      const allCurrentSelected = items.length > 0 && currentSelectedSeqs.length === items.length
      const allDeletedSelected = restorableDeleted.length > 0 && deletedSelectedSeqs.length === restorableDeleted.length

      // Conversation turns, oldest first; the newest turn with content is the
      // one still in progress, so deleting it is applied on the next turn.
      const turnGroups = useMemo(() => {
        const byTurn = new Map()
        for (const item of items) {
          const group = byTurn.get(item.turn) ?? { turn: item.turn, items: [], tokens: 0 }
          group.items.push(item)
          group.tokens = (group.tokens ?? 0) + (item.tokens ?? 0)
          byTurn.set(item.turn, group)
        }
        return [...byTurn.values()].sort((a, b) => a.turn - b.turn)
      }, [items])
      const lastTurn = turnGroups.length > 0 ? turnGroups[turnGroups.length - 1].turn : undefined
      const selectedTurns = turnGroups
        .filter((group) => selectedTurnSet.has(group.turn))
        .map((group) => group.turn)
      const allTurnsSelected = turnGroups.length > 0 && selectedTurns.length === turnGroups.length

      const toggleCurrent = (seq, checked) => {
        setSelectedItems((current) => {
          const next = new Set(current)
          if (checked) next.add(seq)
          else next.delete(seq)
          return next
        })
      }
      const toggleTurn = (turn, checked) => {
        setSelectedTurnSet((current) => {
          const next = new Set(current)
          if (checked) next.add(turn)
          else next.delete(turn)
          return next
        })
      }
      const toggleAllTurns = () => {
        setSelectedTurnSet(allTurnsSelected ? new Set() : new Set(turnGroups.map((group) => group.turn)))
      }
      const toggleDeleted = (tombstoneSeq, checked) => {
        setSelectedDeleted((current) => {
          const next = new Set(current)
          if (checked) next.add(tombstoneSeq)
          else next.delete(tombstoneSeq)
          return next
        })
      }
      const toggleAllCurrent = () => {
        setSelectedItems(allCurrentSelected ? new Set() : new Set(items.map((item) => item.seq)))
      }
      const toggleAllDeleted = () => {
        setSelectedDeleted(allDeletedSelected ? new Set() : new Set(restorableDeleted.map((group) => group.tombstoneSeq)))
      }

      const run = async (kind, seqs) => {
        if (busy || seqs.length === 0) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const execution = await manager.executeCommand(sessionId, `/ctxmgr ${kind} ${seqs.join(',')}`)
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'error') {
            setStatus({ kind: 'error', text: result.text || t('failed') })
            return
          }
          const fallback = kind === 'restore'
            ? t('restoreQueued', { count: seqs.length })
            : kind === 'deleteturn'
              ? t('turnsDeleted', { count: seqs.length })
              : t('deleted', { count: seqs.length })
          const text = result !== undefined && result !== null && result.kind === 'success' ? result.text : undefined
          setStatus({ kind: 'success', text: text || fallback })
          if (kind === 'delete') setSelectedItems(new Set())
          else if (kind === 'deleteturn') setSelectedTurnSet(new Set())
          else setSelectedDeleted(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runClean = async (targetTokens, options) => {
        if (busy || !Number.isSafeInteger(targetTokens) || targetTokens <= 0) return
        const dryRun = options?.dryRun === true
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const execution = await manager.executeCommand(
            sessionId,
            `/ctxmgr clean ${targetTokens}${dryRun ? ' --dry-run' : ''}`,
          )
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'error') {
            setStatus({ kind: 'error', text: result.text || t('failed') })
            return
          }
          const text = result !== undefined && result !== null && result.kind === 'success' ? result.text : undefined
          if (dryRun) {
            // Preview deletes nothing, so the selection must survive.
            setStatus({ kind: 'success', text: text || t('cleanPreviewDone', { tokens: targetTokens.toLocaleString('en-US') }) })
            return
          }
          setStatus({ kind: 'success', text: text || t('cleaned', { tokens: targetTokens.toLocaleString('en-US') }) })
          setSelectedItems(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runUndo = async () => {
        if (busy) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const execution = await manager.executeCommand(sessionId, '/ctxmgr undo-batch')
          const result = execution?.result !== undefined ? execution.result : execution
          if (result !== undefined && result !== null && result.kind === 'error') {
            setStatus({ kind: 'error', text: result.text || t('failed') })
            return
          }
          const text = result !== undefined && result !== null && result.kind === 'success' ? result.text : undefined
          setStatus({ kind: 'success', text: text || t('undoDone') })
          setSelectedDeleted(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const confirmPending = () => {
        if (pending === undefined) return
        run(pending.kind === 'turns' ? 'deleteturn' : 'delete', pending.seqs)
      }

      const renderCurrent = (item) => h(
        'div',
        { className: 'dshmm-row', key: item.seq, 'data-role': item.role },
        h(
          'label',
          { className: 'dshmm-checkWrap' },
          h('input', {
            type: 'checkbox',
            className: 'dshmm-check',
            checked: selectedItems.has(item.seq),
            disabled: busy,
            'aria-label': `Select #${item.seq}`,
            onChange: (event) => toggleCurrent(item.seq, event.target.checked),
          }),
        ),
        h('span', { className: 'dshmm-role' }, t(item.role)),
        item.role === 'user'
          ? h('span', { className: 'dshmm-chip dshmm-chipProtect', title: t('protectedUser') }, t('protectedChip'))
          : null,
        h(
          'div',
          { className: 'dshmm-main' },
          h(
            'div',
            { className: 'dshmm-preview', title: item.preview || undefined },
            item.preview || t('emptyMessage'),
          ),
          h(
            'div',
            { className: 'dshmm-meta' },
            `#${item.seq}`,
            ' · ',
            formatTime(item.time, locale),
            item.turn > 0 ? ` · T${item.turn}S${item.step}` : '',
            item.tokens !== undefined && Number.isFinite(item.tokens)
              ? ` · ${t('tokenSuffix', { tokens: Math.round(item.tokens).toLocaleString('en-US') })}`
              : '',
          ),
        ),
        h(
          'div',
          { className: 'dshmm-actions' },
          h(
            'button',
            {
              type: 'button',
              className: 'dshmm-iconbtn',
              title: t('delete'),
              'aria-label': t('delete'),
              disabled: busy,
              onClick: () => {
                setPending({ kind: 'msgs', seqs: [item.seq], total: expansionFor(items, [item.seq]).size })
                setStatus(undefined)
              },
            },
            h(IconTrash),
          ),
        ),
      )

      const renderTurn = (group) => {
        const own = group.items.find((item) => item.role === 'user')
        const preview = (own ?? group.items[0])?.preview ?? ''
        const inProgress = group.turn === lastTurn
        return h(
          'div',
          { className: 'dshmm-row', key: `turn-${group.turn}`, 'data-role': 'user' },
          h(
            'label',
            { className: 'dshmm-checkWrap' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: selectedTurnSet.has(group.turn),
              disabled: busy,
              'aria-label': `Select turn ${group.turn}`,
              onChange: (event) => toggleTurn(group.turn, event.target.checked),
            }),
          ),
          h('span', { className: 'dshmm-role' }, t('turnBadge', { turn: group.turn })),
          h(
            'div',
            { className: 'dshmm-main' },
            h(
              'div',
              { className: 'dshmm-preview', title: preview || undefined },
              preview || t('noUserMessage'),
            ),
            h(
              'div',
              { className: 'dshmm-meta' },
              t('turnMeta', { count: group.items.length }),
              ` · ${t('tokenSuffix', { tokens: group.tokens.toLocaleString('en-US') })}`,
              inProgress ? ` · ${t('inProgressNote')}` : '',
            ),
          ),
          h(
            'div',
            { className: 'dshmm-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'dshmm-iconbtn',
                title: t('deleteTurn'),
                'aria-label': t('deleteTurn'),
                disabled: busy,
                onClick: () => {
                  setPending({ kind: 'turns', seqs: [group.turn] })
                  setStatus(undefined)
                },
              },
              h(IconTrash),
            ),
          ),
        )
      }

      const renderDeleted = (group) => {
        const first = group.items[0]
        const recalled = Array.isArray(group.recall) ? group.recall : []
        const summary = first === undefined && recalled.length > 0
          ? `${t('recallChip', { seq: recalled[0].seq })} · ${recalled[0].preview || t('emptyMessage')}`
          : group.count === 1
            ? first === undefined
              ? `#${group.targetSeqs[0]} · ${t('contentNotLoaded')}`
              : `${t(first.role)} · ${first.preview || t('emptyMessage')}`
            : `${t('deletedGroup')} · ${group.count}${first !== undefined && first.preview ? ` · ${first.preview}` : ''}`
        const reasonKey = group.reason === 'appended'
          ? 'restoreAppended'
          : group.reason === 'tool'
            ? 'unrestorableTool'
            : group.reason === 'missing'
              ? 'contentNotLoaded'
              : group.reason === 'group'
                ? 'unrestorableGroup'
                : undefined
        return h(
          'div',
          { className: 'dshmm-row dshmm-deletedRow', key: group.tombstoneSeq, 'data-role': first?.role },
          h(
            'label',
            { className: 'dshmm-checkWrap' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: selectedDeleted.has(group.tombstoneSeq),
              disabled: busy || !group.restorable,
              'aria-label': `Select deleted #${group.tombstoneSeq}`,
              onChange: (event) => toggleDeleted(group.tombstoneSeq, event.target.checked),
            }),
          ),
          h('span', { className: 'dshmm-role' }, first === undefined ? '—' : t(first.role)),
          h(
            'div',
            { className: 'dshmm-main' },
            h(
              'div',
              { className: 'dshmm-preview', title: first?.preview || undefined },
              summary,
            ),
            h(
              'div',
              { className: 'dshmm-meta' },
              t('deletedRecord', { seq: group.tombstoneSeq }),
              typeof group.batchId === 'string' ? ` · ${t('batchLabel', { id: group.batchId.slice(0, 8) })}` : '',
              reasonKey === undefined ? '' : ` · ${t(reasonKey)}`,
            ),
          ),
          h(
            'div',
            { className: 'dshmm-actions' },
            group.restorable
              ? h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-restore',
                  disabled: busy,
                  onClick: () => run('restore', [group.tombstoneSeq]),
                },
                t('restore'),
              )
              : h('span', { className: 'dshmm-reason' }, t(reasonKey || 'unavailable')),
          ),
        )
      }

      const pendingOpLabel = (op) => {
        if (op === 'clean') return t('pendingOpClean')
        if (op === 'restore') return t('restoreQueuedBadge')
        if (op === 'delete-turn') return t('pendingOpDeleteTurn')
        return t('pendingOpDelete')
      }

      // A queued row is read-only: the tombstone does not exist yet, so the
      // Host would silently skip a restore of it. It disappears on its own
      // once the next turn replays the queue and acknowledges the records.
      const renderPending = (group) => h(
        'div',
        {
          className: 'dshmm-row dshmm-deletedRow',
          key: `pending:${group.recordSeq}`,
          'data-pending': 'true',
        },
        h(
          'label',
          { className: 'dshmm-checkWrap' },
          h('input', {
            type: 'checkbox',
            className: 'dshmm-check',
            checked: false,
            disabled: true,
            'aria-label': t('pendingRow'),
          }),
        ),
        h('span', { className: 'dshmm-deletedChip' }, pendingOpLabel(group.op)),
        h(
          'div',
          { className: 'dshmm-main' },
          h('div', { className: 'dshmm-preview' }, t('turnMeta', { count: group.targetSeqs.length })),
          h(
            'div',
            { className: 'dshmm-meta' },
            t('deletedRecord', { seq: group.recordSeq }),
            typeof group.batchId === 'string' ? ` · ${t('batchLabel', { id: group.batchId.slice(0, 8) })}` : '',
          ),
        ),
        h('div', { className: 'dshmm-actions' }, h('span', { className: 'dshmm-reason' }, t('pendingRow'))),
      )

      const sectionHeader = (title, count, allSelected, onToggleAll, actions, selectable, collapse) => h(
        'div',
        { className: 'dshmm-section' },
        selectable
          ? h(
            'label',
            { className: 'dshmm-selectAll' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: allSelected,
              disabled: busy || count === 0,
              onChange: onToggleAll,
            }),
            allSelected ? t('clearSelection') : t('selectAll'),
          )
          : null,
        collapse === undefined
          ? h('span', { className: 'dshmm-sectionTitle' }, title)
          : h(
            'button',
            {
              type: 'button',
              className: 'dshmm-sectionToggle',
              title: collapse.collapsed ? t('expandSection') : t('collapseSection'),
              'aria-label': collapse.collapsed ? t('expandSection') : t('collapseSection'),
              'aria-expanded': collapse.collapsed ? 'false' : 'true',
              onClick: collapse.onToggle,
            },
            h('span', { className: 'dshmm-chevron' }, collapse.collapsed ? '▸' : '▾'),
            h('span', { className: 'dshmm-sectionTitle' }, title),
          ),
        h('span', { className: 'dshmm-sectionCount' }, String(count)),
        h('div', { className: 'dshmm-sectionActions' }, actions),
      )

      return h(
        'div',
        {
          className: 'dshmm-backdrop',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !busy) onBackdrop()
          },
        },
        h(
          'div',
          {
            className: 'dshmm-panel',
            ref: panelRef,
            tabIndex: -1,
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': t('title'),
          },
          h(
            'div',
            { className: 'dshmm-head' },
            h(
              'div',
              { className: 'dshmm-titleRow' },
              h('h2', { className: 'dshmm-title' }, t('title')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-close',
                  title: t('close'),
                  'aria-label': t('close'),
                  disabled: busy,
                  onClick: () => manager.close(),
                },
                h(IconClose),
              ),
            ),
            h('p', { className: 'dshmm-subtitle' }, t('subtitle')),
            h(
              'div',
              { className: 'dshmm-filterbar' },
              h('span', { className: 'dshmm-filterLabel' }, t('filterLabel')),
              h(
                'select',
                {
                  className: 'dshmm-select',
                  value: roleFilter,
                  disabled: busy,
                  'aria-label': t('filterLabel'),
                  onChange: (event) => setRoleFilter(event.target.value),
                },
                h('option', { value: 'all' }, t('filterAll')),
                ['user', 'assistant', 'tool', 'context'].map((role) => h(
                  'option',
                  { key: role, value: role },
                  t('filterRole', { role: t(role) }),
                )),
              ),
              roleFilter === 'all'
                ? null
                : h('span', { className: 'dshmm-filterCount' }, t('filterCount', { shown: visibleItems.length, total: items.length })),
            ),
            h(
              'div',
              { className: 'dshmm-cleanbar' },
              h('span', { className: 'dshmm-cleanlabel' }, t('cleanHint')),
              h('input', {
                type: 'number',
                min: 1,
                step: 1000,
                className: 'dshmm-cleaninput',
                value: cleanBudget,
                disabled: busy,
                'aria-label': t('cleanBudget'),
                placeholder: t('cleanBudget'),
                onChange: (event) => setCleanBudget(event.target.value),
              }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-small',
                  disabled: busy,
                  onClick: () => {
                    const budget = Number.parseInt(cleanBudget, 10)
                    if (!Number.isSafeInteger(budget) || budget <= 0) {
                      setStatus({ kind: 'error', text: t('cleanInvalid') })
                      return
                    }
                    runClean(budget)
                  },
                },
                t('cleanSelected', { count: cleanBudget }),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-small',
                  disabled: busy,
                  onClick: () => {
                    const budget = Number.parseInt(cleanBudget, 10)
                    if (!Number.isSafeInteger(budget) || budget <= 0) {
                      setStatus({ kind: 'error', text: t('cleanInvalid') })
                      return
                    }
                    runClean(budget, { dryRun: true })
                  },
                },
                t('cleanPreview'),
              ),
            ),
          ),
          status === undefined
            ? null
            : h(
              'div',
              { className: 'dshmm-banner', 'data-kind': status.kind, role: 'status' },
              status.text,
            ),
          pending === undefined
            ? null
            : h(
              'div',
              { className: 'dshmm-confirmBar' },
              h('span', null,
                pending.kind === 'turns'
                  ? t('confirmBatchTurns', { count: pending.seqs.length })
                  : t('confirmBatch', { count: pending.seqs.length }),
                pending.kind !== 'turns' && pending.total > pending.seqs.length
                  ? h('span', { className: 'dshmm-subtle' },
                    ` · ${t('confirmTotal', { count: pending.total })} · ${t('groupHint')}`)
                  : null,
              ),
              h(
                'div',
                { className: 'dshmm-confirmActions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshmm-small',
                    disabled: busy,
                    onClick: () => setPending(undefined),
                  },
                  t('cancel'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshmm-small',
                    'data-danger': 'true',
                    disabled: busy,
                    onClick: confirmPending,
                  },
                  t('confirmDelete'),
                ),
              ),
            ),
          h(
            'div',
            { className: 'dshmm-list', ref: listRef },
            window.entries.length === 0
              ? h('div', { className: 'dshmm-empty' }, t('notReady'))
              : items.length === 0 && deleted.length === 0 && pendingGroups.length === 0
                ? h('div', { className: 'dshmm-empty' }, t('empty'))
                : h(
                  React.Fragment,
                  null,
                  turnGroups.length === 0
                    ? null
                    : h(
                      React.Fragment,
                      null,
                      sectionHeader(
                        t('turnsSection'),
                        turnGroups.length,
                        allTurnsSelected,
                        toggleAllTurns,
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dshmm-small',
                            'data-danger': 'true',
                            disabled: busy || selectedTurns.length === 0,
                            onClick: () => setPending({ kind: 'turns', seqs: selectedTurns }),
                          },
                          t('deleteSelected', { count: selectedTurns.length }),
                        ),
                        true,
                      ),
                      turnGroups.map(renderTurn),
                    ),
                  sectionHeader(
                    t('currentSection'),
                    items.length,
                    allCurrentSelected,
                    toggleAllCurrent,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dshmm-small',
                        'data-danger': 'true',
                        disabled: busy || currentSelectedSeqs.length === 0,
                        onClick: () => setPending({
                          kind: 'msgs',
                          seqs: currentSelectedSeqs,
                          total: expansionFor(items, currentSelectedSeqs).size,
                        }),
                      },
                      t('deleteSelected', { count: currentSelectedSeqs.length }),
                    ),
                    true,
                    { collapsed: currentCollapsed, onToggle: () => setCurrentCollapsed((value) => !value) },
                  ),
                  items.length === 0
                    ? h('div', { className: 'dshmm-empty' }, t('empty'))
                    : currentCollapsed
                      ? null
                      : visibleItems.length === 0
                        ? h('div', { className: 'dshmm-empty' }, t('filterEmpty'))
                        : visibleItems.map(renderCurrent),

                  pendingGroups.length === 0
                    ? null
                    : h(
                      React.Fragment,
                      null,
                      sectionHeader(t('pendingSection'), pendingGroups.length, false, undefined, null, false),
                      h('div', { className: 'dshmm-banner' }, t('pendingHint')),
                      pendingGroups.map(renderPending),
                    ),

                  deleted.length === 0
                    ? null
                    : h(
                      React.Fragment,
                      null,
                      sectionHeader(
                        t('deletedSection'),
                        deleted.length,
                        allDeletedSelected,
                        toggleAllDeleted,
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dshmm-small',
                            disabled: busy || deletedSelectedSeqs.length === 0,
                            onClick: () => run('restore', deletedSelectedSeqs),
                          },
                          t('restoreSelected', { count: deletedSelectedSeqs.length }),
                        ),
                        restorableDeleted.length > 0,
                      ),
                      deleted.map(renderDeleted),
                    ),
                ),
          ),
          h(
            'div',
            { className: 'dshmm-foot' },
            h(
              'span',
              { className: 'dshmm-footCount' },
              busy
                ? t('busy')
                : `${t('count', { count: items.length })} · ${t('totalTokens', { tokens: totalTokens.toLocaleString('en-US') })}${deleted.length > 0 ? ` · ${t('deletedSection')} ${deleted.length}` : ''}`,
            ),
            autoBrief === undefined
              ? null
              : h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-autoline',
                  disabled: busy || autoBusy,
                  title: t('autoToggleHint'),
                  'aria-label': t('autoToggleHint'),
                  onClick: toggleAuto,
                },
                autoBrief,
              ),
            deleted.length === 0
              ? null
              : h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-small',
                  disabled: busy,
                  onClick: runUndo,
                },
                t('undoLast'),
              ),
            h(
              'span',
              { className: 'dshmm-footHint' },
              t('hint'),
              ' ',
              h('span', { className: 'dshmm-code' }, t('usage')),
            ),
          ),
        ),
      )
    }

    function ManagerOverlay({ manager, t }) {
      const state = useManagerState(manager)
      const translate = typeof t === 'function' ? t : manager.translate
      const locale = manager.locale
      if (!state.open || state.sessionId === undefined) return null
      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(ManagerDialog, {
          key: state.sessionId,
          manager,
          sessionId: state.sessionId,
          locale,
          t: translate,
          onBackdrop: () => manager.close(),
        }),
      )
    }

    /** Definition kind of the transcript-hiding exclusive claim; registry kinds are global. */
    const TRANSCRIPT_HIDE_KIND = 'context-manager-transcript-hide'

    /**
     * View-node kind of the recall cards; keyed slot kinds are global too, so
     * namespace it against every other plugin's node renderers.
     */
    const RECALL_NODE_KIND = 'context-manager-recall'

    /**
     * Plugin record types that mirror the Host `syncTranscript` switch into the
     * session log: the current name and the pre-rename legacy one.
     */
    const TRANSCRIPT_SETTINGS_TYPES = new Set(['plugin:context-manager/settings', 'plugin:message-manager/settings'])

    /**
     * Read the `syncTranscript` switch from one session window.
     *
     * The Host mirrors its patch config into an append-only plugin record, so
     * the client has no other channel to learn the switch. The newest record
     * carrying a boolean `syncTranscript` wins; legacy record names stay
     * readable; no record (or only malformed ones) means the default: on.
     * @param entries - session window entries, durable and transient alike.
     * @returns whether deleted rows should also disappear from the transcript.
     */
    function readTranscriptSettings(entries) {
      let enabled = true
      let latestSeq = -1
      if (!Array.isArray(entries)) return enabled
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
        const event = entry.event
        if (event === null || typeof event !== 'object') continue
        if (!TRANSCRIPT_SETTINGS_TYPES.has(event.type)) continue
        const seq = event.seq
        const value = event.data?.syncTranscript
        // A malformed record changes nothing: only the owner validates the
        // payload, and guessing would let the two halves disagree.
        if (!Number.isSafeInteger(seq) || typeof value !== 'boolean') continue
        if (seq < latestSeq) continue
        latestSeq = seq
        enabled = value
      }
      return enabled
    }

    /**
     * Map one conversation event to the identity the transcript must hide.
     * O(1), allocation-free, and never throws: it runs on every assembly pass.
     * @param event - durable or transient conversation event.
     * @param ids - message UUIDs to hide.
     * @param callIds - tool-call ids to hide.
     * @returns the business identity to claim, or undefined when unrelated.
     */
    function transcriptHideKey(event, ids, callIds) {
      if (event === null || typeof event !== 'object') return undefined
      const type = event.type
      if (type === 'tool/call' || type === 'tool/result'
        || type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
        const callId = callIdOf(event)
        return callId !== undefined && callIds.has(callId) ? callId : undefined
      }
      if (type !== 'user/message' && type !== 'developer/message' && type !== 'assistant/message') return undefined
      const id = messageIdOf(event)
      return id !== undefined && ids.has(id) ? id : undefined
    }

    /**
     * Map one queued record to its recall-card claim.
     *
     * The queue stores one record per target; the fold groups them and keys
     * the card by the group head's record seq. Only that head claims a card,
     * so the rest of the batch keeps rendering as the plain log rows they are.
     * @param event - durable or transient conversation event.
     * @param cards - every recall card of the current refold, by anchor seq.
     * @returns the claim id for a queue head, or undefined.
     */
    function pendingCardKey(event, cards) {
      if (event === null || typeof event !== 'object') return undefined
      if (!RECALL_PENDING_TYPES.includes(event.type)) return undefined
      return cards.has(event.seq) ? `pending:${event.seq}` : undefined
    }

    /**
     * Build the exclusive Definition that claims the hidden rows and the
     * recall cards in one pass.
     *
     * One Definition carries both: a tombstone must be claimed exactly once, so
     * a second Definition claiming the same event would make the assembler
     * reject the window. `buildViewNode` decides per claim — a queued record or
     * an on-surface tombstone becomes a card, every other claimed event renders
     * no row at all. `start` and `update` carry a trivial state because the
     * folded sets, not the event stream, own the decision.
     * @param ids - message UUIDs to hide.
     * @param callIds - tool-call ids to hide.
     * @param cards - recall cards by anchor seq (queue head or tombstone).
     */
    function createTranscriptHideDefinition(ids, callIds, cards) {
      const cardMap = cards instanceof Map ? cards : new Map()
      return {
        kind: TRANSCRIPT_HIDE_KIND,
        target: 'chat',
        match(event) {
          try {
            // 1) A queued record claims one card at its batch head.
            const pendingKey = pendingCardKey(event, cardMap)
            if (pendingKey !== undefined) return { id: pendingKey, role: 'start', exclusive: true }
            // 2) A tombstone always claims its slot so buildViewNode can decide
            //    whether it still deserves a card (an assistant copy may have
            //    released it since the fold).
            if (isTombstone(event)) return { id: `tomb:${event.seq}`, role: 'start', exclusive: true }
            // 3) A hidden original row keeps its business identity claim.
            const id = transcriptHideKey(event, ids, callIds)
            return id === undefined ? null : { id, role: 'start', exclusive: true }
          } catch (_error) {
            // A Definition that throws during dispatch would break the whole
            // conversation; hiding nothing is the safe failure.
            return null
          }
        },
        start() { return true },
        update() { return true },
        buildViewNode(context) {
          const event = context?.start?.event
          if (event === undefined || event === null) return null
          const card = cardMap.get(event.seq)
          if (card === undefined) return null
          return {
            key: context.key,
            kind: RECALL_NODE_KIND,
            id: context.id,
            target: 'chat',
            anchorSeq: event.seq,
            location: context.start?.location ?? context.matches?.[0]?.location ?? { kind: 'unresolved' },
            visibility: 'visible',
            groupTree: 'turn',
            data: card,
          }
        },
      }
    }

    /**
     * Mount the resident child plugin that mirrors the surface into the transcript.
     *
     * It runs outside the dialog: one exclusive Definition follows the active
     * session window, re-registers only when the hidden signature changes, and
     * is disposed when the switch is off or nothing is hidden. `sessions` is
     * inherited from the parent plugin, while uiConversation and uiSession are
     * injected here so a missing service only disables this feature.
     */
    function transcriptHidePlugin() {
      return {
        name: 'context-manager:transcript-hide',
        inject: ['uiConversation', 'uiSession'],
        apply(inner) {
          inner.effect(() => {
            const warn = (message) => {
              inner.logger?.warn?.(`context-manager: ${message}`)
            }
            let disposed = false
            let binding
            let unsubscribeBinding
            let unsubscribeList
            let unsubscribeCurrent
            let disposeDefinition
            let appliedSignature = ''
            let signature = ''
            let hiddenIds = new Set()
            let hiddenCallIds = new Set()
            let cards = new Map()
            let cardSignature = ''
            let flushScheduled = false
            // Durable entries cached across appends: the shared helper still
            // folds the whole window (the turn gate and the chain walk need
            // it), but an append never re-materializes the concatenated window.
            let cachedEvents = []
            let cachedRevision = -1

            const durableEvents = (window) => {
              const change = window.change
              if (window.revision === cachedRevision + 1 && change !== undefined && change !== null
                && change.kind === 'append' && Array.isArray(change.entries)) {
                for (const entry of change.entries) {
                  if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
                  const event = entry.event
                  if (event === null || typeof event !== 'object' || !Number.isSafeInteger(event.seq)) continue
                  cachedEvents.push(event)
                }
                cachedRevision = window.revision
                return cachedEvents
              }
              cachedEvents = []
              const entries = Array.isArray(window.entries) ? window.entries : []
              for (const entry of entries) {
                if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
                const event = entry.event
                if (event === null || typeof event !== 'object' || !Number.isSafeInteger(event.seq)) continue
                cachedEvents.push(event)
              }
              cachedRevision = window.revision
              return cachedEvents
            }

            /**
             * Merge both card phases into one seq-keyed map.
             *
             * A deletion batch is one folded card anchored at its head tombstone
             * (`cards` is keyed by headSeq), a queued action one card at its head
             * record seq (`cards` keyed by recordSeq). A batch caught mid-replay
             * has its queued record and the tombstones it just produced in the
             * same window: the queued card wins by batchId so the transcript shows
             * the pending phase once instead of both phases for one action.
             */
            const foldRecallCards = (events) => {
              const surfaced = surfacedRecallCards(events)
              const pending = pendingRecallCards(events)
              const pendingBatchIds = new Set()
              for (const card of pending.cards.values()) {
                if (typeof card.batchId === 'string' && card.batchId.length > 0) pendingBatchIds.add(card.batchId)
              }
              const merged = new Map()
              for (const [seq, card] of surfaced.cards) {
                if (typeof card.batchId === 'string' && pendingBatchIds.has(card.batchId)) continue
                merged.set(seq, card)
              }
              for (const [seq, card] of pending.cards) merged.set(seq, card)
              return merged
            }

            /**
             * Card part of the registration signature.
             *
             * Cards replace rows, so a card that changes without a signature
             * change would stay stale: a copy restore only appends an
             * assistant record, yet it must drop the `restorable` card. The folded
             * batch fields decide the row text (`totalCount`, `groupCount`) and the
             * button state (`restorable`, `pendingRestore`), so all of them are
             * part of the signature; only the decision fields are listed — never
             * previews, and never the tombstone member list beyond its size.
             */
            const cardSignatureOf = (cardMap) => {
              const parts = []
              for (const seq of [...cardMap.keys()].sort((a, b) => a - b)) {
                const card = cardMap.get(seq)
                const anchor = card.headSeq ?? card.recordSeq
                const groups = card.groupCount ?? card.count
                const total = card.totalCount ?? card.count
                parts.push(`${card.phase}:${anchor}:${groups}:${total}:${card.restorable === true ? 1 : 0}:${card.pendingRestore === true ? 1 : 0}`)
              }
              return parts.join('|')
            }

            /** Registration signature; the empty string means "nothing to hide". */
            const signatureOf = () => {
              if (hiddenIds.size === 0 && hiddenCallIds.size === 0 && cardSignature === '') return ''
              const ids = [...hiddenIds].sort().join('\u0000')
              const callIds = [...hiddenCallIds].sort().join('\u0000')
              return `${ids}|${callIds}|${cardSignature}`
            }

            const releaseDefinition = () => {
              const previous = disposeDefinition
              disposeDefinition = undefined
              appliedSignature = ''
              if (previous === undefined) return
              try {
                previous()
              } catch (error) {
                warn(`transcript hide dispose failed: ${error instanceof Error ? error.message : String(error)}`)
              }
            }

            const flush = () => {
              flushScheduled = false
              if (disposed || signature === appliedSignature) return
              const next = signature
              releaseDefinition()
              if (next === '') return
              try {
                disposeDefinition = inner.uiConversation.events.register(
                  createTranscriptHideDefinition(hiddenIds, hiddenCallIds, cards),
                )
                appliedSignature = next
              } catch (error) {
                // Another plugin already owns the kind or the target: hide
                // nothing, warn once per signature, and keep the main plugin
                // alive. Recording the signature avoids a retry on every
                // window publish.
                appliedSignature = next
                warn(`transcript hide unavailable: ${error instanceof Error ? error.message : String(error)}`)
              }
            }

            const scheduleSync = () => {
              if (flushScheduled || disposed) return
              flushScheduled = true
              queueMicrotask(flush)
            }

            const refold = (window) => {
              if (disposed) return
              let enabled = true
              let folded = { ids: [], callIds: [] }
              let nextCards = new Map()
              try {
                const entries = Array.isArray(window.entries) ? window.entries : []
                enabled = readTranscriptSettings(entries)
                if (enabled) {
                  const events = durableEvents(window)
                  folded = hiddenTranscriptEntries(events)
                  nextCards = foldRecallCards(events)
                }
              } catch (error) {
                warn(`transcript hide fold failed: ${error instanceof Error ? error.message : String(error)}`)
                return
              }
              hiddenIds = new Set(folded.ids)
              hiddenCallIds = new Set(folded.callIds)
              cards = nextCards
              cardSignature = cardSignatureOf(cards)
              signature = signatureOf()
              scheduleSync()
            }

            const releaseBinding = () => {
              if (unsubscribeBinding !== undefined) {
                try { unsubscribeBinding() } catch (_error) { /* already released */ }
              }
              unsubscribeBinding = undefined
              binding = undefined
              cachedEvents = []
              cachedRevision = -1
              hiddenIds = new Set()
              hiddenCallIds = new Set()
              cards = new Map()
              cardSignature = ''
              signature = ''
              scheduleSync()
            }

            const holdBinding = (next) => {
              binding = next
              cachedEvents = []
              cachedRevision = -1
              const source = next.eventSource
              unsubscribeBinding = source.subscribe(() => {
                if (disposed || binding !== next) return
                try {
                  refold(source.getSnapshot())
                } catch (error) {
                  warn(`transcript hide window failed: ${error instanceof Error ? error.message : String(error)}`)
                }
              })
              refold(source.getSnapshot())
            }

            const readActiveSessionId = () => {
              const source = inner.uiSession?.adapter?.current
              if (source === undefined || source === null) return undefined
              const snapshot = typeof source.getSnapshot === 'function' ? source.getSnapshot() : source.value
              const key = snapshot?.key
              return typeof key === 'string' && key.length > 0 ? key : undefined
            }

            /**
             * Follow the active session only: the chat renders one session at a
             * time, so a fork child restores its own rows as soon as it becomes
             * active. Binding identity comparison covers generation swaps.
             */
            const reconcile = () => {
              if (disposed) return
              let next
              try {
                const sessionId = readActiveSessionId()
                next = sessionId === undefined ? undefined : inner.sessions.binding(sessionId)
              } catch (_error) {
                // A generation that ends between the read and the resolve
                // simply leaves nothing to watch; the next publish retries.
                next = undefined
              }
              if (next === binding) return
              releaseBinding()
              if (next !== undefined) holdBinding(next)
            }

            try {
              unsubscribeCurrent = inner.uiSession.adapter.current.subscribe(reconcile)
            } catch (error) {
              warn(`transcript hide cannot follow the active session: ${error instanceof Error ? error.message : String(error)}`)
            }
            try {
              unsubscribeList = inner.sessions.list.subscribe(reconcile)
            } catch (error) {
              warn(`transcript hide cannot follow the session list: ${error instanceof Error ? error.message : String(error)}`)
            }
            reconcile()

            return () => {
              disposed = true
              if (unsubscribeCurrent !== undefined) {
                try { unsubscribeCurrent() } catch (_error) { /* already released */ }
              }
              if (unsubscribeList !== undefined) {
                try { unsubscribeList() } catch (_error) { /* already released */ }
              }
              unsubscribeCurrent = undefined
              unsubscribeList = undefined
              releaseBinding()
              releaseDefinition()
            }
          }, 'context-manager: transcript hiding')
        },
      }
    }

    return {
      inject: ['slots', 'sessions', 'locale', 'remote', 'remote.commands', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'context-manager: locale dictionaries')
        const t = ctx.locale.bind(NS)
        const manager = createManager(ctx.sessions, ctx.remote)
        manager.translate = t
        manager.locale = ctx.locale.getLocale()?.active

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'context-manager',
            order: 20,
            locale: NS,
            inject: () => ({ manager }),
          },
          ContextManagerButton,
        ))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'context-manager',
            order: 100,
            locale: NS,
            inject: () => ({ manager }),
          },
          ManagerOverlay,
        ))

        // Recall cards are their own chat node kind: the queued record and the
        // folded deletion batch both render where the deletion happened, without
        // opening the dialog. The only official restore path is the Host command;
        // it takes a comma-separated seq list, so one click can queue a whole
        // batch — the Host applies the list as one action.
        ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
          {
            name: 'conversation.chat.node',
            key: RECALL_NODE_KIND,
            locale: NS,
            inject: (sessionId) => ({
              recall: {
                restore: (seqs) => {
                  const list = (Array.isArray(seqs) ? seqs : [seqs])
                    .filter((seq) => seq !== undefined && seq !== null && String(seq).length > 0)
                    .join(',')
                  return manager.executeCommand(sessionId, `/ctxmgr restore ${list}`)
                },
              },
            }),
          },
          RecallCardNodeView,
        ))

        // Resident: the transcript mirror must work without opening the dialog.
        ctx.plugin(transcriptHidePlugin())
      },
    }
  },
})
