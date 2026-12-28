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
const RECALL_PENDING_OPS = Object.freeze(['delete', 'clean', 'restore', 'delete-turn', 'lighten'])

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
      statVisible: '可见',
      statPinned: '锁定',
      statDeleted: '已删',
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
      noResponse: '未收到 Host 的确认结果（响应缺失或格式异常）；请刷新核对当前状态后再决定是否重试。',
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
      turnLockedChip: '含已锁定消息 · 整轮不可删',
      turnLockedHint: '本轮删除范围含已锁定消息 #{seqs}，请先解锁后再删除',
      noUserMessage: '（无用户提问）',
      turnMeta: '{count} 条',
      expandSection: '展开',
      collapseSection: '折叠',
      cleanSelected: '按 token 优化 ({count})',
      tokens: 'tokens（估算）',
      estimated: '估算值：ASCII 按 4 字符 ≈ 1 token、中日韩与全角字符约 1 字符 1 token，密集 JSON 仍是近似值',
      totalTokens: '当前总占用 ≈{tokens} tokens（估算）',
      cleanHint: '清理仅选取大体积工具/助手消息，按估算 token 降序，用户消息与最近 3 条受保护',
      autoSettings: '自动清理',
      autoOnShort: '已开启',
      autoOffShort: '已关闭',
      autoStateOn: '本会话：开启',
      autoStateOff: '本会话：关闭',
      autoStateOnGlobal: '全局默认：开启',
      autoStateOffGlobal: '全局默认：关闭',
      autoSourceSession: '本会话自定义',
      autoSourceGlobal: '跟随全局默认',
      autoFollowGlobal: '开关恢复跟随全局',
      autoEnable: '开启本会话自动清理',
      autoDisable: '关闭本会话自动清理',
      autoOffNote: '关闭只影响后续自动清理，已替换的结果不会自动恢复。',
      autoRules: '保留最近 {turns} 个有工具结果的轮次 · 仅清理至少 {chars} 字的结果',
      autoWindowNote: '轮数口径：只统计已结束且有工具结果的对话轮，纯文字回复、空轮或被中止的轮次不占名额；已清理的轮不会导致窗口往前滑。0 = 刚结束的一轮在下一次请求也可清。',
      autoTurnsLabel: '保留轮数',
      autoTurnsUnit: '轮',
      autoTurnsApply: '应用',
      autoTurnsPreset: '{count} 轮',
      autoTurnsReset: '恢复默认（{turns}）',
      autoTurnsCustomized: '本会话已自定义保留轮数',
      autoTurnsInvalid: '请输入 0–50 的整数',
      autoExcluded: '跳过这些工具：{tools}',
      autoPreviewAction: '预览下一轮（只读）',
      autoPreviewNote: '这是按当前会话估算的预览；设置或上下文变化后请重新预览。',
      autoRestoreBatch: '恢复这批自动清理（{count} 条）',
      autoHistoryLabel: '近期自动清理',
      autoHistoryRow: '#{seq} · {tool} · 原结果第 {original} 轮 → {applied}',
      autoAppliedAt: '第 {turn} 轮 / 第 {step} 步清理',
      autoAppliedUnknown: '清理时间未记录',
      statusUnavailable: '暂时无法读取清理状态。',
      retryStatus: '重新读取',
      batchHistory: '可撤销的手动批次',
      batchUndo: '撤销此批次',
      batchUndoThis: '撤销本次',
      batchWait: '尚未提供撤销；待生效的清理可在生效后撤销。',
      batchRow: '{operation} · #{id} · {count} 条可恢复',
      batchOps: '清理',
      batchDelete: '删除消息',
      batchDeleteTurn: '删除整轮',
      batchLighten: '轻量化',
      protectedUser: '用户消息受保护',
      filterLabel: '过滤',
      filterAll: '全部',
      filterRole: '只看 {role}',
      filterEmpty: '没有符合过滤条件的消息。',
      filterCount: '显示 {shown}/{total}',
      searchPlaceholder: '搜索序号、内容或工具名',
      searchLabel: '搜索消息',
      sortLabel: '排序',
      sortConversation: '对话顺序',
      sortTokensDesc: 'token 从高到低',
      sortTokensAsc: 'token 从低到高',
      toolFilterLabel: '工具',
      toolFilterAll: '全部工具',
      hiddenSelected: '另有 {count} 条已选不在当前视图',
      clearHiddenSelection: '清除隐藏选择',
      selectAllUnavailable: '当前没有可选中的可见行',
      toolNameMeta: '工具 {name}',
      protectedChip: '受保护',
      lockedChip: '已锁定',
      lockedHint: '已锁定：不会进入清理、轻量化或删除操作；解锁后恢复可选',
      pinnedRow: '已锁定，先解锁才能删除',
      pinThis: '锁定（清理、轻量化、删除都会跳过）',
      unpinThis: '解除锁定',
      pinPlaceholder: '占位符行不可锁定（请先恢复原内容）',
      pinnedBlocked: '消息已锁定，先解锁。',
      pinnedDone: '已锁定 #{seq}。',
      unpinnedDone: '已解除锁定 #{seq}。',
      cleanTitle: '清理工作台',
      cleanSummary: '策略：{strategy} · 预算 {budget} · 已锁定 {pinned}',
      cleanStrategy: '策略',
      cleanStrategy_space: '空间优先',
      cleanStrategy_balanced: '均衡',
      cleanStrategy_cache: '缓存优先',
      cleanStrategyNote_space: '空间优先：按整组可释放的估算 token 从大到小选，优先用更少的组释放更多空间。',
      cleanStrategyNote_balanced: '均衡：兼顾整组释放量与保留靠前内容，两项排名相加后从优选择。',
      cleanStrategyNote_cache: '缓存优先：优先清理靠后的组，让未变化的前缀尽量长（只按删除位置启发式估算，不估算真实缓存或账单）。',
      cleanPolicy: '预算清理以关联组为单位，保留用户消息、最近三条及已锁定消息。',
      cleanEstimateNote: '预算与释放量都是启发式估算，不是真实账单；预览与执行结果以 Host 原文为准。',
      cleanExecute: '执行清理',
      cleanExecuteHint: '按最近一次预览的计划执行一次（带 plan 校验）',
      cleanNeedPreview: '请先预览；预算或策略变化后需要重新预览',
      cleanPreviewResult: '预览结果（Host 原文）',
      cleanPreviewStale: '预算或策略已变化，请重新预览；当前预览不能再执行。',
      cleanPreviewConsumed: '这次预览已用于一次执行尝试；如需再次执行，请重新预览。',
      cleanNoPlan: '本次预览没有返回可执行的计划编号（例如当前没有可清理的组），因此只能查看、不能执行；调整预算或策略后可重新预览。',
      cleanPreviewNoText: 'Host 未返回预览文本，请重试。',
      recommendTitle: '规则建议',
      recommendLoad: '获取建议（只读）',
      recommendRefresh: '刷新建议',
      recommendEmpty: 'Host 未返回建议内容。',
      lighten: '轻量化这条工具结果',
      lightenModeLabel: '轻量化模式',
      lightenMode_metadata: 'metadata · 仅元数据（默认，最保守）',
      lightenMode_head: 'head · 保留开头最多 320 字符',
      lightenMode_edges: 'edges · 保留首尾各最多 160 字符',
      lightenHint: '只替换模型上下文里的工具结果文本，原始日志保留；可撤销/恢复。',
      lightenConfirm: '确认轻量化',
      lightenAlready: '已轻量化或已是自动清理占位符',
      lightenOnlyTool: '只支持工具结果',
      lightenErrorResult: '错误结果不能轻量化',
      lightenNotPlain: '含非文本块的工具结果不能轻量化',
      lightenQueued: '已提交轻量化 #{seq}。',
      lightenedWithMode: '已轻量化 · {mode}',
      autoPrunedChip: '已自动清理',
      lightenedTitle: '这条工具结果已被占位符替换；原内容保留在会话日志，可通过恢复/撤销找回',
      recallChip: '可召回 #{seq}',
      userTokens: '用户 tokens（保护）：{tokens}',
      tokenSuffix: '≈{tokens} tok',
      cleanNote: '清理使用启发式估算，实际释放可能略有偏差',
      cleaned: '已按预算清理，目标释放 {tokens} tokens（估算）',
      batchLabel: '批次 {id}',
      cleanBudget: '预算',
      cleanInvalid: '请输入正整数 token 预算。',
      cleanPreview: '预览（只读）',
      cleanPreviewDone: '按预算清理预览完成，未删除任何消息（目标 ≈{tokens} tokens）。',
      recallTitle: '已移出 {count} 条',
      recallGroups: '· {count} 处',
      recallPartial: '{done}/{total} 可恢复',
      recallExpand: '展开明细',
      recallCollapse: '收起明细',
      recallPending: '已排队 · {count} 条 · 下一回合生效',
      recallPendingLighten: '待轻量化 · {count} 条 · 下一回合生效',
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
      pendingOpLighten: '轻量化',
    }

    const en = {
      open: 'Context manager',
      title: 'Context manager',
      subtitle: 'Manage the model context of this session: delete messages or whole turns, and restore them later.',
      statVisible: 'visible',
      statPinned: 'locked',
      statDeleted: 'removed',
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
      noResponse: 'The Host did not confirm the result (missing or malformed response); refresh to verify the state before retrying.',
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
      turnLockedChip: 'contains locked messages · turn protected',
      turnLockedHint: 'Deletion of this turn includes locked message #{seqs}; unlock it first',
      noUserMessage: '(no user prompt)',
      turnMeta: '{count} messages',
      expandSection: 'Expand',
      collapseSection: 'Collapse',
      cleanSelected: 'Optimize by tokens ({count})',
      tokens: 'tokens (estimated)',
      estimated: 'Estimate: ASCII ≈ 4 characters per token, CJK / full-width ≈ 1 token per character; dense JSON stays approximate',
      totalTokens: 'Current usage ≈{tokens} tokens (estimated)',
      cleanHint: 'Cleaning picks only large tool/assistant messages ranked by estimated tokens; user messages and the most recent 3 messages are protected',
      autoSettings: 'Auto-prune',
      autoOnShort: 'On',
      autoOffShort: 'Off',
      autoStateOn: 'This session: on',
      autoStateOff: 'This session: off',
      autoStateOnGlobal: 'Global default: on',
      autoStateOffGlobal: 'Global default: off',
      autoSourceSession: 'customized for this session',
      autoSourceGlobal: 'following global default',
      autoFollowGlobal: 'Reset toggle to global default',
      autoEnable: 'Enable auto-prune for this session',
      autoDisable: 'Disable auto-prune for this session',
      autoOffNote: 'Turning this off only affects future pruning. Previously pruned results are not restored automatically.',
      autoRules: 'Keeps {turns} recent finished tool turns · only prunes results of at least {chars} characters',
      autoWindowNote: 'Only finished turns with tool results count toward the window; text-only, empty or aborted turns do not take slots, and pruned turns never slide the window forward. 0 = the just-finished turn is eligible on the next request.',
      autoTurnsLabel: 'Keep turns',
      autoTurnsUnit: 'turns',
      autoTurnsApply: 'Apply',
      autoTurnsPreset: '{count}',
      autoTurnsReset: 'Default ({turns})',
      autoTurnsCustomized: 'Custom turn window for this session',
      autoTurnsInvalid: 'Enter an integer from 0 to 50',
      autoExcluded: 'Excluded tools: {tools}',
      autoPreviewAction: 'Preview next turn (read-only)',
      autoPreviewNote: 'Based on the current session. Preview again if settings or context change.',
      autoRestoreBatch: 'Restore this auto-prune batch ({count} results)',
      autoHistoryLabel: 'Recent auto-pruning',
      autoHistoryRow: '#{seq} · {tool} · result from turn {original} → {applied}',
      autoAppliedAt: 'pruned in turn {turn} / step {step}',
      autoAppliedUnknown: 'pruning time not recorded',
      statusUnavailable: 'Cleanup status is unavailable.',
      retryStatus: 'Reload status',
      batchHistory: 'Undoable manual batches',
      batchUndo: 'Undo this batch',
      batchUndoThis: 'Undo this change',
      batchWait: 'Undo is not available yet. Queued cleanups can be undone after they apply.',
      batchRow: '{operation} · #{id} · {count} restorable',
      batchOps: 'Cleanup',
      batchDelete: 'Message deletion',
      batchDeleteTurn: 'Turn deletion',
      batchLighten: 'Lightening',
      protectedUser: 'User messages protected',
      filterLabel: 'Filter',
      filterAll: 'All',
      filterRole: '{role} only',
      filterEmpty: 'No messages match the filter.',
      filterCount: 'showing {shown}/{total}',
      searchPlaceholder: 'Search seq, content, or tool',
      searchLabel: 'Search messages',
      sortLabel: 'Sort',
      sortConversation: 'Conversation order',
      sortTokensDesc: 'Tokens high → low',
      sortTokensAsc: 'Tokens low → high',
      toolFilterLabel: 'Tool',
      toolFilterAll: 'All tools',
      hiddenSelected: '{count} more selected item(s) are outside the current view',
      clearHiddenSelection: 'Clear hidden selection',
      selectAllUnavailable: 'No selectable rows are visible',
      toolNameMeta: 'tool {name}',
      protectedChip: 'protected',
      lockedChip: 'locked',
      lockedHint: 'Locked: excluded from cleaning, lightening, and deletion until unlocked',
      pinnedRow: 'Locked — unlock before deleting',
      pinThis: 'Lock (skipped by cleaning, lightening, and deletion)',
      unpinThis: 'Unlock',
      pinPlaceholder: 'Placeholder rows cannot be locked (restore the original first)',
      pinnedBlocked: 'This message is locked; unlock it first.',
      pinnedDone: 'Locked #{seq}.',
      unpinnedDone: 'Unlocked #{seq}.',
      cleanTitle: 'Cleanup workbench',
      cleanSummary: 'Strategy: {strategy} · Budget {budget} · Locked {pinned}',
      cleanStrategy: 'Strategy',
      cleanStrategy_space: 'Space first',
      cleanStrategy_balanced: 'Balanced',
      cleanStrategy_cache: 'Cache first',
      cleanStrategyNote_space: 'Space first: picks groups that free the most estimated tokens first.',
      cleanStrategyNote_balanced: 'Balanced: weighs freed tokens against keeping earlier content in place.',
      cleanStrategyNote_cache: 'Cache first: cleans groups at the tail first so the unchanged prefix stays long (position heuristic only; no real cache or billing estimate).',
      cleanPolicy: 'Budget cleaning works on related groups and keeps user messages, the most recent three messages, and locked messages.',
      cleanEstimateNote: 'Budgets and relief are heuristic estimates, not a real bill; preview and execution text is shown verbatim from the Host.',
      cleanExecute: 'Run cleanup',
      cleanExecuteHint: 'Runs the most recent previewed plan once (with plan verification)',
      cleanNeedPreview: 'Preview first; changing the budget or strategy requires a new preview',
      cleanPreviewResult: 'Preview result (Host text)',
      cleanPreviewStale: 'The budget or strategy changed — preview again before running; this preview cannot be executed.',
      cleanPreviewConsumed: 'This preview was already used for one execution attempt; preview again to run another cleanup.',
      cleanNoPlan: 'This preview returned no executable plan id (for example, there is nothing eligible to clean), so it is view-only; adjust the budget or strategy and preview again.',
      cleanPreviewNoText: 'The Host returned no preview text; please retry.',
      recommendTitle: 'Rule suggestions',
      recommendLoad: 'Get suggestions (read-only)',
      recommendRefresh: 'Refresh suggestions',
      recommendEmpty: 'The Host returned no suggestion text.',
      lighten: 'Lighten this tool result',
      lightenModeLabel: 'Lightening mode',
      lightenMode_metadata: 'metadata · metadata only (default, most conservative)',
      lightenMode_head: 'head · keep up to the first 320 characters',
      lightenMode_edges: 'edges · keep up to 160 characters at each end',
      lightenHint: 'Replaces only the tool-result text in the model context; the raw log is kept and this can be undone/restored.',
      lightenConfirm: 'Lighten',
      lightenAlready: 'Already lightened or auto-pruned',
      lightenOnlyTool: 'Only tool results can be lightened',
      lightenErrorResult: 'Error results cannot be lightened',
      lightenNotPlain: 'Tool results with non-text blocks cannot be lightened',
      lightenQueued: 'Lightening #{seq} submitted.',
      lightenedWithMode: 'lightened · {mode}',
      autoPrunedChip: 'auto-pruned',
      lightenedTitle: 'This tool result is now a placeholder; the original stays in the session log and can be restored/undone',
      recallChip: 'recall #{seq}',
      userTokens: 'User tokens (protected): {tokens}',
      tokenSuffix: '≈{tokens} tok',
      cleanNote: 'Cleaning uses heuristic estimates; actual relief may differ',
      cleaned: 'Cleaned toward {tokens} tokens (estimated)',
      batchLabel: 'batch {id}',
      cleanBudget: 'Budget',
      cleanInvalid: 'Enter a positive integer token budget.',
      cleanPreview: 'Preview (read-only)',
      cleanPreviewDone: 'Budget clean preview finished; nothing was deleted (target ≈{tokens} tokens).',
      recallTitle: 'Removed {count} message(s)',
      recallGroups: '· {count} spots',
      recallPartial: '{done}/{total} restorable',
      recallExpand: 'Show details',
      recallCollapse: 'Hide details',
      recallPending: 'Queued · {count} · applies on the next turn',
      recallPendingLighten: 'Lighten queued · {count} · applies on the next turn',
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
      pendingOpLighten: 'Lighten',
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
.dshmm-statsRow{display:flex;align-items:center;gap:6px;margin-top:10px;flex-wrap:wrap}
.dshmm-statChip{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);border:0.5px solid var(--dsw-alias-border-l1);font-variant-numeric:tabular-nums}
.dshmm-statChip b{font-weight:600;color:var(--dsw-alias-label-primary)}
.dshmm-statChip[data-tone="warn"]{color:var(--dsw-alias-state-warn-primary);border-color:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 25%, transparent)}
.dshmm-statChip[data-tone="warn"] b{color:var(--dsw-alias-state-warn-primary)}
.dshmm-close{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.dshmm-close:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-close:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-banner{margin:10px 20px 0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);flex:none;overflow-wrap:anywhere;white-space:pre-wrap}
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
.dshmm-small{display:inline-flex;align-items:center;justify-content:center;gap:4px;box-sizing:border-box;min-height:26px;appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:7px;padding:3px 10px;font:inherit;font-size:11.5px;font-weight:500;line-height:18px;cursor:pointer;background:color-mix(in srgb, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-overlay)) 85%, transparent);color:var(--dsw-alias-label-primary);transition:background .15s ease,border-color .15s ease,color .15s ease,filter .15s ease;white-space:nowrap}
.dshmm-small:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)}
.dshmm-small:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
/* Solid danger button: label-on-color is the official foreground for colored fills
   (always white). NEVER use --dsw-alias-bg-base as a text color: wallpaper plugins
   override bg-base to transparent !important and make the label invisible. */
.dshmm-small[data-danger="true"]{background:var(--dsw-static-red-600,#dc2626);border-color:transparent;color:var(--dsw-alias-label-on-color,#ffffff)!important}
.dshmm-small[data-danger="true"]:hover{background:var(--dsw-static-red-600,#dc2626);filter:brightness(1.1);color:var(--dsw-alias-label-on-color,#ffffff)!important}
.dshmm-small.dshmm-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-color,#ffffff))!important}
.dshmm-small.dshmm-primary:hover{background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-button-primary-fill));filter:brightness(1.06);color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-label-on-color,#ffffff))!important}
.dshmm-small.dshmm-ghostDanger{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary) 28%, transparent);color:var(--dsw-alias-state-error-primary)}
.dshmm-small.dshmm-ghostDanger:hover{background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 18%, transparent)}
.dshmm-small:disabled{opacity:.5;cursor:default}
.dshmm-small:disabled:hover{filter:none}
.dshmm-autoBtn{padding:2px 8px 2px 3px!important}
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
.dshmm-chip{flex:none;font-size:10px;line-height:15px;padding:0 6px;margin-top:2px;border-radius:5px;white-space:nowrap}
.dshmm-chipProtect{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}
.dshmm-filterbar{display:flex;align-items:center;gap:8px;margin:8px 20px 0;flex:none;flex-wrap:wrap}
.dshmm-filterLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshmm-select{appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;line-height:16px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);cursor:pointer}
.dshmm-select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-turnsInput{width:58px;min-height:26px;border-radius:7px;text-align:center}
.dshmm-turnsActions{display:inline-flex;align-items:center;gap:6px;flex-wrap:nowrap}
.dshmm-chipActive{background:color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-label-primary) 42%, transparent);color:var(--dsw-alias-label-primary);font-weight:600}
.dshmm-preWrap{white-space:pre-wrap}
.dshmm-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:500;line-height:16px;color:var(--dsw-alias-label-secondary);background:color-mix(in srgb, var(--dsw-alias-label-secondary) 12%, transparent);white-space:nowrap}
.dshmm-pill::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.dshmm-pill[data-on="true"]{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent)}
.dshmm-pill[data-custom="true"]{box-shadow:0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent)}
.dshmm-filterCount{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dshmm-search{appearance:none;border:0.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;font:inherit;font-size:11px;line-height:16px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);min-width:120px;flex:1 1 130px;max-width:220px}
.dshmm-search:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-search::placeholder{color:var(--dsw-alias-label-secondary)}
.dshmm-hiddenHint{display:flex;align-items:center;gap:10px;margin:8px 20px 0;padding:6px 10px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;flex:none}
.dshmm-hiddenHint .dshmm-small{margin-left:auto;flex:none}
.dshmm-workbench{display:flex;flex-direction:column;gap:10px;margin:10px 20px 4px;padding:12px 14px;border-radius:12px;background:color-mix(in srgb, var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-overlay)) 92%, transparent);border:0.5px solid var(--dsw-alias-border-l2);box-shadow:0 1px 2px color-mix(in srgb, #000 5%, transparent);flex:none}
.dshmm-workbenchToggle{display:flex;align-items:center;gap:6px;appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;font-size:12px;font-weight:600;color:inherit;cursor:pointer;text-align:left;flex-wrap:wrap}
.dshmm-workbenchToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshmm-workbenchMeta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dshmm-workbenchRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dshmm-workbenchActions{display:flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap}
.dshmm-workbenchBar{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:4px;border-top:0.5px solid var(--dsw-alias-border-l1)}
.dshmm-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshmm-warn{color:var(--dsw-alias-state-warn-primary)}
.dshmm-subhead{font-size:11px;line-height:16px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dshmm-pre{margin:0;padding:10px 12px;border-radius:8px;background:color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent);border:0.5px solid var(--dsw-alias-border-l1);box-shadow:inset 3px 0 0 color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, transparent);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow-y:auto;user-select:text}
.dshmm-list::-webkit-scrollbar,.dshmm-pre::-webkit-scrollbar{width:7px;height:7px}
.dshmm-list::-webkit-scrollbar-thumb,.dshmm-pre::-webkit-scrollbar-thumb{background:color-mix(in srgb, var(--dsw-alias-label-secondary) 28%, transparent);border-radius:999px}
.dshmm-list::-webkit-scrollbar-track,.dshmm-pre::-webkit-scrollbar-track{background:transparent}
.dshmm-chipLock{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent)}
.dshmm-chipLight{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}
.dshmm-iconbtnNeutral:hover{background:color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);color:var(--dsw-alias-label-primary)}
.dshmm-iconbtn:disabled{opacity:.45;cursor:default}
.dshmm-iconbtn:hover:disabled{background:transparent;color:var(--dsw-alias-label-secondary)}
.dshmm-iconbtn[data-active="true"],.dshmm-iconbtn[data-active="true"]:hover{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)}
.dshmm-rowOpen{flex-wrap:wrap}
.dshmm-lightenBox{flex:0 0 100%;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px;padding:6px 8px;border-radius:6px;background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)}
.dshmm-lightenLabel{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.dshmm-lightenHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);flex:1 1 180px;min-width:0}
.dshmm-lightenActions{display:flex;align-items:center;gap:6px;margin-left:auto}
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
    const IconLock = () => icon(['M7 11V8a5 5 0 0 1 10 0v3', 'M5 11h14v9H5z', 'M12 15v2'])
    const IconUnlock = () => icon(['M7 11V8a5 5 0 0 1 9.4-2.4', 'M5 11h14v9H5z', 'M12 15v2'])
    const IconBolt = () => icon(['M13 3L5 14h6l-1 7 8-11h-6z'])

    const PANEL_API_PATH = '/api/ctxmgr.panel'

    function createManager(sessions, remote, httpFetch) {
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
          // Panel actions go over the dedicated direct HTTP API first so they do
          // NOT write `command/run` / `command/done` lifecycle events into the
          // session log (which DSH renders as command cards in the chat flow).
          // SAFETY: never retry a mutation through a second transport after a
          // response arrived or a network error occurred — a mutation that may
          // have already run must never be executed twice. Only an explicit 404
          // whose body is not a JSON error from this plugin (route not mounted,
          // e.g. Host half not upgraded yet) falls back to the slash command.
          if (typeof httpFetch === 'function') {
            const response = await httpFetch(PANEL_API_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, line }),
            })
            if (response !== undefined && response !== null) {
              const text = typeof response.text === 'function'
                ? await response.text()
                : JSON.stringify(await response.json())
              let body
              try { body = JSON.parse(text) } catch { body = undefined }
              // Route not mounted yet on an un-upgraded Host: body is plain text, not our JSON object.
              if (response.status === 404 && (body === undefined || typeof body !== 'object' || body === null || typeof body.kind !== 'string')) {
                // Fall through to the legacy slash-command transport below.
              } else if (body !== undefined && typeof body === 'object') {
                return { result: body, direct: true }
              } else {
                // Reached a server that returned an unparseable body: report failure, never re-execute.
                return { result: { kind: 'error', text: 'Host 返回了无法识别的响应，为防重复执行已停止自动重试。' }, direct: true }
              }
            } else {
              return { result: { kind: 'error', text: '无响应；为防重复执行未自动重发。' }, direct: true }
            }
          }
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
        /**
         * Read-only queries issued by the dialog on open / background refresh.
         * NEVER falls back to `remote.commands.execute`, because that API logs
         * `command/run` + `command/done` and spams the chat with `ctxmgr` cards
         * every time the user opens the panel. Returns undefined when the direct
         * API is unavailable so callers can fall back to local window folding.
         */
        async queryHost(sessionId, line) {
          if (typeof httpFetch !== 'function') return undefined
          try {
            const response = await httpFetch(PANEL_API_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId, line }),
            })
            if (response === undefined || response === null || response.status !== 200) return undefined
            const data = await response.json()
            if (data === null || typeof data !== 'object' || data.kind !== 'success') return undefined
            return data
          } catch {
            return undefined
          }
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
      // Tool names live on `tool/call` events (not surface nodes) and a
      // lightened / auto-pruned tool result is linked to its original by a
      // `plugin:context-manager/auto` record. Both are read-only decorations
      // for the dialog: selection, deletion and the Host planner never use them.
      const toolNames = new Map()
      const autoByPlaceholder = new Map()
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
        const event = entry.event
        if (event === null || typeof event !== 'object' || typeof event.seq !== 'number') continue
        bySeq.set(event.seq, event)
        if (event.type === 'tool/call') {
          const callId = event.data?.callId
          const name = event.data?.name
          if (typeof callId === 'string' && callId.length > 0 && typeof name === 'string' && name.length > 0) {
            toolNames.set(callId, name)
          }
          continue
        }
        if (event.type === 'plugin:context-manager/auto') {
          const data = event.data
          if (data !== null && typeof data === 'object'
            && Number.isSafeInteger(data.placeholderSeq) && Number.isSafeInteger(data.originalSeq)) {
            autoByPlaceholder.set(data.placeholderSeq, {
              originalSeq: data.originalSeq,
              mode: typeof data.mode === 'string' && data.mode.length > 0 ? data.mode : undefined,
              freedTokens: Number.isSafeInteger(data.freedTokens) ? data.freedTokens : undefined,
            })
          }
          continue
        }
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
        // `plainText` mirrors the Host's lighten gate: the payload is text and
        // nothing else (no image/file block). A raw string content is text too.
        const plainText = typeof message.content === 'string'
          ? message.content.length > 0
          : content.length > 0 && content.every((block) => block !== null && typeof block === 'object'
            && block.type === 'text' && typeof block.text === 'string')
        const firstText = typeof message.content === 'string'
          ? message.content
          : (content[0]?.type === 'text' && typeof content[0].text === 'string' ? content[0].text : '')
        const autoRecord = autoByPlaceholder.get(event.seq)
        const placeholder = autoRecord !== undefined || firstText.startsWith(AUTO_PLACEHOLDER_PREFIX)
          ? {
            mode: autoRecord?.mode,
            originalSeq: autoRecord?.originalSeq,
            freedTokens: autoRecord?.freedTokens,
          }
          : undefined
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
          toolName: event.type === 'tool/result'
            ? (typeof message.toolName === 'string' && message.toolName.length > 0
              ? message.toolName
              : (typeof message.toolCallId === 'string' ? toolNames.get(message.toolCallId) : undefined))
            : undefined,
          plainText,
          isError: message.isError === true || event.data?.error !== undefined,
          placeholder,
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

    /** Prefix of the Host's auto-prune / lighten placeholder text (core.js owns the wording). */
    const AUTO_PLACEHOLDER_PREFIX = '[ctxmgr auto-pruned'

    /** Parse a positive integer budget from the text input; undefined when invalid. */
    function parseBudgetInput(value) {
      const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim()
      if (!/^\d+$/.test(raw)) return undefined
      const budget = Number(raw)
      return Number.isSafeInteger(budget) && budget > 0 ? budget : undefined
    }

    const validBatchId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

    function mutationReceipt(text) {
      if (typeof text !== 'string') return { text }
      const marker = /(?:^|\r?\n)batch:([A-Za-z0-9_-]{1,128})\s*$/.exec(text)
      return marker === null ? { text } : { text: text.slice(0, marker.index), batchId: marker[1] }
    }

    function cleanupRevisions(entries) {
      let state = -1
      let preview = -1
      for (const entry of entries) {
        const event = entry?.event
        if (typeof event?.type !== 'string' || !Number.isSafeInteger(event.seq)) continue
        if (/^(plugin:(?:context-manager|message-manager)\/(?:batch|ack|auto-setting)$|compaction\/)/.test(event.type)) {
          state = Math.max(state, event.seq)
        } else if (/^(plugin:context-manager\/(?:pin|auto-pin)$|turn\/(?:start|end)$|step\/(?:start|end)$|tool\/result$)/.test(event.type)) {
          preview = Math.max(preview, event.seq)
        }
      }
      return { state, preview: Math.max(state, preview) }
    }

    /** Largest durable event seq in a session window, or -1 when there is none. */
    function maxEventSeq(entries) {
      let max = -1
      if (!Array.isArray(entries)) return max
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
        const seq = entry.event?.seq
        if (Number.isSafeInteger(seq) && seq > max) max = seq
      }
      return max
    }

    /**
     * Fold pin state from the pin records carried by a session window.
     *
     * The newest well-formed record per seq wins. `seed` / `afterSeq` let the
     * dialog start from a `/ctxmgr pins` readback (a paging aid) and then apply
     * only records that are newer than the readback baseline, so a slow
     * response can never overwrite a pin or unpin the user just made.
     * @param entries - session window entries.
     * @param options - optional `{ seed: number[], afterSeq: number }`.
     * @returns the effective set of pinned seqs.
     */
    function foldPinnedSeqs(entries, options) {
      const pinned = new Set(
        Array.isArray(options?.seed)
          ? options.seed.filter((seq) => Number.isSafeInteger(seq) && seq >= 0)
          : [],
      )
      const afterSeq = Number.isSafeInteger(options?.afterSeq) ? options.afterSeq : -1
      if (!Array.isArray(entries)) return pinned
      for (const entry of entries) {
        if (entry === null || typeof entry !== 'object' || entry.type === 'transient') continue
        const event = entry.event
        if (event === null || typeof event !== 'object' || !Number.isSafeInteger(event.seq)) continue
        if (event.seq <= afterSeq) continue
        if (event.type !== 'plugin:context-manager/pin') continue
        const data = event.data
        if (data === null || typeof data !== 'object' || typeof data.pinned !== 'boolean' || !Array.isArray(data.seqs)) continue
        for (const seq of data.seqs) {
          if (!Number.isSafeInteger(seq) || seq < 0) continue
          if (data.pinned) pinned.add(seq)
          else pinned.delete(seq)
        }
      }
      return pinned
    }

    /** Parse the `pins:<comma ints>` machine line of `/ctxmgr pins`; undefined when absent. */
    function parsePinsLine(text) {
      if (typeof text !== 'string') return undefined
      const match = /^pins:((?:\d+(?:,\d+)*)?)[ \t\r]*$/m.exec(text)
      if (match === null) return undefined
      if (match[1].length === 0) return []
      const seqs = []
      for (const part of match[1].split(',')) {
        const seq = Number(part)
        if (!Number.isSafeInteger(seq) || seq < 0) return undefined
        seqs.push(seq)
      }
      return seqs
    }

    /** Parse the `plan:<32 hex>` machine line a clean preview appends; undefined when absent. */
    function parsePlanId(text) {
      if (typeof text !== 'string') return undefined
      const match = /^plan:([a-f0-9]{32})[ \t\r]*$/m.exec(text)
      return match === null ? undefined : match[1]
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
    /**
     * Fold lifecycle events of a session window into the currently open turn
     * and step. `openTurn` stays set between steps of the same turn (after
     * `step/end` and before the next `step/start`), so a running turn whose
     * model has not produced visible items yet is still recognised as active.
     * @returns { openTurn, openStep, sawLifecycle }.
     */
    function lifecycleFromEntries(entries) {
      const result = { openTurn: undefined, openStep: undefined, sawLifecycle: false }
      if (!Array.isArray(entries)) return result
      for (const entry of entries) {
        const event = entry?.event
        if (event === null || typeof event !== 'object') continue
        switch (event.type) {
          case 'turn/start': {
            result.sawLifecycle = true
            const turn = event.data?.turn
            result.openTurn = Number.isSafeInteger(turn) && turn >= 0 ? { turn, startSeq: event.seq } : undefined
            result.openStep = undefined
            break
          }
          case 'turn/end':
            result.sawLifecycle = true
            result.openTurn = undefined
            result.openStep = undefined
            break
          case 'step/start': {
            result.sawLifecycle = true
            const step = event.data?.step
            if (result.openTurn !== undefined && Number.isSafeInteger(step) && step >= 0) {
              result.openStep = { turn: result.openTurn.turn, step, startSeq: event.seq }
            }
            break
          }
          case 'step/end':
            result.sawLifecycle = true
            result.openStep = undefined
            break
          default:
            break
        }
      }
      return result
    }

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
        ? translate(card.op === 'lighten' ? 'recallPendingLighten' : 'recallPending', { count: card.count })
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
      const [cleanStrategy, setCleanStrategy] = useState('space')
      const [cleanPreview, setCleanPreview] = useState(undefined)
      const [workbenchOpen, setWorkbenchOpen] = useState(true)
      const [recommendText, setRecommendText] = useState(undefined)
      const [roleFilter, setRoleFilter] = useState('all')
      const [toolFilter, setToolFilter] = useState('all')
      const [query, setQuery] = useState('')
      const [sortMode, setSortMode] = useState('conversation')
      const [lightenTarget, setLightenTarget] = useState(undefined)
      const [pinsBaseline, setPinsBaseline] = useState(undefined)
      const [cleanupState, setCleanupState] = useState(undefined)
      const [cleanupStateError, setCleanupStateError] = useState(false)
      const [autoOpen, setAutoOpen] = useState(false)
      const [autoPreview, setAutoPreview] = useState(undefined)
      const [autoTurnsDraft, setAutoTurnsDraft] = useState('1')
      const receiptBatch = status?.batchId
      const cleanupRequest = useRef(0)
      const cleanupRevision = useMemo(() => cleanupRevisions(window.entries), [window])
      const entriesRef = useRef(window.entries)
      entriesRef.current = window.entries
      // `hasMore: true` means older events are still unloaded (paged window).
      // A complete window carries every pin record, so events alone are the
      // truth there; the `/ctxmgr pins` readback is only a paging aid.
      const windowHasMore = window.hasMore === true
      const hasMoreRef = useRef(windowHasMore)
      hasMoreRef.current = windowHasMore

      // Pin state is owned by the Host's pin records. The dialog folds them
      // from the loaded window; `/ctxmgr pins` is only a paging aid, and its
      // baseline never overrides records newer than the readback.
      const pinnedSeqs = useMemo(
        () => foldPinnedSeqs(window.entries, !windowHasMore || pinsBaseline === undefined
          ? undefined
          : { seed: pinsBaseline.seqs, afterSeq: pinsBaseline.baselineSeq }),
        [window, pinsBaseline, windowHasMore],
      )
      const loadPins = useCallback(async () => {
        if (!hasMoreRef.current) return
        const baselineSeq = maxEventSeq(entriesRef.current)
        try {
          const result = typeof manager.queryHost === 'function'
            ? await manager.queryHost(sessionId, '/ctxmgr pins')
            : undefined
          if (result === undefined || result === null || result.kind !== 'success' || typeof result.text !== 'string') return
          const seqs = Array.isArray(result.seqs) ? result.seqs.filter(Number.isSafeInteger) : parsePinsLine(result.text)
          if (seqs === undefined) return
          setPinsBaseline((previous) => (
            previous !== undefined && previous.baselineSeq > baselineSeq
              ? previous
              : { seqs, baselineSeq }
          ))
        } catch (_error) {
          // Quiet by design: the window's own pin records stay the fallback.
        }
      }, [manager, sessionId])

      useEffect(() => {
        if (windowHasMore) loadPins()
      }, [loadPins, windowHasMore])

      const refreshCleanupState = useCallback(async () => {
        const request = ++cleanupRequest.current
        try {
          const result = typeof manager.queryHost === 'function'
            ? await manager.queryHost(sessionId, '/ctxmgr ui-status')
            : undefined
          const data = result !== undefined && result !== null
            ? (result.data !== undefined ? result.data : JSON.parse(result.text))
            : undefined
          if (data?.sessionId !== sessionId || !['on', 'off'].includes(data.auto?.effective)
            || !Array.isArray(data.undo?.manual)) throw new Error('Invalid cleanup state')
          if (request !== cleanupRequest.current) return
          setCleanupState(data)
          setCleanupStateError(false)
        } catch {
          if (request !== cleanupRequest.current) return
          setCleanupState(undefined)
          setCleanupStateError(true)
        }
      }, [manager, sessionId])

      useEffect(() => {
        refreshCleanupState()
        return () => { cleanupRequest.current += 1 }
      }, [refreshCleanupState, cleanupRevision.state])

      const auto = cleanupState?.auto
      const autoRulesKey = JSON.stringify([auto?.effective, auto?.visible])
      const autoKeepTurnsValue = Number.isSafeInteger(auto?.visible?.keepRecentTurns) ? auto.visible.keepRecentTurns : undefined
      useEffect(() => {
        if (autoKeepTurnsValue !== undefined) setAutoTurnsDraft(String(autoKeepTurnsValue))
      }, [autoKeepTurnsValue])
      const manualBatches = (cleanupState?.undo.manual ?? []).filter((row) => (
        validBatchId(row?.batchId) && row.op !== 'auto-prune' && row.restorableCount > 0
      ))
      const restorableReceipt = manualBatches.some((row) => row.batchId === receiptBatch)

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
      const toolNames = useMemo(() => {
        const names = new Set()
        for (const item of items) {
          if (item.role === 'tool' && typeof item.toolName === 'string' && item.toolName.length > 0) names.add(item.toolName)
        }
        return [...names].sort((a, b) => a.localeCompare(b))
      }, [items])
      const effectiveToolFilter = toolFilter !== 'all' && toolNames.includes(toolFilter) ? toolFilter : 'all'
      const normalizedQuery = query.trim().toLowerCase()
      const filterActive = roleFilter !== 'all' || effectiveToolFilter !== 'all' || normalizedQuery.length > 0
      // Filtering and sorting are view concerns only: selection, token totals
      // and the Host planner still see the complete list.
      const filteredItems = useMemo(() => {
        const result = []
        for (const item of items) {
          if (roleFilter !== 'all' && item.role !== roleFilter) continue
          if (effectiveToolFilter !== 'all' && item.toolName !== effectiveToolFilter) continue
          if (normalizedQuery.length > 0) {
            const haystack = `#${item.seq} ${item.seq} ${item.preview ?? ''} ${item.toolName ?? ''} ${item.toolCallId ?? ''}`.toLowerCase()
            if (!haystack.includes(normalizedQuery)) continue
          }
          result.push(item)
        }
        return result
      }, [items, roleFilter, effectiveToolFilter, normalizedQuery])
      const sortedFiltered = useMemo(() => {
        if (sortMode === 'conversation') return filteredItems
        const direction = sortMode === 'tokens-desc' ? -1 : 1
        return filteredItems
          .map((item, index) => ({ item, index }))
          .sort((a, b) => {
            const delta = ((a.item.tokens ?? 0) - (b.item.tokens ?? 0)) * direction
            return delta !== 0 ? delta : a.index - b.index
          })
          .map((entry) => entry.item)
      }, [filteredItems, sortMode])
      // Only expanded, currently visible rows count as "visible": select-all
      // never reaches a row hidden by the role/tool filter, the search box or
      // a collapsed section, and locked rows cannot be selected at all.
      const visibleItems = currentCollapsed ? [] : sortedFiltered
      const selectableVisible = visibleItems.filter((item) => !pinnedSeqs.has(item.seq))
      const visibleSeqSet = new Set(selectableVisible.map((item) => item.seq))
      const currentSelectedSeqs = items
        .filter((item) => selectedItems.has(item.seq) && !pinnedSeqs.has(item.seq))
        .map((item) => item.seq)
      const visibleSelectedSeqs = currentSelectedSeqs.filter((seq) => visibleSeqSet.has(seq))
      const hiddenSelectedSeqs = currentSelectedSeqs.filter((seq) => !visibleSeqSet.has(seq))
      const allCurrentSelected = selectableVisible.length > 0 && visibleSelectedSeqs.length === selectableVisible.length
      const someCurrentSelected = visibleSelectedSeqs.length > 0 && !allCurrentSelected
      const restorableDeleted = deleted.filter((group) => group.restorable)
      const deletedSelectedSeqs = restorableDeleted
        .filter((group) => selectedDeleted.has(group.tombstoneSeq))
        .map((group) => group.tombstoneSeq)
      const allDeletedSelected = restorableDeleted.length > 0 && deletedSelectedSeqs.length === restorableDeleted.length
      const someDeletedSelected = deletedSelectedSeqs.length > 0 && !allDeletedSelected
      const pinnedCount = items.filter((item) => pinnedSeqs.has(item.seq)).length
      const cleanBudgetValue = parseBudgetInput(cleanBudget)
      const previewIsCurrent = cleanPreview !== undefined && cleanBudgetValue !== undefined
        && cleanPreview.budget === cleanBudgetValue && cleanPreview.strategy === cleanStrategy
      const previewUsable = previewIsCurrent && typeof cleanPreview.planId === 'string'
      const previewNote = cleanPreview === undefined
        ? undefined
        : !previewIsCurrent
          ? t('cleanPreviewStale')
          : cleanPreview.problem === 'missing-plan'
            ? t('cleanNoPlan')
            : cleanPreview.problem === 'consumed'
              ? t('cleanPreviewConsumed')
              : undefined

      // Conversation turns, oldest first. Only the turn that currently owns an
      // open step (from the Host's `openStep`, or folded from lifecycle events
      // in `entries` as a fallback) is marked in-progress — a finished text-only
      // turn never is, even when it happens to be the newest turn with content.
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
      // Local lifecycle events in the live window are the freshest source;
      // Host `openStep` from the last ui-status read is only a paging fallback.
      const lifecycle = useMemo(() => lifecycleFromEntries(window.entries), [window])
      const activeOpenTurn = lifecycle.openTurn ?? (lifecycle.sawLifecycle
        ? undefined
        : Number.isSafeInteger(cleanupState?.openTurn)
          ? { turn: cleanupState.openTurn }
          : cleanupState?.openStep ? { turn: cleanupState.openStep.turn } : undefined)
      const isTurnInProgress = (group) => activeOpenTurn !== undefined && group.turn === activeOpenTurn.turn
      // A turn is pinned for deletion purposes when ANY seq in the Host's deletion
      // closure of this turn's items is pinned (pinning one assistant message locks
      // the whole tool-call group). Locked turns are never selectable in batch mode.
      const lockedSeqsByTurn = new Map()
      for (const group of turnGroups) {
        const expanded = expansionFor(items, group.items.map((item) => item.seq))
        const blocked = [...expanded].filter((seq) => pinnedSeqs.has(seq)).sort((a, b) => a - b)
        if (blocked.length > 0) lockedSeqsByTurn.set(group.turn, blocked)
      }
      const selectableTurns = turnGroups.filter((group) => !lockedSeqsByTurn.has(group.turn))
      const selectedTurns = turnGroups
        .filter((group) => selectedTurnSet.has(group.turn) && !lockedSeqsByTurn.has(group.turn))
        .map((group) => group.turn)
      const allTurnsSelected = selectableTurns.length > 0 && selectedTurns.length === selectableTurns.length
      const someTurnsSelected = selectedTurns.length > 0 && !allTurnsSelected

      // A preview is tied to the surface and pin state it was computed from.
      // Once either changes the preview is dropped, so the execute button can
      // never submit a plan that was made for another state. (The Host still
      // verifies the plan id; this is the visible half of the same guard.)
      const surfaceSignature = items.map((item) => `${item.seq}:${item.tokens ?? 0}`).join(',')
      const pinnedSignature = [...pinnedSeqs].sort((a, b) => a - b).join(',')
      const cleanSignature = `${surfaceSignature}|${pinnedSignature}`
      const previewSignatureRef = useRef(cleanSignature)
      useEffect(() => {
        if (previewSignatureRef.current === cleanSignature) return
        previewSignatureRef.current = cleanSignature
        setCleanPreview(undefined)
      }, [cleanSignature])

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
        setSelectedTurnSet(allTurnsSelected ? new Set() : new Set(selectableTurns.map((group) => group.turn)))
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
        const seqs = selectableVisible.map((item) => item.seq)
        if (seqs.length === 0) return
        setSelectedItems((current) => {
          const next = new Set(current)
          // Select-all / clear only touches the rows that are visible and
          // selectable right now; a selection hidden by a filter, search or a
          // collapsed section survives until the user clears it explicitly.
          if (allCurrentSelected) for (const seq of seqs) next.delete(seq)
          else for (const seq of seqs) next.add(seq)
          return next
        })
      }
      const toggleAllDeleted = () => {
        setSelectedDeleted(allDeletedSelected ? new Set() : new Set(restorableDeleted.map((group) => group.tombstoneSeq)))
      }
      const clearHiddenSelection = () => {
        if (hiddenSelectedSeqs.length === 0) return
        const hidden = new Set(hiddenSelectedSeqs)
        setSelectedItems((current) => {
          const next = new Set(current)
          for (const seq of hidden) next.delete(seq)
          return next
        })
      }

      const executeLine = async (line) => {
        const execution = await manager.executeCommand(sessionId, line)
        return execution?.result !== undefined ? execution.result : execution
      }
      const resultText = (result) => (
        result !== undefined && result !== null && result.kind === 'success'
          && typeof result.text === 'string' && result.text.length > 0
          ? result.text
          : undefined
      )
      const isSuccess = (result) => result !== undefined && result !== null && result.kind === 'success'
      /**
       * Fail closed when the Host did not confirm a command. A lost or
       * malformed response (undefined, an unknown kind, a missing body) must
       * never be reported as a completed mutation; only `kind: 'success'`
       * unlocks the success path.
       */
      const failureText = (result) => {
        if (result !== undefined && result !== null && result.kind === 'error') {
          return typeof result.text === 'string' && result.text.length > 0 ? result.text : t('failed')
        }
        return t('noResponse')
      }

      const showMutationReceipt = (result, fallback, tracked = true) => {
        const receipt = tracked ? mutationReceipt(resultText(result)) : { text: resultText(result) }
        setStatus({ kind: 'success', text: receipt.text || fallback, batchId: receipt.batchId })
        void refreshCleanupState()
      }

      const runAuto = async (action) => {
        if (busy || auto === undefined) return
        setBusy(true)
        setStatus(undefined)
        setAutoPreview(undefined)
        try {
          const result = await executeLine(`/ctxmgr auto ${action}`)
          const text = resultText(result)
          if (text === undefined) {
            setStatus({ kind: 'error', text: failureText(result) })
          } else if (action === 'preview') {
            setAutoPreview({ text, revision: cleanupRevision.preview, rules: autoRulesKey })
          } else {
            setStatus({ kind: 'success', text })
            await refreshCleanupState()
          }
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runAutoTurns = async (rawValue) => {
        if (busy || auto === undefined) return
        if (rawValue !== 'default') {
          const normalized = String(rawValue).trim()
          if (!/^\d+$/.test(normalized) || Number(normalized) < 0 || Number(normalized) > 50) {
            setStatus({ kind: 'error', text: t('autoTurnsInvalid') })
            return
          }
          const value = Number(normalized)
          if (value === auto.visible?.keepRecentTurns && auto.turnsOverride === true) return
          if (value === auto.visible?.keepRecentTurns && auto.turnsOverride !== true
            && value === auto.defaultKeepRecentTurns) {
            setStatus({ kind: 'success', text: t('autoRules', { turns: value, chars: auto.visible?.minChars }) })
            return
          }
          await runAuto(`turns ${value}`)
          return
        }
        await runAuto('turns default')
      }

      const run = async (kind, seqs) => {
        if (busy || seqs.length === 0) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine(`/ctxmgr ${kind} ${seqs.join(',')}`)
          if (!isSuccess(result)) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          const fallback = kind === 'restore'
            ? t('restoreQueued', { count: seqs.length })
            : kind === 'deleteturn'
              ? t('turnsDeleted', { count: seqs.length })
              : t('deleted', { count: seqs.length })
          showMutationReceipt(result, fallback, kind !== 'restore')
          if (kind === 'delete') setSelectedItems(new Set())
          else if (kind === 'deleteturn') setSelectedTurnSet(new Set())
          else setSelectedDeleted(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      /** Preview only: a dry run never deletes, so selection survives. */
      const runCleanPreview = async () => {
        if (busy) return
        const budget = parseBudgetInput(cleanBudget)
        if (budget === undefined) {
          setStatus({ kind: 'error', text: t('cleanInvalid') })
          return
        }
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine(`/ctxmgr clean ${budget} --strategy ${cleanStrategy} --dry-run`)
          if (!isSuccess(result)) {
            setCleanPreview(undefined)
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          const text = resultText(result)
          if (text === undefined) {
            setCleanPreview(undefined)
            setStatus({ kind: 'error', text: t('cleanPreviewNoText') })
            return
          }
          // The plan id is the Host's mandatory guard for the execute step.
          // Without it the preview is shown for reading only and execution
          // stays disabled: never fall back to an unguarded clean command.
          const planId = parsePlanId(text)
          setCleanPreview({
            text,
            budget,
            strategy: cleanStrategy,
            planId,
            problem: planId === undefined ? 'missing-plan' : undefined,
          })
          setStatus(undefined)
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      /** Execute the last previewed plan, and only that plan. */
      const runCleanExecute = async () => {
        if (busy) return
        const budget = parseBudgetInput(cleanBudget)
        if (budget === undefined) {
          setStatus({ kind: 'error', text: t('cleanInvalid') })
          return
        }
        if (!previewUsable || cleanPreview === undefined || typeof cleanPreview.planId !== 'string') {
          setStatus({ kind: 'error', text: t('cleanNeedPreview') })
          return
        }
        const planId = cleanPreview.planId
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        // One preview authorizes one execution attempt. Even a failed attempt
        // (e.g. the Host says the plan is stale) needs a fresh preview.
        setCleanPreview((current) => (
          current === undefined ? current : { ...current, planId: undefined, problem: 'consumed' }
        ))
        try {
          const result = await executeLine(`/ctxmgr clean ${budget} --strategy ${cleanStrategy} --expect ${planId}`)
          if (!isSuccess(result)) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          setCleanPreview(undefined)
          showMutationReceipt(result, t('cleaned', { tokens: budget.toLocaleString('en-US') }))
          setSelectedItems(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const togglePin = async (item) => {
        if (busy) return
        const nextPinned = !pinnedSeqs.has(item.seq)
        // The Host refuses pinning placeholder rows; mirror that gate here.
        if (nextPinned && item.placeholder !== undefined) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine(`/ctxmgr ${nextPinned ? 'pin' : 'unpin'} ${item.seq}`)
          if (!isSuccess(result)) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          const fallback = nextPinned
            ? t('pinnedDone', { seq: item.seq })
            : t('unpinnedDone', { seq: item.seq })
          setStatus({ kind: 'success', text: resultText(result) ?? fallback })
          if (nextPinned) {
            // Locked rows cannot be selected: drop any checkbox selection the
            // row carried, and close its lighten editor if it was open.
            setSelectedItems((current) => {
              if (!current.has(item.seq)) return current
              const next = new Set(current)
              next.delete(item.seq)
              return next
            })
            if (lightenTarget !== undefined && lightenTarget.seq === item.seq) setLightenTarget(undefined)
          }
          loadPins()
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runLighten = async (seq, mode) => {
        if (busy) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine(`/ctxmgr lighten ${seq} ${mode}`)
          if (!isSuccess(result)) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          showMutationReceipt(result, t('lightenQueued', { seq }))
          setLightenTarget(undefined)
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runRecommend = async () => {
        if (busy) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine('/ctxmgr recommend')
          if (!isSuccess(result)) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          const text = resultText(result)
          if (text === undefined) {
            setStatus({ kind: 'error', text: t('recommendEmpty') })
            return
          }
          setRecommendText(text)
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const runUndo = async (batchId) => {
        if (busy || !validBatchId(batchId)) return
        setBusy(true)
        setStatus(undefined)
        setPending(undefined)
        try {
          const result = await executeLine(`/ctxmgr undo-batch ${batchId}`)
          const text = resultText(result)
          if (text === undefined) {
            setStatus({ kind: 'error', text: failureText(result) })
            return
          }
          setStatus({ kind: 'success', text })
          setSelectedDeleted(new Set())
        } catch (error) {
          setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        } finally {
          await refreshCleanupState()
          setBusy(false)
        }
      }

      const batchButton = (batchId, action, label) => h('button', {
        type: 'button', className: 'dshmm-small', 'data-action': action,
        disabled: busy, onClick: () => runUndo(batchId),
      }, label)

      const renderAutoSettings = () => {
        if (!autoOpen) return null
        const latest = auto?.recentRestorable
        const enabledOverride = auto?.enabledSource === 'session' || auto?.override === true
        const defaultTurns = Number.isSafeInteger(auto?.defaultKeepRecentTurns) ? auto.defaultKeepRecentTurns : 1
        const currentTurns = Number.isSafeInteger(auto?.visible?.keepRecentTurns) ? auto.visible.keepRecentTurns : defaultTurns
        const draftValue = String(autoTurnsDraft).trim()
        const draftNumber = /^\d+$/.test(draftValue) ? Number(draftValue) : undefined
        const draftValid = draftNumber !== undefined && draftNumber >= 0 && draftNumber <= 50
        const turnsDirty = draftValid && (draftNumber !== currentTurns || auto?.turnsOverride !== true)
        return h('div', { className: 'dshmm-workbench', 'data-section': 'auto-prune' },
          h('h3', { className: 'dshmm-sectionTitle' }, t('autoSettings')),
          auto === undefined
            ? h('div', { role: 'status' }, cleanupStateError ? t('statusUnavailable') : t('busy'),
              cleanupStateError ? h('button', {
                type: 'button', className: 'dshmm-small', onClick: refreshCleanupState,
              }, t('retryStatus')) : null)
            : h(React.Fragment, null,
              h('div', { className: 'dshmm-workbenchRow', style: { gap: '8px' } },
                h('span', {
                  className: 'dshmm-pill',
                  'data-on': auto.effective === 'on' ? 'true' : 'false',
                  'data-custom': enabledOverride || auto.turnsOverride === true ? 'true' : 'false',
                },
                  t(auto.effective === 'on' ? (auto.enabledSource === 'session' || auto.source === 'session' ? 'autoStateOn' : 'autoStateOnGlobal')
                    : (auto.enabledSource === 'session' || auto.source === 'session' ? 'autoStateOff' : 'autoStateOffGlobal'))),
                h('span', { className: 'dshmm-note' },
                  t('autoRules', { turns: currentTurns, chars: auto.visible?.minChars }),
                  ' · ',
                  t(enabledOverride || auto.turnsOverride === true ? 'autoSourceSession' : 'autoSourceGlobal')),
              ),
              Array.isArray(auto.visible?.excludedTools) && auto.visible.excludedTools.length > 0
                ? h('div', { className: 'dshmm-note' }, t('autoExcluded', { tools: auto.visible.excludedTools.join(', ') })) : null,
              h('div', { className: 'dshmm-workbenchRow', 'data-row': 'auto-turns' },
                h('span', { className: 'dshmm-filterLabel' }, t('autoTurnsLabel')),
                h('input', {
                  type: 'number', min: 0, max: 50, step: 1,
                  className: 'dshmm-cleaninput dshmm-turnsInput',
                  value: autoTurnsDraft,
                  disabled: busy,
                  'aria-label': t('autoTurnsLabel'),
                  'data-field': 'auto-turns',
                  onChange: (event) => setAutoTurnsDraft(event.target.value),
                  onBlur: () => {
                    if (draftValue === '') { setAutoTurnsDraft(String(currentTurns)); return }
                    if (draftValid && turnsDirty) void runAutoTurns(draftNumber)
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      if (draftValid && turnsDirty) void runAutoTurns(draftNumber)
                    }
                  },
                }),
                h('span', { className: 'dshmm-filterLabel' }, t('autoTurnsUnit')),
                h('div', { className: 'dshmm-turnsActions' },
                  h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } },
                    [1, 2, 3, 5].map((preset) => h('button', {
                      key: preset,
                      type: 'button',
                      className: preset === currentTurns ? 'dshmm-small dshmm-chipActive' : 'dshmm-small',
                      'data-action': 'auto-turns-preset',
                      'data-turns': String(preset),
                      disabled: busy,
                      onClick: () => { setAutoTurnsDraft(String(preset)); void runAutoTurns(preset) },
                    }, t('autoTurnsPreset', { count: preset }))),
                  ),
                  h('button', {
                    type: 'button', className: 'dshmm-small dshmm-primary', 'data-action': 'auto-turns-apply',
                    disabled: busy || !draftValid || !turnsDirty,
                    onClick: () => void runAutoTurns(draftValue),
                  }, t('autoTurnsApply')),
                  auto?.turnsOverride === true
                    ? h('button', {
                      type: 'button', className: 'dshmm-small', 'data-action': 'auto-turns-reset', disabled: busy,
                      onClick: () => void runAutoTurns('default'),
                    }, t('autoTurnsReset', { turns: defaultTurns }))
                    : null,
                ),
              ),
              h('div', { className: 'dshmm-note' }, t('autoWindowNote')),
              h('div', { className: 'dshmm-note' },
                auto?.turnsOverride === true ? `${t('autoTurnsCustomized')} · ` : '',
                t('autoOffNote')),
              h('div', { className: 'dshmm-workbenchBar' },
                h('button', {
                  type: 'button', className: auto.effective === 'on' ? 'dshmm-small' : 'dshmm-small dshmm-primary',
                  'data-action': 'auto-switch', disabled: busy,
                  onClick: () => void runAuto(auto.effective === 'on' ? 'off' : 'on'),
                }, t(auto.effective === 'on' ? 'autoDisable' : 'autoEnable')),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                  enabledOverride
                    ? h('button', {
                      type: 'button', className: 'dshmm-small', 'data-action': 'auto-follow', disabled: busy,
                      onClick: () => void runAuto('follow'),
                    }, t('autoFollowGlobal'))
                    : null,
                  h('button', {
                    type: 'button', className: 'dshmm-small', 'data-action': 'auto-preview', disabled: busy,
                    onClick: () => void runAuto('preview'),
                  }, t('autoPreviewAction')),
                  validBatchId(latest?.batchId) && latest.count > 0
                    ? batchButton(latest.batchId, 'auto-restore', t('autoRestoreBatch', { count: latest.count })) : null,
                ),
              ),
              autoPreview?.revision === cleanupRevision.preview && autoPreview.rules === autoRulesKey
                ? h(React.Fragment, null,
                  h('div', { className: 'dshmm-note' }, t('autoPreviewNote')),
                  h('pre', { className: 'dshmm-pre dshmm-preWrap', 'data-preview': 'auto' }, autoPreview.text)) : null,
              Array.isArray(auto.recent) && auto.recent.length > 0
                ? h('details', null,
                  h('summary', null, t('autoHistoryLabel')),
                  h('ul', null, auto.recent.map((row) => h('li', { key: row.placeholderSeq }, t('autoHistoryRow', {
                    seq: row.placeholderSeq, tool: row.tool, original: row.originalTurn ?? '—',
                    applied: Number.isSafeInteger(row.appliedTurn) && Number.isSafeInteger(row.appliedStep)
                      ? t('autoAppliedAt', { turn: row.appliedTurn, step: row.appliedStep }) : t('autoAppliedUnknown'),
                  }))))) : null,
            ),
        )
      }

      const renderManualBatches = () => manualBatches.length === 0 ? null : h(
        'details', { className: 'dshmm-workbench', 'data-section': 'undo-batches' },
        h('summary', null, t('batchHistory')),
        manualBatches.map((row) => h('div', { key: row.batchId, className: 'dshmm-workbenchActions' },
          h('span', null, t('batchRow', {
            operation: t(({ delete: 'batchDelete', 'delete-turn': 'batchDeleteTurn', lighten: 'batchLighten' })[row.op] ?? 'batchOps'),
            id: row.batchId.slice(0, 8), count: row.restorableCount,
          })),
          batchButton(row.batchId, 'undo-batch', t('batchUndo')),
        )),
      )

      const confirmPending = () => {
        if (pending === undefined) return
        run(pending.kind === 'turns' ? 'deleteturn' : 'delete', pending.seqs)
      }

      const renderCurrent = (item) => {
        const pinned = pinnedSeqs.has(item.seq)
        const placeholder = item.placeholder
        const pinBlocked = placeholder !== undefined && !pinned
        const lightenOpen = lightenTarget !== undefined && lightenTarget.seq === item.seq
        // Eligibility mirrors the Host's lighten gate. The UI only disables
        // an entry it can already tell is refused; the Host stays the judge
        // for anything else and its refusal text is shown verbatim.
        const lightenReason = pinned
          ? t('pinnedBlocked')
          : item.role !== 'tool'
            ? t('lightenOnlyTool')
            : placeholder !== undefined
              ? t('lightenAlready')
              : item.isError
                ? t('lightenErrorResult')
                : item.plainText !== true
                  ? t('lightenNotPlain')
                  : undefined
        const canLighten = lightenReason === undefined
        return h(
          'div',
          {
            className: `dshmm-row${lightenOpen ? ' dshmm-rowOpen' : ''}`,
            key: item.seq,
            'data-role': item.role,
            'data-pinned': pinned ? 'true' : undefined,
          },
          h(
            'label',
            { className: 'dshmm-checkWrap' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: !pinned && selectedItems.has(item.seq),
              disabled: busy || pinned,
              title: pinned ? t('pinnedRow') : undefined,
              'aria-label': `Select #${item.seq}`,
              onChange: (event) => toggleCurrent(item.seq, event.target.checked),
            }),
          ),
          h('span', { className: 'dshmm-role' }, t(item.role)),
          item.role === 'user'
            ? h('span', { className: 'dshmm-chip dshmm-chipProtect', title: t('protectedUser') }, t('protectedChip'))
            : null,
          pinned
            ? h('span', { className: 'dshmm-chip dshmm-chipLock', title: t('lockedHint') }, t('lockedChip'))
            : null,
          placeholder !== undefined
            ? h(
              'span',
              { className: 'dshmm-chip dshmm-chipLight', title: t('lightenedTitle') },
              placeholder.mode !== undefined
                ? t('lightenedWithMode', { mode: placeholder.mode })
                : t('autoPrunedChip'),
            )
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
              item.role === 'tool' && typeof item.toolName === 'string' && item.toolName.length > 0
                ? ` · ${t('toolNameMeta', { name: item.toolName })}`
                : '',
              item.tokens !== undefined && Number.isFinite(item.tokens)
                ? ` · ${t('tokenSuffix', { tokens: Math.round(item.tokens).toLocaleString('en-US') })}`
                : '',
            ),
          ),
          h(
            'div',
            { className: 'dshmm-actions' },
            item.role === 'tool' && placeholder === undefined
              ? h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-iconbtn dshmm-iconbtnNeutral',
                  title: lightenReason === undefined ? t('lighten') : lightenReason,
                  'aria-label': t('lighten'),
                  'aria-expanded': lightenOpen ? 'true' : 'false',
                  'data-active': lightenOpen ? 'true' : undefined,
                  'data-action': 'lighten',
                  disabled: busy || !canLighten || lightenOpen,
                  onClick: () => {
                    if (busy || !canLighten || lightenOpen) return
                    setLightenTarget({ seq: item.seq, mode: 'metadata' })
                    setStatus(undefined)
                  },
                },
                h(IconBolt),
              )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dshmm-iconbtn dshmm-iconbtnNeutral',
                title: pinned ? t('unpinThis') : pinBlocked ? t('pinPlaceholder') : t('pinThis'),
                'aria-label': pinned ? t('unpinThis') : pinBlocked ? t('pinPlaceholder') : t('pinThis'),
                'aria-pressed': pinned ? 'true' : 'false',
                'data-active': pinned ? 'true' : undefined,
                'data-action': 'pin',
                disabled: busy || pinBlocked,
                onClick: () => togglePin(item),
              },
              pinned ? h(IconLock) : h(IconUnlock),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dshmm-iconbtn',
                title: pinned ? t('pinnedBlocked') : t('delete'),
                'aria-label': t('delete'),
                'data-action': 'delete',
                disabled: busy || pinned,
                onClick: () => {
                  setPending({ kind: 'msgs', seqs: [item.seq], total: expansionFor(items, [item.seq]).size })
                  setStatus(undefined)
                },
              },
              h(IconTrash),
            ),
          ),
          lightenOpen
            ? h(
              'div',
              { className: 'dshmm-lightenBox' },
              h('span', { className: 'dshmm-lightenLabel' }, t('lightenModeLabel')),
              h(
                'select',
                {
                  className: 'dshmm-select',
                  'data-field': 'lighten-mode',
                  'aria-label': t('lightenModeLabel'),
                  value: lightenTarget.mode,
                  disabled: busy,
                  onChange: (event) => setLightenTarget({ seq: item.seq, mode: event.target.value }),
                },
                ['metadata', 'head', 'edges'].map((mode) => h(
                  'option',
                  { key: mode, value: mode },
                  t(`lightenMode_${mode}`),
                )),
              ),
              h('span', { className: 'dshmm-lightenHint' }, t('lightenHint')),
              h(
                'div',
                { className: 'dshmm-lightenActions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshmm-small',
                    'data-action': 'lighten-cancel',
                    disabled: busy,
                    onClick: () => setLightenTarget(undefined),
                  },
                  t('cancel'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshmm-small',
                    'data-action': 'lighten-confirm',
                    disabled: busy,
                    onClick: () => runLighten(item.seq, lightenTarget.mode),
                  },
                  t('lightenConfirm'),
                ),
              ),
            )
            : null,
        )
      }

      const renderTurn = (group) => {
        const own = group.items.find((item) => item.role === 'user')
        const preview = (own ?? group.items[0])?.preview ?? ''
        const inProgress = isTurnInProgress(group)
        const lockedSeqs = lockedSeqsByTurn.get(group.turn)
        const turnLocked = Array.isArray(lockedSeqs) && lockedSeqs.length > 0
        const lockedTitle = turnLocked ? t('turnLockedHint', { seqs: lockedSeqs.join('、') }) : undefined
        return h(
          'div',
          { className: 'dshmm-row', key: `turn-${group.turn}`, 'data-role': 'user', 'data-locked': turnLocked ? 'true' : undefined },
          h(
            'label',
            { className: 'dshmm-checkWrap' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: selectedTurnSet.has(group.turn) && !turnLocked,
              disabled: busy || turnLocked,
              'aria-label': `Select turn ${group.turn}`,
              title: lockedTitle,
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
              turnLocked ? ` · ${t('turnLockedChip')}` : '',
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
                title: lockedTitle ?? t('deleteTurn'),
                'aria-label': t('deleteTurn'),
                disabled: busy || turnLocked,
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
        if (op === 'lighten') return t('pendingOpLighten')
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

      // `selection` is undefined for non-selectable sections, otherwise
      // { allSelected, someSelected, selectableCount, onToggleAll }. The
      // checkbox only ever reflects/controls the rows that are visible and
      // selectable right now; an indeterminate state signals hidden picks.
      const sectionHeader = (title, count, selection, actions, collapse) => h(
        'div',
        { className: 'dshmm-section' },
        selection !== undefined
          ? h(
            'label',
            { className: 'dshmm-selectAll' },
            h('input', {
              type: 'checkbox',
              className: 'dshmm-check',
              checked: selection.allSelected,
              disabled: busy || selection.selectableCount === 0,
              title: selection.selectableCount === 0 ? t('selectAllUnavailable') : undefined,
              ref: (node) => {
                if (node !== null && node !== undefined) node.indeterminate = selection.someSelected === true
              },
              onChange: selection.onToggleAll,
            }),
            selection.allSelected ? t('clearSelection') : t('selectAll'),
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
            h('div', { className: 'dshmm-statsRow' },
              h('span', { className: 'dshmm-statChip' }, t('statVisible'), ' ', h('b', null, items.length)),
              h('span', { className: 'dshmm-statChip' }, '≈ ', h('b', null, totalTokens.toLocaleString('en-US')), ' tok'),
              h('span', { className: 'dshmm-statChip', 'data-tone': pinnedCount > 0 ? 'warn' : undefined }, t('statPinned'), ' ', h('b', null, pinnedCount)),
              deleted.length > 0 ? h('span', { className: 'dshmm-statChip' }, t('statDeleted'), ' ', h('b', null, deleted.length)) : null,
            ),
            h(
              'div',
              { className: 'dshmm-filterbar' },
              h('input', {
                type: 'search',
                className: 'dshmm-search',
                value: query,
                disabled: busy,
                placeholder: t('searchPlaceholder'),
                'aria-label': t('searchLabel'),
                'data-field': 'search',
                onChange: (event) => setQuery(event.target.value),
              }),
              h('span', { className: 'dshmm-filterLabel' }, t('filterLabel')),
              h(
                'select',
                {
                  className: 'dshmm-select',
                  value: roleFilter,
                  disabled: busy,
                  'aria-label': t('filterLabel'),
                  'data-field': 'role',
                  onChange: (event) => setRoleFilter(event.target.value),
                },
                h('option', { value: 'all' }, t('filterAll')),
                ['user', 'assistant', 'tool', 'context'].map((role) => h(
                  'option',
                  { key: role, value: role },
                  t('filterRole', { role: t(role) }),
                )),
              ),
              toolNames.length === 0
                ? null
                : h(
                  'select',
                  {
                    className: 'dshmm-select',
                    value: effectiveToolFilter,
                    disabled: busy,
                    'aria-label': t('toolFilterLabel'),
                    title: t('toolFilterLabel'),
                    'data-field': 'tool',
                    onChange: (event) => setToolFilter(event.target.value),
                  },
                  h('option', { value: 'all' }, t('toolFilterAll')),
                  toolNames.map((name) => h('option', { key: name, value: name }, name)),
                ),
              h(
                'select',
                {
                  className: 'dshmm-select',
                  value: sortMode,
                  disabled: busy,
                  'aria-label': t('sortLabel'),
                  title: t('sortLabel'),
                  'data-field': 'sort',
                  onChange: (event) => setSortMode(event.target.value),
                },
                h('option', { value: 'conversation' }, t('sortConversation')),
                h('option', { value: 'tokens-desc' }, t('sortTokensDesc')),
                h('option', { value: 'tokens-asc' }, t('sortTokensAsc')),
              ),
              filterActive
                ? h('span', { className: 'dshmm-filterCount' }, t('filterCount', { shown: filteredItems.length, total: items.length }))
                : null,
            ),
            hiddenSelectedSeqs.length === 0
              ? null
              : h(
                'div',
                { className: 'dshmm-hiddenHint', role: 'status' },
                h('span', null, t('hiddenSelected', { count: hiddenSelectedSeqs.length })),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dshmm-small',
                    'data-action': 'clear-hidden',
                    disabled: busy,
                    onClick: clearHiddenSelection,
                  },
                  t('clearHiddenSelection'),
                ),
              ),
            h(
              'div',
              { className: 'dshmm-workbench' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dshmm-workbenchToggle',
                  'aria-expanded': workbenchOpen ? 'true' : 'false',
                  onClick: () => setWorkbenchOpen((value) => !value),
                },
                h('span', { className: 'dshmm-chevron' }, workbenchOpen ? '▾' : '▸'),
                h('span', { className: 'dshmm-sectionTitle' }, t('cleanTitle')),
                h(
                  'span',
                  { className: 'dshmm-workbenchMeta' },
                  t('cleanSummary', {
                    strategy: t(`cleanStrategy_${cleanStrategy}`),
                    budget: cleanBudget,
                    pinned: pinnedCount,
                  }),
                ),
              ),
              workbenchOpen
                ? h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'dshmm-workbenchRow' },
                    h('span', { className: 'dshmm-filterLabel' }, t('cleanBudget')),
                    h('input', {
                      type: 'number',
                      min: 1,
                      step: 1000,
                      className: 'dshmm-cleaninput',
                      value: cleanBudget,
                      disabled: busy,
                      'aria-label': t('cleanBudget'),
                      placeholder: t('cleanBudget'),
                      'data-field': 'clean-budget',
                      onChange: (event) => setCleanBudget(event.target.value),
                    }),
                    h('span', { className: 'dshmm-filterLabel' }, t('cleanStrategy')),
                    h(
                      'select',
                      {
                        className: 'dshmm-select',
                        value: cleanStrategy,
                        disabled: busy,
                        'aria-label': t('cleanStrategy'),
                        'data-field': 'clean-strategy',
                        onChange: (event) => setCleanStrategy(event.target.value),
                      },
                      ['space', 'balanced', 'cache'].map((strategy) => h(
                        'option',
                        { key: strategy, value: strategy },
                        t(`cleanStrategy_${strategy}`),
                      )),
                    ),
                    h(
                      'div',
                      { className: 'dshmm-workbenchActions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshmm-small dshmm-primary',
                          'data-action': 'clean-preview',
                          disabled: busy,
                          onClick: runCleanPreview,
                        },
                        t('cleanPreview'),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshmm-small',
                          'data-action': 'clean-execute',
                          'data-danger': 'true',
                          disabled: busy || !previewUsable,
                          title: previewUsable ? t('cleanExecuteHint') : t('cleanNeedPreview'),
                          onClick: runCleanExecute,
                        },
                        t('cleanExecute'),
                      ),
                    ),
                  ),
                  h('div', { className: 'dshmm-note', 'data-note': 'strategy' }, t(`cleanStrategyNote_${cleanStrategy}`)),
                  h('div', { className: 'dshmm-note' }, t('cleanPolicy')),
                  h('div', { className: 'dshmm-note' }, t('cleanEstimateNote')),
                  cleanPreview === undefined
                    ? null
                    : h(
                      React.Fragment,
                      null,
                      h('div', { className: 'dshmm-subhead' }, t('cleanPreviewResult')),
                      h(
                        'pre',
                        { className: 'dshmm-pre', 'data-preview': 'clean', 'data-plan': cleanPreview.planId ?? '' },
                        cleanPreview.text,
                      ),
                      previewNote === undefined
                        ? null
                        : h('div', { className: 'dshmm-note dshmm-warn' }, previewNote),
                    ),
                  h(
                    'div',
                    { className: 'dshmm-workbenchRow' },
                    h('span', { className: 'dshmm-filterLabel' }, t('recommendTitle')),
                    h(
                      'div',
                      { className: 'dshmm-workbenchActions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'dshmm-small',
                          'data-action': 'recommend',
                          disabled: busy,
                          onClick: runRecommend,
                        },
                        recommendText === undefined ? t('recommendLoad') : t('recommendRefresh'),
                      ),
                    ),
                  ),
                  recommendText === undefined
                    ? null
                    : h('pre', { className: 'dshmm-pre', 'data-preview': 'recommend' }, recommendText),
                )
                : null,
            ),
          ),
          status === undefined
            ? null
            : h(
              'div',
              { className: 'dshmm-banner', 'data-kind': status.kind, role: 'status' },
              status.text,
              receiptBatch === undefined ? null : restorableReceipt
                ? batchButton(receiptBatch, 'undo-this', t('batchUndoThis'))
                : h('div', { className: 'dshmm-note' }, t('batchWait')),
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
                    'data-action': 'cancel-confirm',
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
                    'data-action': 'confirm-delete',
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
            renderAutoSettings(),
            renderManualBatches(),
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
                        {
                          allSelected: allTurnsSelected,
                          someSelected: someTurnsSelected,
                          selectableCount: selectableTurns.length,
                          onToggleAll: toggleAllTurns,
                        },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dshmm-small',
                            'data-danger': 'true',
                            'data-action': 'delete-selected-turns',
                            disabled: busy || selectedTurns.length === 0,
                            onClick: () => setPending({ kind: 'turns', seqs: selectedTurns }),
                          },
                          t('deleteSelected', { count: selectedTurns.length }),
                        ),
                      ),
                      turnGroups.map(renderTurn),
                    ),
                  sectionHeader(
                    t('currentSection'),
                    items.length,
                    {
                      allSelected: allCurrentSelected,
                      someSelected: someCurrentSelected,
                      selectableCount: selectableVisible.length,
                      onToggleAll: toggleAllCurrent,
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dshmm-small',
                        'data-danger': 'true',
                        'data-action': 'delete-selected-messages',
                        disabled: busy || currentSelectedSeqs.length === 0,
                        onClick: () => setPending({
                          kind: 'msgs',
                          seqs: currentSelectedSeqs,
                          total: expansionFor(items, currentSelectedSeqs).size,
                        }),
                      },
                      t('deleteSelected', { count: currentSelectedSeqs.length }),
                    ),
                    { collapsed: currentCollapsed, onToggle: () => setCurrentCollapsed((value) => !value) },
                  ),
                  items.length === 0
                    ? h('div', { className: 'dshmm-empty' }, t('empty'))
                    : currentCollapsed
                      ? null
                      : filteredItems.length === 0
                        ? h('div', { className: 'dshmm-empty' }, t('filterEmpty'))
                        : visibleItems.map(renderCurrent),

                  pendingGroups.length === 0
                    ? null
                    : h(
                      React.Fragment,
                      null,
                      sectionHeader(t('pendingSection'), pendingGroups.length, undefined, null),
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
                        {
                          allSelected: allDeletedSelected,
                          someSelected: someDeletedSelected,
                          selectableCount: restorableDeleted.length,
                          onToggleAll: toggleAllDeleted,
                        },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dshmm-small',
                            'data-action': 'restore-selected',
                            disabled: busy || deletedSelectedSeqs.length === 0,
                            onClick: () => run('restore', deletedSelectedSeqs),
                          },
                          t('restoreSelected', { count: deletedSelectedSeqs.length }),
                        ),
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
            h('button', {
              type: 'button', className: 'dshmm-small dshmm-autoBtn', 'data-action': 'auto-settings',
              'data-on': auto?.effective === 'on' ? 'true' : 'false',
              'aria-expanded': autoOpen, onClick: () => {
                if (!autoOpen) {
                  void refreshCleanupState()
                  if (listRef.current !== null) listRef.current.scrollTop = 0
                }
                setAutoOpen((value) => !value)
              },
            },
              h('span', { className: 'dshmm-pill', 'data-on': auto?.effective === 'on' ? 'true' : 'false' }, t('autoSettings')),
              auto === undefined ? null : h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
                auto.effective === 'on' ? t('autoOnShort') : t('autoOffShort')),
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
        const httpFetch = typeof fetch === 'function' ? fetch : undefined
        const manager = createManager(ctx.sessions, ctx.remote, httpFetch)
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
