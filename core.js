/**
 * Pure helpers shared by the Host half of the message manager.
 *
 * The session surface is the model-visible projection of the append-only log.
 * Deleting one message means appending a surface replacement whose derived
 * message is empty, so later model requests no longer see the shadowed node
 * while the raw log and the Chat transcript stay intact.
 */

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

export {
  callIdOf,
  foldSurface,
  hiddenTranscriptEntries,
  isTombstone,
  isTombstoneKind,
  LEGACY_TOMBSTONE_KINDS,
  messageIdOf,
  parseRestoredTombstoneId,
  pendingRecallCards,
  SURFACE_TYPES,
  surfacedRecallCards,
  TOMBSTONE_KIND,
}

/** Message carried by one surface event, or undefined for non-surface events. */
export function messageOf(event) {
  if (event === undefined || event === null) return undefined
  if (event.type === 'user/message') return event.data
  return event.data?.message
}

/** Stable role label used by the Host listing. */
export function roleOf(event) {
  switch (event.type) {
    case 'user/message':
      return event.data?.source?.kind === 'user' ? 'user' : 'context'
    case 'assistant/message':
      return 'assistant'
    case 'tool/result':
      return 'tool'
    case 'developer/message':
      return 'context'
    default:
      return 'system'
  }
}

/** Tool-call ids requested by one assistant message. */
export function toolCallIdsOf(event) {
  if (event.type !== 'assistant/message') return []
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return []
  const ids = []
  for (const block of content) {
    if (block?.type === 'tool-call' && typeof block.id === 'string') ids.push(block.id)
  }
  return ids
}

/** Whether one message event carries a tool-addition/removal block. */
export function hasToolChange(event) {
  const content = event?.data?.message?.content
  return Array.isArray(content)
    && content.some((block) => block?.type === 'tool-addition' || block?.type === 'tool-removal')
}

/** Collapse one message's content blocks into a one-line preview. */
export function previewOf(message, limit = 160) {
  const content = Array.isArray(message?.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') parts.push(block.text)
        break
      case 'tool-call':
        parts.push(`tool:${typeof block.name === 'string' ? block.name : '?'}`)
        break
      case 'image':
        parts.push('[image]')
        break
      case 'file':
        parts.push(`[file${block.attachment?.name ? `: ${block.attachment.name}` : ''}]`)
        break
      case 'tool-addition':
        parts.push(`+${String(block.toolName)}`)
        break
      case 'tool-removal':
        parts.push(`-${String(block.toolName)}`)
        break
      case 'reasoning':
        break
      default:
        break
    }
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (text.length === 0) return ''
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}



/** Whether a surface event should appear in the management list. */
function visibleSurfaceEvent(event) {
  if (event.type === 'system/message') return false
  const message = messageOf(event)
  if (message === undefined) return false
  const content = message.content
  if ((event.type === 'developer/message' || event.type === 'assistant/message')
    && (!Array.isArray(content) || content.length === 0)) return false
  return true
}

/** Fixed text-density estimate: 4 characters per token (token-meter heuristic). */
export const ESTIMATE_CHARS_PER_TOKEN = 4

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
export function isCjkCodePoint(codePoint) {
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

/**
 * Heuristically price a text fragment: CJK / full-width characters at about one
 * token each, all other characters at 1/4 token.
 * @param text - the fragment to price; non-strings price as 0.
 * @returns heuristic tokens (rounded up).
 */
export function estimateTextTokens(text) {
  return Math.ceil(textUnits(text) / ESTIMATE_CHARS_PER_TOKEN)
}

/**
 * Heuristically price one message in tokens. ASCII text keeps the
 * dsh-token-meter fixed density (4 characters per token); CJK / full-width
 * characters price at about one token each (see {@link estimateTextTokens}),
 * because the 4-chars rule underprices them roughly fourfold. Per-block and
 * role framing overhead are added on top. This is still an estimate only:
 * dense JSON and mixed scripts stay approximate, so every token figure this
 * plugin surfaces is labeled as an estimate.
 * @param message - message (event.data for user, event.data.message otherwise).
 * @param isSystem - price as a rendered system prompt (no per-block overhead).
 * @returns heuristic tokens; 0 for empty content (e.g. tombstones).
 */
export function estimateMessageTokens(message, isSystem = false) {
  if (message === undefined || message === null) return 0
  const content = Array.isArray(message.content) ? message.content : []
  if (content.length === 0) return 0
  if (isSystem) {
    let units = 0
    for (const block of content) {
      units += textUnits(block?.type === 'text' ? (block.text ?? '') : JSON.stringify(block))
    }
    return Math.ceil(units / ESTIMATE_CHARS_PER_TOKEN) + 4
  }
  let tokens = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += estimateTextTokens(block.text ?? '') + 4
        break
      case 'tool-call':
        tokens += estimateTextTokens(block.name ?? '')
          + estimateTextTokens(block.arguments ?? '')
          + 4
        break
      default:
        // Merge-extensible/unknown blocks (and image references, whose request
        // price is route-owned) keep a conservative structural JSON price.
        tokens += 4 + estimateTextTokens(JSON.stringify(block))
    }
  }
  return tokens + 4
}

/**
 * Project current surface events into display items, oldest first.
 * `events` is either a complete surface snapshot or the folded output of
 * {@link foldSurface} resolved back to events.
 * @param tokensBySeq - optional seq→tokens map (e.g. from ctx.tokenMeter
 *   measure nodes) overriding the local heuristic per surface node.
 */
export function itemsFromSurface(events, tokensBySeq = undefined) {
  const items = []
  let currentTurn = 0
  let currentStep = 0
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (typeof event?.data?.turn === 'number' && Number.isSafeInteger(event.data.turn)) currentTurn = event.data.turn
    if (typeof event?.data?.step === 'number' && Number.isSafeInteger(event.data.step)) currentStep = event.data.step
    if (!visibleSurfaceEvent(event)) continue
    const message = messageOf(event)
    const content = Array.isArray(message.content) ? message.content : []
    const tokens = content.length === 0
      ? 0 // empty/tombstone messages occupy nothing
      : tokensBySeq !== undefined && tokensBySeq.has(event.seq)
        ? tokensBySeq.get(event.seq)
        : estimateMessageTokens(message, event.type === 'system/message')
    const callIds = toolCallIdsOf(event)
    let turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined
    let step = Number.isSafeInteger(event.data?.step) ? event.data.step : undefined
    if (turn === undefined || step === undefined) {
      for (let next = index + 1; next < events.length; next += 1) {
        const data = events[next]?.data
        if (Number.isSafeInteger(data?.turn) && Number.isSafeInteger(data?.step)) {
          turn = data.turn
          step = data.step
          break
        }
      }
    }
    items.push({
      seq: event.seq,
      time: event.time,
      type: event.type,
      role: roleOf(event),
      turn: turn ?? currentTurn,
      step: step ?? currentStep,
      messageId: typeof message.id === 'string' ? message.id : undefined,
      preview: previewOf(message),
      callIds,
      toolCallId: event.type === 'tool/result' && typeof message.toolCallId === 'string' ? message.toolCallId : undefined,
      blocks: content.length,
      tokens,
    })
  }
  return items
}

/**
 * Plan a token-budget "clean": choose an ordered set of deletable messages
 * whose estimated tokens roughly reach the budget.
 *
 * Candidates are only large tool / assistant messages; user and context
 * messages are never cleaned, and the most recent items on the surface are
 * protected so the live conversation stays intact. Candidates are ranked by
 * estimated tokens, descending, and taken until the budget is (first) met.
 * @param items - display items from {@link itemsFromSurface} (tokens required).
 * @param targetTokens - the token budget to free.
 * @param options - minCandidateTokens (default 100) and protectRecent
 *   (default 3) thresholds.
 */
export function planClean(items, targetTokens, options = {}) {
  const minTokens = options.minCandidateTokens ?? 100
  const protectRecent = Math.max(0, options.protectRecent ?? 3)
  const protectedSeqs = new Set(
    items.slice(Math.max(0, items.length - protectRecent)).map((item) => item.seq),
  )
  const candidates = items
    .filter((item) => (item.role === 'tool' || item.role === 'assistant')
      && (item.tokens ?? 0) >= minTokens
      && !protectedSeqs.has(item.seq))
    // Total order: tokens descending, then surface order, so equal-priced
    // candidates are always chosen deterministically.
    .sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || a.seq - b.seq)
  const chosen = []
  const chosenItems = []
  let estimatedFreedTokens = 0
  for (const candidate of candidates) {
    if (estimatedFreedTokens >= targetTokens) break
    chosen.push(candidate.seq)
    chosenItems.push(candidate)
    estimatedFreedTokens = estimatedFreedTokens + (candidate.tokens ?? 0)
  }
  return {
    chosen,
    chosenItems,
    candidates: candidates.map((item) => ({ seq: item.seq, role: item.role, tokens: item.tokens ?? 0 })),
    estimatedFreedTokens,
    meetsTarget: estimatedFreedTokens >= targetTokens,
  }
}

/**
 * Dry-run preview for {@link planClean}: exactly what a budget clean would
 * remove, priced the same way, without touching the surface.
 *
 * The preview is the plan, not a guess: the same `planClean` result powers the
 * real clean, so the seqs listed here are the seqs that a confirmed run would
 * delete (unless the surface changed in between).
 * @param plan - the result of {@link planClean}.
 * @param targetTokens - the requested budget, for the header line.
 * @param previewLimit - how many would-be deletions to list (default 10).
 */
export function formatCleanPlan(plan, targetTokens, previewLimit = 10) {
  const target = Number.isSafeInteger(targetTokens)
    ? targetTokens.toLocaleString('en-US')
    : String(targetTokens ?? 0)
  const chosenItems = Array.isArray(plan?.chosenItems) ? plan.chosenItems : []
  const candidateCount = Array.isArray(plan?.candidates) ? plan.candidates.length : 0
  const freed = Number.isSafeInteger(plan?.estimatedFreedTokens) ? plan.estimatedFreedTokens : 0
  const limit = Math.max(1, Number.isSafeInteger(previewLimit) ? previewLimit : 10)
  const lines = [`按预算清理预览（目标 ≈${target} tokens，未删除任何消息）：`]
  if (chosenItems.length === 0) {
    lines.push(`候选池 ${candidateCount} 条里没有可清理的消息——只有用户/上下文消息，或剩下的都太小、太新被保护。`)
    lines.push('想放宽：/ctxmgr clean <目标tokens> --min 50 --protect 1（候选阈值与保护条数）。')
    return lines.join('\n')
  }
  lines.push(`将从 ${candidateCount} 条候选里清理 ${chosenItems.length} 条，预计释放 ≈${freed.toLocaleString('en-US')} tokens（启发式估算）。`)
  const shown = chosenItems.slice(0, limit)
  for (const item of shown) {
    const role = item.role === 'tool' ? '工具' : item.role === 'assistant' ? '助手' : String(item.role ?? '?')
    const preview = typeof item.preview === 'string' && item.preview.length > 0
      ? item.preview.length > 60 ? `${item.preview.slice(0, 60)}…` : item.preview
      : '（无预览）'
    lines.push(`  #${item.seq} ${role} ≈${(item.tokens ?? 0).toLocaleString('en-US')} tok · ${preview}`)
  }
  if (chosenItems.length > shown.length) lines.push(`  …另 ${chosenItems.length - shown.length} 条未展开`)
  if (!plan?.meetsTarget && Number.isSafeInteger(targetTokens)) {
    const gap = Math.max(0, targetTokens - freed)
    lines.push('', `候选池不够：最多只能释放 ≈${freed.toLocaleString('en-US')} tokens，离目标还差 ≈${gap.toLocaleString('en-US')}。`)
  }
  lines.push('', `确认执行：/ctxmgr clean ${Number.isSafeInteger(targetTokens) ? targetTokens : target}`)
  lines.push('删除复用按条删除的墓碑与持久队列，之后仍可 /ctxmgr undo-batch 撤销。')
  return lines.join('\n')
}

/** Boundary turn/step for a tombstone: prefer the deleted nodes, then neighbors. */
export function boundaryFor(events, indices) {
  const valid = (data) => Number.isSafeInteger(data?.turn) && Number.isSafeInteger(data?.step)
  for (const index of indices) {
    const data = events[index]?.data
    if (valid(data)) return { turn: data.turn, step: data.step }
  }
  const first = Math.min(...indices)
  for (let index = first + 1; index < events.length; index += 1) {
    const data = events[index]?.data
    if (valid(data)) return { turn: data.turn, step: data.step }
  }
  for (let index = first - 1; index >= 0; index -= 1) {
    const data = events[index]?.data
    if (valid(data)) return { turn: data.turn, step: data.step }
  }
  return { turn: 0, step: 0 }
}

/**
 * Plan one message deletion over a complete current surface.
 *
 * Deleting a tool result also removes its owning assistant message and every
 * sibling result of that message, and deleting an assistant message removes its
 * tool results, so the derived history never keeps a tool call without an answer
 * (or the reverse). The returned runs are contiguous surface ranges, in surface
 * order, each replaceable by a single tombstone event.
 */
function deletionIndex(events) {
  const bySeq = new Map()
  const assistants = new Map()
  const results = new Map()
  const add = (map, key, index) => {
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(index)
  }
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event) continue
    if (!bySeq.has(event.seq)) bySeq.set(event.seq, index)
    for (const id of toolCallIdsOf(event)) add(assistants, id, index)
    if (event.type === 'tool/result') add(results, event.data?.message?.toolCallId, index)
  }
  return { bySeq, assistants, results }
}

export function planDeletion(events, targetSeq, indexed = undefined) {
  const targetIndex = indexed ? indexed.bySeq.get(targetSeq) ?? -1 : events.findIndex((event) => event.seq === targetSeq)
  if (targetIndex < 0) return { ok: false, reason: 'not-found' }
  const target = events[targetIndex]
  if (target.type === 'system/message') return { ok: false, reason: 'system' }
  // A tombstone is already an invisible replacement; deleting it would nest
  // replacements and produce an empty recall pointer. Restore is the way out.
  if (isTombstone(target)) return { ok: false, reason: 'tombstone' }
  if (target.type === 'tool/result' && typeof target.data?.message?.toolCallId !== 'string') {
    return { ok: false, reason: 'unsupported' }
  }

  const chosen = new Set([targetIndex])
  const addAssistantGroup = (index) => {
    chosen.add(index)
    const callIds = new Set(toolCallIdsOf(events[index]))
    if (callIds.size === 0) return
    if (indexed) {
      for (const id of callIds) for (const i of indexed.results.get(id) ?? []) chosen.add(i)
      return
    }
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]
      if (event.type !== 'tool/result') continue
      if (callIds.has(event.data?.message?.toolCallId)) chosen.add(i)
    }
  }

  if (target.type === 'assistant/message') {
    addAssistantGroup(targetIndex)
  } else if (target.type === 'tool/result') {
    const callId = target.data.message.toolCallId
    let ownerFound = false
    if (indexed) {
      for (const i of indexed.assistants.get(callId) ?? []) {
        ownerFound = true
        addAssistantGroup(i)
      }
    } else {
      for (let i = 0; i < events.length; i += 1) {
        const event = events[i]
        if (event.type !== 'assistant/message') continue
        if (!toolCallIdsOf(event).includes(callId)) continue
        ownerFound = true
        addAssistantGroup(i)
      }
    }
    if (!ownerFound) chosen.add(targetIndex)
  }

  const indices = [...chosen].sort((a, b) => a - b)
  const runs = []
  let run = null
  for (const index of indices) {
    if (run !== null && index === run.endIndex + 1) {
      run.endIndex = index
      run.seqs.push(events[index].seq)
      continue
    }
    run = { startIndex: index, endIndex: index, seqs: [events[index].seq] }
    runs.push(run)
  }
  return {
    ok: true,
    target,
    indices,
    runs: runs.map((entry) => ({
      startSeq: entry.seqs[0],
      endSeq: entry.seqs[entry.seqs.length - 1],
      seqs: entry.seqs,
    })),
    count: indices.length,
    targetSeq,
  }
}



/** Shortest useful recall pointer: how many removed messages one tombstone names. */
export const RECALL_MAX_ENTRIES = 8
/** Recall preview length; keeps the pointer tiny and avoids copying message text. */
export const RECALL_PREVIEW_LIMIT = 80

/**
 * Build the recall pointer stored inside one tombstone.
 *
 * Each entry names the original seq, its role, and a one-line gist. The gist is
 * an excerpt, never the full message, so a tombstone cannot leak content that
 * the surrounding context no longer carries.
 * @param events - originals being removed, in surface order.
 * @returns recall entries, capped at {@link RECALL_MAX_ENTRIES}.
 */
export function buildRecall(events) {
  const recall = []
  for (const event of events) {
    if (recall.length >= RECALL_MAX_ENTRIES) break
    if (event === undefined || event === null || typeof event.seq !== 'number') continue
    const message = event.type === 'user/message' ? event.data : event.data?.message
    recall.push({
      seq: event.seq,
      role: roleOf(event),
      preview: previewOf(message, RECALL_PREVIEW_LIMIT),
    })
  }
  return recall
}

/**
 * Durable payload of an invisible replacement node.
 *
 * `batchId` ties the tombstone to one auditable batch operation: the ledger
 * record for that batch lists every tombstone it wrote, so an undo can name
 * exactly the nodes one user action produced while the tombstone kind stays
 * the only marker the restore planner relies on.
 * @param turn - open turn coordinate; the node must match an open step.
 * @param step - open step coordinate.
 * @param id - fresh message id for the invisible node.
 * @param batchId - optional batch identifier written into the source.
 * @param recall - optional short pointers to the removed messages.
 */
export function tombstoneData(turn, step, id, batchId = undefined, recall = undefined) {
  const source = typeof batchId === 'string' && batchId.length > 0
    ? { kind: TOMBSTONE_KIND, batchId }
    : { kind: TOMBSTONE_KIND }
  // A recall pointer turns "deleted" into "unloaded": the original seq and a
  // one-line gist stay addressable from inside the tombstone, while no full
  // message text is duplicated into the tombstone.
  if (Array.isArray(recall) && recall.length > 0) {
    // Copy the entries: the tombstone must not alias caller-owned objects.
    source.recall = recall.slice(0, RECALL_MAX_ENTRIES).map((entry) => ({
      seq: entry?.seq,
      role: entry?.role,
      preview: entry?.preview,
    }))
  }
  return {
    turn,
    step,
    message: {
      id,
      role: 'developer',
      content: [],
      source,
    },
  }
}



/**
 * Classify the deleted records currently reachable from the surface.
 *
 * Mirrors the restore planner's capability boundaries without throwing: a
 * record is restorable when the same content would pass {@code planRestore}.
 * @param events - current surface events, oldest first (tombstones included).
 * @param bySeq - full-log index used to recover replaced originals.
 * @returns deleted-record descriptors in surface order.
 */
export function deletedFromSurface(events, bySeq) {
  const restored = new Set()
  for (const event of events) {
    if (event === undefined || event === null || event.type !== 'assistant/message') continue
    const seq = parseRestoredTombstoneId(event.data?.message?.id)
    if (seq !== undefined) restored.add(seq)
  }
  const records = []
  for (const event of events) {
    if (event === undefined || event === null || event.type !== 'developer/message') continue
    if (!isTombstoneKind(event.data?.message?.source?.kind)) continue
    const op = event.surfaceOp
    if (op === null || typeof op !== 'object' || op.op !== 'replace') continue
    if (restored.has(event.seq)) continue
    const targets = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    const originals = targets.map((seq) => bySeq.get(seq))
    const known = originals.filter((original) => original !== undefined)
    const missing = targets.length - known.length
    const assistant = known.find((original) => original.type === 'assistant/message')
    const calls = assistant === undefined ? [] : toolCallIdsOf(assistant)
    const results = known.filter((original) => original.type === 'tool/result')
    let restorable = false
    let reason = ''
    if (targets.length === 1) {
      const original = known[0]
      if (original === undefined) restorable = true
      else if (original.type === 'user/message') restorable = true
      else if (original.type === 'developer/message' && !hasToolChange(original)) restorable = true
      else if (original.type === 'assistant/message' && calls.length === 0) {
        restorable = original.data?.message?.content?.length > 0
        reason = 'appended'
      } else if (original.type === 'tool/result') reason = 'tool'
      else reason = 'group'
    } else if (assistant !== undefined && calls.length > 0 && missing === 0
      && results.length === targets.length - 1) {
      const callIds = new Set(calls)
      const resultIds = new Set(results.map((original) => original.data?.message?.toolCallId))
      restorable = callIds.size === resultIds.size && [...callIds].every((id) => resultIds.has(id))
      reason = restorable ? 'appended' : 'group'
    } else {
      reason = missing > 0 ? 'missing' : 'group'
    }
    records.push({
      tombstoneSeq: event.seq,
      batchId: typeof event.data?.message?.source?.batchId === 'string'
        ? event.data.message.source.batchId
        : undefined,
      recall: Array.isArray(event.data?.message?.source?.recall)
        ? event.data.message.source.recall
        : [],
      targetSeqs: [...targets],
      count: targets.length,
      items: known.map((original) => ({
        seq: original.seq,
        role: roleOf(original),
        preview: previewOf(original.type === 'user/message' ? original.data : original.data?.message),
      })),
      restorable,
      reason,
    })
  }
  return records
}

/** Human-readable Host listing for a command or tool result. */
export function formatList(items, deleted = [], pending = [], limit = 30) {
  const lines = []
  const totalTokens = items.reduce((total, item) => total + (item.tokens ?? 0), 0)
  if (items.length === 0) {
    lines.push('当前模型上下文中没有可管理的消息。')
  } else {
    const shown = items.length > limit ? items.slice(-limit) : items
    const omitted = items.length - shown.length
    lines.push(`当前模型上下文中共 ${items.length} 条可管理消息，估算占用约 ${totalTokens.toLocaleString('en-US')} tokens${omitted > 0 ? `，仅显示最近 ${shown.length} 条` : ''}：`)
    for (const item of shown) {
      const tokensLabel = `≈${(item.tokens ?? 0).toLocaleString('en-US')} tok`
      lines.push(`#${item.seq} [${item.role}] [${tokensLabel}] ${item.preview.length > 0 ? item.preview : '（空消息）'}`)
    }
    if (omitted > 0) lines.push(`（更早的 ${omitted} 条请在标题栏的“上下文管理”中查看。）`)
  }
  if (pending.length > 0) {
    lines.push('', `排队中（下一回合生效，共 ${pending.length} 项）：`)
    for (const entry of pending) {
      lines.push(`#${entry.recordSeq} ${entry.op} #${entry.targetSeq}`)
    }
  }
  if (deleted.length > 0) {
    lines.push('', `已删除 ${deleted.length} 条记录（restore 使用 #后的删除记录序号）：`)
    for (const record of deleted.slice(-20)) {
      const first = record.items[0]
      const recalled = Array.isArray(record.recall) ? record.recall : []
      const summary = record.items.length === 1 && first !== undefined
        ? `${first.role} · ${first.preview.length > 0 ? first.preview : '（空消息）'}`
        : record.items.length === 0 && recalled.length > 0
          ? `召回指针 · #${recalled[0].seq} ${recalled[0].role} · ${recalled[0].preview.length > 0 ? recalled[0].preview : '（空消息）'}`
          : `删除组 · ${record.count} 条`
      const note = record.restorable
        ? record.reason === 'appended' ? '恢复到末尾' : '恢复到原位置'
        : '不可恢复'
      // Name the original seqs so a user can pull the exact events back with
      // session_event_read instead of guessing from the tombstone seq.
      const recallNote = recalled.length > 0
        ? ` · 可召回 ${recalled.map((entry) => `#${entry.seq}`).join(',')}`
        : ''
      lines.push(`#${record.tombstoneSeq} ← ${summary}（${note}${recallNote}）`)
    }
  }
  lines.push('', '删除：/ctxmgr delete <序号,...>')
  lines.push('整轮：/ctxmgr deleteturn <轮号,...>（list-turns 查看轮号）')
  lines.push('清理：/ctxmgr clean <目标tokens>（自动挑选大体积工具/助手消息，保护用户消息与最近消息）')
  lines.push('恢复：/ctxmgr restore <删除记录序号,...>（也可在标题栏的上下文管理弹窗中操作）')
  lines.push('删除只会从后续模型请求的上下文中移除该消息，原始会话日志与聊天记录仍会保留。token 数为启发式估算：ASCII 按 4 字符/token、中日韩与全角字符约 1 字符/token，密集 JSON 仍是近似值。')
  return lines.join('\n')
}



/**
 * Group the surface's content nodes into conversation turns, oldest first.
 *
 * A node's turn comes from its own `data.turn`; a tombstone is invisible here
 * (it derives no message), so a fully deleted turn disappears from the list.
 * Injected context (runtime snapshots and reminders) carries the turn it was
 * injected under and therefore joins that turn.
 * @param events - current surface events, oldest first.
 * @param bySeq - full-log index, kept for signature symmetry with the other
 *   surface projections.
 * @returns turn descriptors: { turn, seqs, messages, tokens, preview }.
 */
export function turnsFromSurface(events, bySeq = new Map()) {
  const groups = new Map()
  for (const event of events) {
    if (event === undefined || event === null) continue
    if (!visibleSurfaceEvent(event)) continue
    const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined
    if (!Number.isSafeInteger(turn)) continue
    const message = messageOf(event)
    const role = roleOf(event)
    const preview = previewOf(message)
    const group = groups.get(turn) ?? { turn, seqs: [], messages: [], tokens: 0 }
    group.seqs.push(event.seq)
    group.messages.push({ seq: event.seq, role, preview })
    groups.set(turn, group)
  }
  for (const group of groups.values()) {
    const own = group.messages.find((entry) => entry.role === 'user')
    group.preview = (own ?? group.messages[0])?.preview ?? ''
  }
  return [...groups.values()].sort((a, b) => a.turn - b.turn)
}

/**
 * Attach per-turn estimated token totals to turn descriptors.
 * @param turns - descriptors from {@link turnsFromSurface}.
 * @param items - display items from {@link itemsFromSurface} (tokens required);
 *   each message is attributed to exactly one turn.
 */
export function addTurnTokens(turns, items) {
  const byTurn = new Map()
  for (const item of items) byTurn.set(item.turn, (byTurn.get(item.turn) ?? 0) + (item.tokens ?? 0))
  for (const turn of turns) turn.tokens = byTurn.get(turn.turn) ?? 0
  return turns
}

/**
 * Ledger entries an undo request could mean, most specific match first.
 *
 * Undo reuses the restore path, so a batch qualifies whenever it recorded at
 * least one tombstone and was either applied or durably queued. A full batch id
 * wins outright; otherwise the id is treated as a prefix, and the caller must
 * refuse an ambiguous prefix rather than silently undoing a guess.
 * @param batches - ledger entries from the Host's batch scan, in log order.
 * @param batchId - optional full id or prefix.
 * @returns every qualifying entry matching the id (all of them when omitted).
 */
export function matchUndoBatches(batches, batchId = undefined) {
  if (!Array.isArray(batches)) return []
  const eligible = batches.filter((entry) => entry !== null && typeof entry === 'object'
    && entry.op !== 'undo'
    && Array.isArray(entry.tombstoneSeqs) && entry.tombstoneSeqs.length > 0
    && (entry.result === 'applied' || entry.result === 'queued'))
  if (typeof batchId !== 'string' || batchId.length === 0) return eligible
  const exact = eligible.filter((entry) => entry.batchId === batchId)
  if (exact.length > 0) return exact
  return eligible.filter((entry) => typeof entry.batchId === 'string'
    && entry.batchId.startsWith(batchId))
}

/**
 * Choose the batch an undo request targets: a named batch (id or unambiguous
 * prefix), or the most recent batch that still has tombstones worth restoring.
 * @param batches - ledger entries from the Host's batch scan, in log order.
 * @param batchId - optional full id or unambiguous prefix.
 * @returns the chosen ledger entry, or undefined when nothing qualifies.
 */
export function pickUndoBatch(batches, batchId = undefined) {
  const matches = matchUndoBatches(batches, batchId)
  if (matches.length === 0) return undefined
  if (typeof batchId === 'string' && batchId.length > 0) {
    return matches.length === 1 ? matches[0] : undefined
  }
  return matches[matches.length - 1]
}

/**
 * Manual batches that can still be undone right now, newest first.
 *
 * A batch is listed when it actually landed (at least one `applied` ledger row)
 * and still owns at least one active deletion record in `liveSeqs` (callers pass
 * `activeTombstoneSeqSet` so restored copies that leave an invisible tombstone
 * behind are excluded) that is not already queued in `pendingRestoreSeqs`.
 * This deliberately drops:
 * - pending/queued work: it has no applied tombstone to restore yet;
 * - tombstones already queued for restore (no duplicate undo while in flight);
 * - absorbed targets: a later skipped row in the same batch contributes no
 *   deletion record, so it can never inflate the count;
 * - background auto-prune batches: they have their own `auto undo` entry.
 *
 * `count` is the number of messages the applied rows removed; `restorableCount`
 * counts distinct live deletion records (tombstones) that undo can restore.
 * They can differ when one deletion group has several messages.
 * @param batches - ledger entries from the Host, in log order.
 * @param liveSeqs - current surface nodes (array or Set).
 */
/**
 * Build a Set of surface sequences from array/Set input.
 */
function toSeqSet(value) {
  if (value instanceof Set) return new Set(value)
  return new Set(Array.isArray(value) ? value : [])
}

/**
 * Whether a batch has deletion tombstones that are still on the surface AND not
 * already covered by an unacknowledged restore in the durable queue.
 *
 * An `op: 'undo'` ledger record alone never hides a batch: undo for assistant or
 * tool groups is written when queued, and if that restore later fails (or only
 * partially lands), the surviving tombstones must stay undoable.
 */
function remainingUndoableTombstones(entries, liveSet, pendingRestoreSet) {
  const restorableSeqs = []
  const seen = new Set()
  const applied = entries.filter((entry) => entry.result === 'applied')
  for (const row of applied) {
    for (const seq of Array.isArray(row.tombstoneSeqs) ? row.tombstoneSeqs : []) {
      if (!Number.isSafeInteger(seq) || !liveSet.has(seq) || pendingRestoreSet.has(seq) || seen.has(seq)) continue
      seen.add(seq)
      restorableSeqs.push(seq)
    }
  }
  return { applied, restorableSeqs }
}

export function manualUndoCandidates(batches, liveSeqs = [], pendingRestoreSeqs = []) {
  if (!Array.isArray(batches)) return []
  const live = toSeqSet(liveSeqs)
  const pendingRestore = toSeqSet(pendingRestoreSeqs)
  const groups = new Map()
  for (const entry of batches) {
    if (entry === null || typeof entry !== 'object' || typeof entry.batchId !== 'string'
      || entry.batchId.length === 0) continue
    if (entry.op === 'auto-prune' || entry.op === 'undo') continue
    let group = groups.get(entry.batchId)
    if (group === undefined) {
      group = []
      groups.set(entry.batchId, group)
    }
    group.push(entry)
  }
  const candidates = []
  for (const [batchId, entries] of groups) {
    const { applied, restorableSeqs } = remainingUndoableTombstones(entries, live, pendingRestore)
    if (applied.length === 0) continue
    let count = 0
    for (const row of applied) {
      if (Number.isSafeInteger(row.count) && row.count > 0) count += row.count
      else if (Array.isArray(row.seqs)) count += row.seqs.length
    }
    if (restorableSeqs.length === 0) continue
    const last = applied[applied.length - 1]
    candidates.push({
      batchId,
      op: applied[0].op,
      count,
      restorableCount: restorableSeqs.length,
      restorableSeqs,
      recordSeq: Number.isSafeInteger(last.recordSeq) ? last.recordSeq : null,
      time: Number.isFinite(last.time) ? last.time : null,
      result: 'applied',
    })
  }
  return candidates.sort((a, b) => (b.recordSeq ?? -1) - (a.recordSeq ?? -1))
}

/**
 * The most recent still-restorable auto-prune batch, or undefined.
 *
 * Sharing this with `auto undo` and the structured UI state keeps "restore the
 * recent automatic batch" and the button's enabled/count state in lockstep.
 * Only deletion records still present on the surface count as restorable.
 * @param batches - ledger entries from the Host, in log order.
 * @param liveSeqs - current surface nodes (array or Set).
 */
export function latestRestorableAutoBatch(batches, liveSeqs = [], pendingRestoreSeqs = []) {
  if (!Array.isArray(batches)) return undefined
  const live = toSeqSet(liveSeqs)
  const pendingRestore = toSeqSet(pendingRestoreSeqs)
  const groups = new Map()
  for (const entry of batches) {
    if (entry === null || typeof entry !== 'object' || entry.op !== 'auto-prune'
      || typeof entry.batchId !== 'string' || entry.batchId.length === 0) continue
    let group = groups.get(entry.batchId)
    if (group === undefined) {
      group = []
      groups.set(entry.batchId, group)
    }
    group.push(entry)
  }
  let best
  for (const [batchId, entries] of groups) {
    const { restorableSeqs } = remainingUndoableTombstones(entries, live, pendingRestore)
    if (restorableSeqs.length === 0) continue
    const last = entries[entries.length - 1]
    const recordSeq = Number.isSafeInteger(last.recordSeq) ? last.recordSeq : -1
    if (best === undefined || recordSeq > best.recordSeq) {
      best = {
        batchId,
        op: 'auto-prune',
        count: restorableSeqs.length,
        restorableCount: restorableSeqs.length,
        restorableSeqs,
        tombstoneSeqs: restorableSeqs,
        recordSeq,
        time: Number.isFinite(last.time) ? last.time : null,
        result: 'applied',
      }
    }
  }
  return best
}

/** Human-readable label for a ledger result. */
function batchResultLabel(result) {
  return result === 'applied'
    ? '成功'
    : result === 'queued'
      ? '排队中'
      : result === 'failed' ? '失败' : '跳过'
}

/** Human-readable audit trail for the batch ledger. */
export function formatBatches(batches, limit = 20) {
  if (!Array.isArray(batches) || batches.length === 0) {
    return [
      '还没有操作台账：每次删除、整轮删除或按预算清理都会记一条。',
      '',
      '撤销最近一次：/ctxmgr undo-batch（有台账后可用）',
    ].join('\n')
  }
  // One operation can append several records — queued when it was written,
  // then applied (or kept queued) at replay — so the ledger must read as one
  // row per batch, not as N operations. Grouping by batchId keeps the audit
  // trail truthful without the append-only log having to be rewritten.
  const groups = new Map()
  const order = []
  for (const entry of batches) {
    if (entry === null || typeof entry !== 'object') continue
    const key = typeof entry.batchId === 'string' && entry.batchId.length > 0
      ? entry.batchId
      : `record:${entry.recordSeq}`
    if (!groups.has(key)) {
      groups.set(key, [])
      order.push(key)
    }
    groups.get(key).push(entry)
  }
  const collapsed = order.map((key) => {
    const entries = groups.get(key)
    const results = []
    for (const entry of entries) {
      if (!results.includes(entry.result)) results.push(entry.result)
    }
    return { entries, results, final: entries[entries.length - 1] }
  })
  // Clamp so limit=0 cannot accidentally mean "show everything".
  const safeLimit = Math.max(1, Number.isSafeInteger(limit) ? limit : 20)
  const shown = collapsed.length > safeLimit ? collapsed.slice(-safeLimit) : collapsed
  const lines = collapsed.length === batches.length
    ? [`操作台账（共 ${collapsed.length} 个批次，显示最近 ${shown.length} 个）：`]
    : [`操作台账（共 ${collapsed.length} 个批次 / ${batches.length} 条记录，显示最近 ${shown.length} 个）：`]
  for (const group of shown) {
    const entry = group.final
    const short = typeof entry.batchId === 'string' ? entry.batchId.slice(0, 8) : '未知'
    // One batch can span several records: a queued operation is applied one
    // target at a time at replay, so each target gets its own applied/skipped
    // record. Total the rows that actually landed (falling back to the queued
    // estimate when nothing has landed yet) so the row reports the batch, not
    // just its last record.
    const landed = group.entries.filter((candidate) => candidate.result === 'applied'
      || candidate.result === 'skipped' || candidate.result === 'failed')
    const basis = landed.length > 0
      ? landed
      : group.entries.filter((candidate) => candidate.result === 'queued')
    const pricedRows = basis.length > 0 ? basis : group.entries
    let tokens = 0
    let count = 0
    for (const row of pricedRows) {
      // Only applied/queued rows say how many messages the batch moved and how
      // much it relieved; a skipped or failed target removed nothing, so it must
      // not inflate either figure.
      if (row.result !== 'applied' && row.result !== 'queued') continue
      tokens += Number.isSafeInteger(row.estimatedFreedTokens) ? row.estimatedFreedTokens : 0
      if (Number.isSafeInteger(row.count) && row.count > 0) count += row.count
      else if (Array.isArray(row.seqs)) count += row.seqs.length
    }
    const result = group.results.map(batchResultLabel).join(' → ')
    const withReason = [...group.entries].reverse()
      .find((candidate) => typeof candidate.reason === 'string' && candidate.reason.length > 0)
    const reason = withReason !== undefined ? `（${withReason.reason}）` : ''
    // Undo rows count deletion records (tombstones), not messages, and a restore
    // frees no tokens — label them so the two units are never read as one.
    const undoRow = entry.op === 'undo'
    const unit = undoRow ? '条删除记录' : entry.op === 'auto-prune' ? '条工具结果' : '条消息'
    const tokenText = undoRow ? '—' : `≈${tokens.toLocaleString('en-US')} tok`
    let appliedAt = ''
    if (entry.op === 'auto-prune') {
      const located = [...group.entries].reverse().find((candidate) => (
        Number.isSafeInteger(candidate.appliedTurn) && Number.isSafeInteger(candidate.appliedStep)
      ))
      appliedAt = located === undefined
        ? ' · 清理时 turn/step 未知'
        : ` · 清理时 turn ${located.appliedTurn} step ${located.appliedStep}`
    }
    lines.push(`#${entry.recordSeq} ${short} · ${entry.op} · ${count} ${unit} · ${tokenText} · ${result}${reason}${appliedAt}`)
  }
  if (collapsed.length > shown.length) lines.push(`…另 ${collapsed.length - shown.length} 个更早的批次未展开`)
  lines.push('', '撤销最近一次：/ctxmgr undo-batch',
    '撤销指定批次：/ctxmgr undo-batch <batchId 前几位>（台账里 “·” 前的 8 位）')
  lines.push('台账与墓碑都写在会话日志里，只增不改，重启后仍可查；同一批次的「排队中 → 成功」是同一操作的两条记录，不是两次操作。')
  return lines.join('\n')
}
/** Human-readable turn listing for a command or tool result. */
export function formatTurns(turns, limit = 50) {
  if (turns.length === 0) return '当前上下文中没有可删除的对话轮。'
  const shown = turns.length > limit ? turns.slice(-limit) : turns
  const omitted = turns.length - shown.length
  const lines = [`当前上下文中共 ${turns.length} 轮对话${omitted > 0 ? `，仅显示最近 ${shown.length} 轮` : ''}：`]
  for (const turn of shown) {
    const mark = turn.inProgress ? '（进行中，删除将在下一次请求生效）' : ''
    const tokensLabel = ` · ≈${(turn.tokens ?? 0).toLocaleString('en-US')} tok`
    lines.push(`T${turn.turn} · ${turn.preview.length > 0 ? turn.preview : '（无用户提问）'} · ${turn.messages.length} 条${tokensLabel}${mark}`)
  }
  lines.push('', '删除整轮：/ctxmgr deleteturn <轮号,...>')
  lines.push('整轮删除会一并移除该轮的上下文注入；恢复仍按单条删除记录粒度进行。')
  return lines.join('\n')
}

// ---------------------------------------------------------------- auto-prune
//
// Opt-in, quiet background pruning of older tool results. Only the content of
// a `tool/result` node is swapped for a compact placeholder (DSH allows tool
// results to be surface-replaced only by changing `message.content`), so the
// tool-call pairing, the original append-only event and every other field stay
// intact. Everything here is pure: the Host owns appends, plugin records and
// the pin/setting bookkeeping.

/** Marker prefix shared by every auto-pruned tool-result placeholder. */
export const AUTO_PLACEHOLDER_PREFIX = '[ctxmgr auto-pruned'

/** Defaults for the automatic tool-result pruning; on by default, opt-out per patch or per session. */
export const AUTO_PRUNE_DEFAULTS = Object.freeze({
  enabled: true,
  keepRecentTurns: 1,
  minChars: 1000,
  preserveErrors: true,
  preserveNonText: true,
  excludedTools: Object.freeze(['skill', 'write', 'edit', 'task']),
  placeholderPreviewChars: 80,
})

/** Inclusive range for keepRecentTurns, shared by config schema, core and session overrides. */
export const AUTO_KEEP_TURNS_LIMIT = Object.freeze({ min: 0, max: 50 })

/** Whether a value is a valid integer for keepRecentTurns. */
export function isValidKeepRecentTurns(value) {
  return Number.isSafeInteger(value) && value >= AUTO_KEEP_TURNS_LIMIT.min && value <= AUTO_KEEP_TURNS_LIMIT.max
}

/**
 * Normalize the `autoPrune` patch config into a complete, validated object.
 * Invalid values fall back to the defaults and are reported once through the
 * optional logger; a typo must never silently change what gets pruned.
 */
export function autoPruneConfig(patchConfig, logger = undefined) {
  const raw = patchConfig !== null && typeof patchConfig === 'object'
    && patchConfig.autoPrune !== null && typeof patchConfig.autoPrune === 'object'
    && !Array.isArray(patchConfig.autoPrune)
    ? patchConfig.autoPrune
    : {}
  const warn = (message) => logger?.warn?.(`context-manager: ${message}`)
  const bool = (key, fallback) => {
    const value = raw[key]
    if (value === undefined) return fallback
    if (typeof value === 'boolean') return value
    warn(`配置项 autoPrune.${key} 只接受布尔值，收到 ${typeof value}；按默认值 ${fallback} 处理。`)
    return fallback
  }
  const int = (key, fallback, min, max) => {
    const value = raw[key]
    if (value === undefined) return fallback
    if (Number.isSafeInteger(value) && value >= min && value <= max) return value
    warn(`配置项 autoPrune.${key} 需要 ${min}..${max} 的整数，收到 ${String(value)}；按默认值 ${fallback} 处理。`)
    return fallback
  }
  let excludedTools = [...AUTO_PRUNE_DEFAULTS.excludedTools]
  if (raw.excludedTools !== undefined) {
    if (Array.isArray(raw.excludedTools)) {
      excludedTools = raw.excludedTools.filter((name) => typeof name === 'string' && name.length > 0)
    } else {
      warn(`配置项 autoPrune.excludedTools 只接受字符串数组，收到 ${typeof raw.excludedTools}；按默认值处理。`)
    }
  }
  return {
    enabled: bool('enabled', AUTO_PRUNE_DEFAULTS.enabled),
    keepRecentTurns: int('keepRecentTurns', AUTO_PRUNE_DEFAULTS.keepRecentTurns, AUTO_KEEP_TURNS_LIMIT.min, AUTO_KEEP_TURNS_LIMIT.max),
    minChars: int('minChars', AUTO_PRUNE_DEFAULTS.minChars, 1, 10_000_000),
    preserveErrors: bool('preserveErrors', AUTO_PRUNE_DEFAULTS.preserveErrors),
    preserveNonText: bool('preserveNonText', AUTO_PRUNE_DEFAULTS.preserveNonText),
    excludedTools,
    placeholderPreviewChars: int('placeholderPreviewChars', AUTO_PRUNE_DEFAULTS.placeholderPreviewChars, 0, 2000),
  }
}

/** Build a callId → tool name map from `tool/call` events (logs carry no toolName on results). */
export function collectToolNames(events) {
  const names = new Map()
  if (!Array.isArray(events)) return names
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/call') continue
    const callId = event.data?.callId
    const name = event.data?.name
    if (typeof callId === 'string' && callId.length > 0 && typeof name === 'string' && name.length > 0) {
      names.set(callId, name)
    }
  }
  return names
}

/** Whether a surface event is one of our auto-pruned tool-result placeholders. */
export function isAutoPlaceholder(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'tool/result') return false
  const content = event.data?.message?.content
  if (typeof content === 'string') return content.startsWith(AUTO_PLACEHOLDER_PREFIX)
  if (Array.isArray(content) && content.length === 1) {
    const first = content[0]
    return first !== null && typeof first === 'object' && typeof first.text === 'string'
      && first.text.startsWith(AUTO_PLACEHOLDER_PREFIX)
  }
  return false
}

/** Text of a tool/result content payload, plus whether any block is non-text. */
function toolResultContentInfo(content) {
  if (typeof content === 'string') return { text: content, hasNonText: false }
  if (!Array.isArray(content)) return { text: '', hasNonText: false }
  let text = ''
  let hasNonText = false
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      text = text.length === 0 ? block.text : `${text}\n${block.text}`
    } else if (block !== null && block !== undefined) {
      hasNonText = true
    }
  }
  return { text, hasNonText }
}

/**
 * One-line (or two, with a head preview) placeholder for an auto-pruned result.
 * Keeps the turn, tool name, original size and the freed-token estimate so the
 * model can judge whether re-reading is worth it.
 */
export function autoPlaceholderText(params = {}) {
  const tool = typeof params.tool === 'string' && params.tool.length > 0 ? params.tool : 'tool'
  const turnLabel = Number.isSafeInteger(params.turn) ? `turn ${params.turn}` : 'turn ?'
  const charsBefore = Number.isSafeInteger(params.charsBefore) ? params.charsBefore : 0
  const tokensBefore = Number.isSafeInteger(params.tokensBefore) ? params.tokensBefore : 0
  const head = `${AUTO_PLACEHOLDER_PREFIX} · ${turnLabel} · ${tool} · ${charsBefore} chars ≈ ${tokensBefore} tok]`
  const previewChars = Number.isSafeInteger(params.previewChars) ? params.previewChars : 0
  const text = typeof params.text === 'string' ? params.text : ''
  if (previewChars <= 0 || text.length === 0) return head
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length === 0) return head
  let width = 0
  let points = 0
  for (const codePoint of flat) {
    if (points >= previewChars) break
    width += codePoint.length
    points += 1
  }
  return `${head}\nhead: ${flat.slice(0, width)}${width < flat.length ? '…' : ''}`
}

function codePointLength(text) {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/**
 * Plan one auto-prune pass against the current surface.
 *
 * Window counting (B semantics): only completed turns (`turn < currentTurn`)
 * that carry at least one non-placeholder `tool/result` node occupy a slot in
 * the protected window. Pure-chat turns, aborted/empty turns and turns whose
 * tool results were manually deleted do not push older results out of the
 * window. Already-auto-pruned turns stay counted via their remaining
 * placeholders so the window never shifts backwards as results are pruned.
 *
 * Eligible results: `tool/result` nodes from turns older than the kept
 * tool-bearing turns (i.e. `turn < cutoffTurn` when fewer than `keepRecentTurns`
 * such turns exist beyond the cutoff), not already placeholders, not pinned,
 * not errors (when preserved), no non-text blocks (when preserved), not from
 * an excluded tool, and at least `minChars` code points long. Returns
 * candidates only; the Host appends the replacements inside the open step.
 * @param events - current surface events, oldest first.
 * @param options - { currentTurn, config, toolNames, pinnedCallIds, maxCandidates }.
 * @returns { targetMaxTurn, protectedTurns, cutoffTurn, candidates }.
 */
export function planAutoPrune(events, options = {}) {
  const config = options.config ?? AUTO_PRUNE_DEFAULTS
  const result = { targetMaxTurn: -1, protectedTurns: [], cutoffTurn: -1, candidates: [] }
  if (config.enabled !== true || !Number.isSafeInteger(options.currentTurn)) return result
  const keep = Number.isSafeInteger(config.keepRecentTurns) ? config.keepRecentTurns : AUTO_PRUNE_DEFAULTS.keepRecentTurns
  const protectedSet = new Set()
  if (Array.isArray(events)) {
    // Placeholders count as tool results of their turn: pruning one turn must
    // never slide the protected window onto the next turn. Turns whose results
    // were all manually deleted no longer have surface tool results and do not
    // occupy a slot in the protected window.
    const turnHasSurfaceResult = new Set()
    for (const event of events) {
      if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
      const turn = event.data?.turn
      if (Number.isSafeInteger(turn) && turn < options.currentTurn) turnHasSurfaceResult.add(turn)
    }
    const desc = [...turnHasSurfaceResult].sort((a, b) => b - a)
    for (let index = 0; index < Math.min(keep, desc.length); index += 1) protectedSet.add(desc[index])
    result.protectedTurns = desc.slice(0, Math.min(keep, desc.length)).sort((a, b) => a - b)
    result.cutoffTurn = result.protectedTurns.length > 0
      ? Math.min(...result.protectedTurns)
      : options.currentTurn
  }
  if (!Array.isArray(events) || result.cutoffTurn < 0) return result
  result.targetMaxTurn = result.cutoffTurn - 1
  const excluded = new Set(Array.isArray(config.excludedTools) ? config.excludedTools : [])
  const toolNames = options.toolNames instanceof Map ? options.toolNames : new Map()
  const pinned = options.pinnedCallIds instanceof Set ? options.pinnedCallIds : new Set()
  const minChars = Number.isSafeInteger(config.minChars) ? config.minChars : AUTO_PRUNE_DEFAULTS.minChars
  const previewChars = Number.isSafeInteger(config.placeholderPreviewChars)
    ? config.placeholderPreviewChars
    : AUTO_PRUNE_DEFAULTS.placeholderPreviewChars
  // A real pass writes one replacement per candidate inside a single request,
  // so the Host bounds the batch; preview keeps the full plan.
  const maxCandidates = Number.isSafeInteger(options.maxCandidates) && options.maxCandidates > 0
    ? options.maxCandidates
    : Number.POSITIVE_INFINITY
  for (const event of events) {
    if (result.candidates.length >= maxCandidates) break
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    const data = event.data
    const message = data?.message
    if (data === null || typeof data !== 'object' || message === null || typeof message !== 'object') continue
    const turn = data.turn
    if (!Number.isSafeInteger(turn) || turn >= result.cutoffTurn || protectedSet.has(turn)) continue
    if (isAutoPlaceholder(event)) continue
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
    if (callId.length > 0 && pinned.has(callId)) continue
    const tool = toolNames.get(callId)
      ?? (typeof message.toolName === 'string' && message.toolName.length > 0 ? message.toolName : undefined)
      ?? (typeof message.source?.toolName === 'string' && message.source.toolName.length > 0 ? message.source.toolName : undefined)
      ?? (typeof message.source?.name === 'string' && message.source.name.length > 0 ? message.source.name : undefined)
      ?? ''
    // Fail closed: without a toolCallId a restore cannot be pinned, and without
    // a resolvable tool name the exclusion list cannot be honoured — leave the
    // result alone rather than prune something the user asked to keep.
    if (callId.length === 0 || tool.length === 0) continue
    if (excluded.has(tool)) continue
    const isError = Boolean(data.error) || message.isError === true
    if (config.preserveErrors !== false && isError) continue
    const info = toolResultContentInfo(message.content)
    if (info.hasNonText && config.preserveNonText !== false) continue
    if (info.text.length === 0) continue
    const charsBefore = codePointLength(info.text)
    if (charsBefore < minChars) continue
    const tokensBefore = estimateTextTokens(info.text)
    const placeholderText = autoPlaceholderText({
      turn,
      tool,
      charsBefore,
      tokensBefore,
      text: info.text,
      previewChars,
    })
    const charsAfter = codePointLength(placeholderText)
    if (charsAfter >= charsBefore) continue
    const tokensAfter = estimateTextTokens(placeholderText)
    const placeholderContent = typeof message.content === 'string'
      ? placeholderText
      : [{ type: 'text', text: placeholderText }]
    result.candidates.push({
      seq: event.seq,
      turn,
      tool: tool.length > 0 ? tool : 'tool',
      callId,
      charsBefore,
      tokensBefore,
      charsAfter,
      tokensAfter,
      freedTokens: Math.max(0, tokensBefore - tokensAfter),
      placeholderText,
      placeholderContent,
    })
  }
  return result
}

/** Short description of the active auto-prune rules. */
export function autoRuleSummary(config = AUTO_PRUNE_DEFAULTS) {
  const excluded = Array.isArray(config.excludedTools) && config.excludedTools.length > 0
    ? `豁免 ${config.excludedTools.join(', ')}`
    : '无豁免工具'
  return `保留最近 ${config.keepRecentTurns} 轮 · ≥${config.minChars} 字 · ${config.preserveErrors ? '错误结果保留' : '错误结果也清'} · ${excluded}`
}

/** Turn-count label used by brief summaries; clarifies the tool-bearing window rule. */
export function autoTurnWindowLabel(turns) {
  return Number.isSafeInteger(turns) && turns > 0 ? `留 ${turns} 个有工具结果的轮` : '不留已结束轮（下一请求即清）'
}

/** One quiet line for the dialog / status check. */
export function formatAutoBrief(info = {}) {
  if (info.enabled !== true) return '自动清理：关'
  const config = info.config ?? AUTO_PRUNE_DEFAULTS
  const count = Number.isSafeInteger(info.count) ? info.count : 0
  const freed = Number.isSafeInteger(info.freedTokens) ? info.freedTokens : 0
  const cleaned = count > 0 ? ` · 已清 ${count} 条 ≈${freed.toLocaleString('en-US')} tok` : ''
  return `自动清理：开 · ${autoTurnWindowLabel(config.keepRecentTurns)} · ≥${config.minChars} 字${cleaned}`
}

/** Detailed on-demand status (command output; never shown automatically). */
export function formatAutoStatus(info = {}) {
  const config = info.config ?? AUTO_PRUNE_DEFAULTS
  const lines = []
  const overrideNote = info.override === true || info.enabledOverridden === true || info.keepTurnsOverridden === true
    ? ' · 本会话覆盖了补丁默认值' : ''
  const turnsNote = info.keepTurnsOverridden === true ? '（轮数为本会话自定义）' : ''
  const summaryWithTurns = (cfg) => autoRuleSummary(cfg).replace(
    `保留最近 ${cfg.keepRecentTurns} 轮`,
    `保留最近 ${cfg.keepRecentTurns} 个有工具结果的轮次${turnsNote}`,
  )
  if (info.enabled !== true) {
    lines.push(`自动清理：关（规则：${summaryWithTurns(config)}）${overrideNote}`)
    lines.push('开启：/ctxmgr auto on（只影响本会话，状态写入会话日志）')
    lines.push('调整保留轮数：/ctxmgr auto turns <0-50> · 恢复默认轮数：/ctxmgr auto turns default')
    return lines.join('\n')
  }
  lines.push(`自动清理：开（${summaryWithTurns(config)}）${overrideNote}`)
  const count = Number.isSafeInteger(info.count) ? info.count : 0
  const freed = Number.isSafeInteger(info.freedTokens) ? info.freedTokens : 0
  const lockNote = Number.isSafeInteger(info.lockedCount)
    ? `手动锁定 ${info.lockedCount} 条、恢复保护 ${Number.isSafeInteger(info.restoredProtectedCount) ? info.restoredProtectedCount : 0} 个工具调用（均不会被自动清理）`
    : `已固定跳过 ${Number.isSafeInteger(info.pins) ? info.pins : 0} 条`
  if (count === 0) {
    lines.push('本会话尚未自动清理任何工具结果；下一次请求开始时会按上面的规则检查旧轮次。')
    if (Number.isSafeInteger(info.lockedCount)) lines.push(lockNote + '。')
  } else {
    lines.push(`本会话已自动清理 ${count} 条工具结果，估算节省 ≈${freed.toLocaleString('en-US')} tok（启发式估算）；${lockNote}。`)
    const recent = Array.isArray(info.recent) ? info.recent.slice(-5) : []
    if (recent.length > 0) {
      lines.push('最近清理（/ctxmgr restore <序号> 可恢复单条，恢复后会固定不再被自动清理）：')
      for (const entry of recent) {
        const originalTurn = Number.isSafeInteger(entry.originalTurn)
          ? entry.originalTurn
          : Number.isSafeInteger(entry.turn) && entry.turn >= 0 ? entry.turn : null
        const originalLabel = originalTurn === null ? '原 turn 未知' : `原 turn ${originalTurn}`
        const appliedLabel = Number.isSafeInteger(entry.appliedTurn) && Number.isSafeInteger(entry.appliedStep)
          ? `清理时 turn ${entry.appliedTurn} step ${entry.appliedStep}`
          : '清理时 turn/step 未知（旧记录未记）'
        lines.push(`  #${entry.placeholderSeq} · ${originalLabel} → ${appliedLabel} · ${entry.tool} · ${entry.charsBefore} chars ≈${entry.freedTokens} tok`)
      }
    }
  }
  lines.push('预览：/ctxmgr auto preview · 恢复最近一批：/ctxmgr auto undo · 关闭：/ctxmgr auto off')
  return lines.join('\n')
}

/** Preview of what the next auto-prune pass would do (no mutation). */
export function formatAutoPreview(plan, config = AUTO_PRUNE_DEFAULTS) {
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : []
  const protectedLabel = Array.isArray(plan?.protectedTurns) && plan.protectedTurns.length > 0
    ? `保护的已结束工具轮：${plan.protectedTurns.join('、')}（纯文字/空轮不占名额）`
    : '当前没有需要保留的已结束工具结果轮'
  if (candidates.length === 0) {
    return `自动清理预览：下一轮没有符合条件的工具结果（${protectedLabel}；${autoRuleSummary(config)}）。`
  }
  const freed = candidates.reduce((sum, item) => sum + (item.freedTokens ?? 0), 0)
  const perPass = Number.isSafeInteger(plan?.maxPerPass) && plan.maxPerPass > 0 ? plan.maxPerPass : 40
  const shown = candidates.slice(0, perPass)
  const freedShown = shown.reduce((sum, item) => sum + (item.freedTokens ?? 0), 0)
  const batchNote = candidates.length > perPass
    ? `单次请求最多清理 ${perPass} 条（剩余 ${candidates.length - perPass} 条后续分批处理）`
    : `下一轮请求将清理这 ${candidates.length} 条`
  const lines = [`自动清理预览：符合条件的候选共 ${candidates.length} 条（${batchNote}；本轮预计释放 ≈${freedShown.toLocaleString('en-US')} tok）`]
  lines.push(`  ${protectedLabel}`)
  for (const item of shown.slice(0, 15)) {
    lines.push(`  #${item.seq} turn ${item.turn} · ${item.tool} · 原文 ${item.charsBefore} 字 → 约省 ${item.freedTokens} tok`)
  }
  if (shown.length > 15) lines.push(`  …另 ${shown.length - 15} 条本轮候选未展开`)
  lines.push('预览不改动任何内容，只列当前表面上的候选。')
  return lines.join('\n')
}

// #region planner-v2
// Group-aware cleanup planning (2.0). Everything below is pure: it reads the
// current surface and priced items, never mutates either, and never writes a
// session record. The legacy `planClean` / `formatCleanPlan` / `planDeletion`
// helpers above stay untouched so existing callers keep their contract.

/** Cleanup ordering strategies accepted by `planGroupedClean`. */
export const CLEANUP_STRATEGIES = Object.freeze(['space', 'balanced', 'cache'])

/** Short Chinese labels for the strategies (UI / previews). */
export const CLEANUP_STRATEGY_LABELS = Object.freeze({
  space: '空间优先',
  balanced: '均衡',
  cache: '缓存优先',
})

const CLEANUP_STRATEGY_NOTES = Object.freeze({
  space: '空间优先：按整组可释放的估算 token 从大到小选，优先用更少的组释放更多空间。',
  balanced: '均衡：把“每条受影响消息释放的 token”排名与“组在表面上的位置靠后”排名相加（两项同等权重），从和最小的组开始选；兼顾释放效率与保留靠前内容。',
  cache: '缓存优先：按组在当前表面上的最早位置从后往前选（表面索引越大越先），让未变化的前缀尽量长；只是基于删除位置的启发式，不估算真实缓存命中或账单。',
})

const CLEANUP_REC_READ_TOOL = /(read|view|cat|open)/i
const CLEANUP_REC_WRITE_TOOL = /(write|edit|patch|delete|remove|create)/i
const CLEANUP_REC_PATH_KEYS = Object.freeze([
  'file_path', 'filePath', 'path', 'file', 'filename', 'fileName',
  'target_file', 'targetFile', 'absolute_path', 'absolutePath',
])
const CLEANUP_REC_START_KEYS = Object.freeze([
  'start_line', 'startLine', 'line_start', 'lineStart', 'offset', 'from', 'start',
])
const CLEANUP_REC_END_KEYS = Object.freeze([
  'end_line', 'endLine', 'line_end', 'lineEnd', 'to', 'end',
])
const CLEANUP_REC_LIMIT_KEYS = Object.freeze([
  'limit', 'lines', 'line_count', 'lineCount', 'count',
])
const CLEANUP_REC_PRIORITY = Object.freeze({
  'duplicate-tool-call': 1,
  'duplicate-text': 2,
  'same-file-coverage': 3,
})

/** Normalize any iterable/array of candidate seqs into a Set of safe integers. */
function cleanupSeqSet(value) {
  const seqs = new Set()
  if (value === undefined || value === null) return seqs
  const source = value instanceof Set || Array.isArray(value) ? value : [value]
  for (const seq of source) {
    if (Number.isSafeInteger(seq)) seqs.add(seq)
  }
  return seqs
}

/** Normalize the shared protection thresholds of the grouped planner. */
function cleanupOptions(options = {}) {
  const source = options !== null && typeof options === 'object' ? options : {}
  const recentRaw = Number(source.protectRecent)
  const protectRecent = source.protectRecent === undefined || source.protectRecent === null || !Number.isFinite(recentRaw)
    ? 3
    : Math.max(0, Math.floor(recentRaw))
  const minRaw = Number(source.minCandidateTokens)
  const minCandidateTokens = source.minCandidateTokens === undefined || source.minCandidateTokens === null || !Number.isFinite(minRaw)
    ? 100
    : Math.max(0, Math.floor(minRaw))
  return { protectRecent, pinnedSeqs: cleanupSeqSet(source.pinnedSeqs), minCandidateTokens }
}

/** Normalize a strategy name; unknown/absent values fall back to `space`. */
function cleanupStrategy(value) {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (CLEANUP_STRATEGIES.includes(normalized)) return normalized
  }
  return 'space'
}

/** One contiguous surface range as { startSeq, endSeq, seqs }. */
function cleanupRun(events, startIndex, endIndex) {
  const seqs = []
  for (let index = startIndex; index <= endIndex; index += 1) seqs.push(events[index].seq)
  return { startSeq: seqs[0], endSeq: seqs[seqs.length - 1], seqs }
}

/** Merge surface indices into contiguous runs (adjacency is by surface index). */
function cleanupRunsFromIndices(events, indices) {
  const runs = []
  let start = null
  let previous = null
  for (const index of indices) {
    if (start === null) {
      start = index
      previous = index
      continue
    }
    if (index === previous + 1) {
      previous = index
      continue
    }
    runs.push(cleanupRun(events, start, previous))
    start = index
    previous = index
  }
  if (start !== null) runs.push(cleanupRun(events, start, previous))
  return runs
}

/**
 * Minimal ordered list of representative targets whose sequential deletion
 * (re-planned against the live surface) removes every index of one component.
 * Picks the target covering the most still-alive nodes each round; ties prefer
 * more released tokens, then the earlier target seq — fully deterministic.
 */
function cleanupTargetsForComponent(events, indices, priceOfSeq) {
  const remaining = new Set(indices)
  const targets = []
  while (remaining.size > 0) {
    const alive = [...remaining].sort((a, b) => a - b)
    const subEvents = alive.map((index) => events[index])
    const indexed = deletionIndex(subEvents)
    let best = null
    for (let subIndex = 0; subIndex < subEvents.length; subIndex += 1) {
      const event = subEvents[subIndex]
      if (event?.type !== 'assistant/message' && event?.type !== 'tool/result') continue
      const plan = planDeletion(subEvents, event.seq, indexed)
      if (!plan.ok) continue
      const covered = plan.indices.map((subPosition) => alive[subPosition])
      let tokens = 0
      for (const originalIndex of covered) tokens += priceOfSeq(events[originalIndex].seq)
      const candidate = { seq: event.seq, covered, count: covered.length, tokens }
      if (best === null
        || candidate.count > best.count
        || (candidate.count === best.count && candidate.tokens > best.tokens)
        || (candidate.count === best.count && candidate.tokens === best.tokens && candidate.seq < best.seq)) {
        best = candidate
      }
    }
    if (best === null) return null
    targets.push(best.seq)
    for (const originalIndex of best.covered) remaining.delete(originalIndex)
  }
  return targets
}

/**
 * Build the indivisible cleanup groups of the current surface.
 *
 * A group is a connected component of the deletion closure: deleting any one
 * of its members through {@link planDeletion} drags in all its tool results
 * and owning assistant messages, and transitive links (parallel calls, shared
 * call ids) merge into the same component. User / context / system messages
 * are never candidates. The newest `protectRecent` visible items and every
 * `pinnedSeqs` seq are protected: if any member of a group is protected the
 * whole group is blocked, so a later `planDeletion` expansion can never reach
 * a protected message that the planner did not price.
 *
 * @param events - current surface events, in surface order.
 * @param items - priced items from {@link itemsFromSurface}.
 * @param options - { protectRecent = 3, pinnedSeqs = [], minCandidateTokens = 100 }.
 * @returns { groups, eligible, blocked, protectedSeqs, protection, strategyNote }.
 *   Each group carries `seq` (representative target), `targetSeqs` (ordered
 *   targets), `seqs` (complete unique affected seqs, surface order), `runs`,
 *   `members`, `count`, `tokens`/`freedTokens` (unique metering), `runs`,
 *   `turns`, `span`, `firstIndex`/`lastIndex` (surface positions), `tombstones`,
 *   `preview`, `eligible` and `blocks` (machine code + human message).
 */
export function buildCleanupGroups(events, items, options = {}) {
  const evs = Array.isArray(events) ? events : []
  const its = Array.isArray(items) ? items : []
  const { protectRecent, pinnedSeqs, minCandidateTokens } = cleanupOptions(options)
  const itemBySeq = new Map()
  for (const item of its) {
    if (item !== null && typeof item === 'object' && Number.isSafeInteger(item.seq)) itemBySeq.set(item.seq, item)
  }
  const indexBySeq = new Map()
  for (let index = 0; index < evs.length; index += 1) {
    const event = evs[index]
    if (event !== null && typeof event === 'object' && Number.isSafeInteger(event.seq)) indexBySeq.set(event.seq, index)
  }
  const protectedSeqs = {
    recent: its.slice(Math.max(0, its.length - protectRecent)).map((item) => item?.seq).filter(Number.isSafeInteger),
    pinned: [...pinnedSeqs].sort((a, b) => a - b),
    user: its.filter((item) => item?.role === 'user').map((item) => item.seq).filter(Number.isSafeInteger),
    context: its.filter((item) => item?.role === 'context').map((item) => item.seq).filter(Number.isSafeInteger),
  }
  const recentSeqs = new Set(protectedSeqs.recent)
  const priceOfSeq = (seq) => {
    const item = itemBySeq.get(seq)
    if (item !== undefined && typeof item.tokens === 'number' && Number.isFinite(item.tokens)) return item.tokens
    const event = evs[indexBySeq.get(seq)]
    return estimateMessageTokens(messageOf(event), event?.type === 'system/message')
  }

  // Union-find over current surface indices, linking every node of every
  // candidate's planDeletion closure.
  const parent = new Map()
  const find = (index) => {
    let root = index
    while (parent.get(root) !== root) root = parent.get(root)
    let cursor = index
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor)
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }
  const ensure = (index) => {
    if (!parent.has(index)) parent.set(index, index)
  }
  const union = (a, b) => {
    const rootA = find(a)
    const rootB = find(b)
    if (rootA !== rootB) parent.set(rootB, rootA)
  }
  const indexed = deletionIndex(evs)
  for (let index = 0; index < evs.length; index += 1) {
    const event = evs[index]
    if (event === null || typeof event !== 'object') continue
    const role = roleOf(event)
    if (role !== 'assistant' && role !== 'tool') continue
    const plan = planDeletion(evs, event.seq, indexed)
    if (!plan.ok) continue
    ensure(index)
    for (const member of plan.indices) {
      ensure(member)
      union(index, member)
    }
  }
  const components = new Map()
  for (const index of [...parent.keys()].sort((a, b) => a - b)) {
    const root = find(index)
    if (!components.has(root)) components.set(root, [])
    components.get(root).push(index)
  }
  const groups = []
  for (const component of components.values()) {
    const indices = component.slice().sort((a, b) => a - b)
    const seqs = indices.map((index) => evs[index].seq)
    const members = indices.map((index) => {
      const event = evs[index]
      const item = itemBySeq.get(event.seq)
      const turn = Number.isSafeInteger(item?.turn)
        ? item.turn
        : Number.isSafeInteger(event.data?.turn) ? event.data.turn : undefined
      return {
        seq: event.seq,
        role: item?.role ?? roleOf(event),
        tokens: priceOfSeq(event.seq),
        turn,
      }
    })
    const tokens = members.reduce((sum, member) => sum + member.tokens, 0)
    const roles = { assistant: 0, tool: 0 }
    for (const member of members) {
      if (member.role === 'assistant' || member.role === 'tool') roles[member.role] += 1
    }
    const turns = [...new Set(members.map((member) => member.turn).filter(Number.isSafeInteger))]
      .sort((a, b) => a - b)
    const runs = cleanupRunsFromIndices(evs, indices)
    const targets = cleanupTargetsForComponent(evs, indices, priceOfSeq)
    const blocks = []
    const userSeqs = members.filter((member) => member.role === 'user').map((member) => member.seq)
    if (userSeqs.length > 0) {
      blocks.push({ code: 'user', seqs: userSeqs, message: `包含用户消息 ${userSeqs.map((seq) => `#${seq}`).join('、')}，整组保留` })
    }
    const contextSeqs = members.filter((member) => member.role === 'context').map((member) => member.seq)
    if (contextSeqs.length > 0) {
      blocks.push({ code: 'context', seqs: contextSeqs, message: `包含上下文消息 ${contextSeqs.map((seq) => `#${seq}`).join('、')}，整组保留` })
    }
    const systemSeqs = members.filter((member) => member.role === 'system').map((member) => member.seq)
    if (systemSeqs.length > 0) {
      blocks.push({ code: 'system', seqs: systemSeqs, message: `包含系统消息 ${systemSeqs.map((seq) => `#${seq}`).join('、')}，整组保留` })
    }
    const pinnedMembers = members.filter((member) => pinnedSeqs.has(member.seq)).map((member) => member.seq)
    if (pinnedMembers.length > 0) {
      blocks.push({ code: 'pinned', seqs: pinnedMembers, message: `包含已固定（pin）的消息 ${pinnedMembers.map((seq) => `#${seq}`).join('、')}，整组保留` })
    }
    const recentMembers = members.filter((member) => recentSeqs.has(member.seq)).map((member) => member.seq)
    if (recentMembers.length > 0) {
      blocks.push({ code: 'recent', seqs: recentMembers, message: `包含最近 ${protectRecent} 条受保护消息中的 ${recentMembers.map((seq) => `#${seq}`).join('、')}，整组保留` })
    }
    if (targets === null) {
      blocks.push({ code: 'unsupported', seqs: seqs.slice(), message: '这组消息无法由 planDeletion 安全成组删除' })
    }
    if (tokens < minCandidateTokens) {
      blocks.push({ code: 'below-min-tokens', seqs: seqs.slice(), message: `整组估算约 ${tokens} tokens，低于候选阈值 ${minCandidateTokens}` })
    }
    const targetSeqs = targets ?? []
    const representativeSeq = targetSeqs[0] ?? seqs[0]
    const previewItem = itemBySeq.get(representativeSeq) ?? itemBySeq.get(seqs[0])
    const representativeEvent = evs[indexBySeq.get(representativeSeq)]
    const preview = typeof previewItem?.preview === 'string'
      ? previewItem.preview
      : previewOf(messageOf(representativeEvent), 160)
    groups.push({
      id: `group-${representativeSeq}`,
      seq: representativeSeq,
      targetSeqs,
      seqs,
      runs,
      members,
      count: seqs.length,
      tokens,
      freedTokens: tokens,
      roles,
      turns,
      span: { startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
      firstIndex: indices[0],
      lastIndex: indices[indices.length - 1],
      tombstones: runs.length,
      preview,
      eligible: blocks.length === 0,
      blocks,
    })
  }
  return {
    groups,
    eligible: groups.filter((group) => group.eligible),
    blocked: groups.filter((group) => !group.eligible),
    protectedSeqs,
    protection: { protectRecent, pinnedSeqs: [...pinnedSeqs], minCandidateTokens },
    strategyNote: '分组规则：同一次工具调用闭包及其连通节点为一组；组内任一消息受保护或低于阈值时整组跳过。',
  }
}

/** Rank eligible groups by strategy; all comparisons are deterministic. */
function rankCleanupGroups(groups, strategy) {
  const list = groups.slice()
  if (strategy === 'space') {
    return list.sort((a, b) => b.tokens - a.tokens || a.seq - b.seq)
  }
  if (strategy === 'cache') {
    // Surface index, not seq value: a restored message may carry a new, larger
    // seq while sitting early on the surface.
    return list.sort((a, b) => b.firstIndex - a.firstIndex || b.tokens - a.tokens || a.seq - b.seq)
  }
  const density = (group) => (group.count > 0 ? group.tokens / group.count : 0)
  const byDensity = list.slice().sort((a, b) => density(b) - density(a) || b.tokens - a.tokens || a.seq - b.seq)
  const densityRank = new Map(byDensity.map((group, index) => [group, index + 1]))
  const byPosition = list.slice().sort((a, b) => b.firstIndex - a.firstIndex || b.tokens - a.tokens || a.seq - b.seq)
  const positionRank = new Map(byPosition.map((group, index) => [group, index + 1]))
  return list.sort((a, b) => {
    const scoreA = densityRank.get(a) + positionRank.get(a)
    const scoreB = densityRank.get(b) + positionRank.get(b)
    return scoreA - scoreB || density(b) - density(a) || b.tokens - a.tokens || a.seq - b.seq
  })
}

/**
 * Plan a group-aware cleanup that fits a token budget.
 *
 * Unlike `planClean` (which selects single items and can then be widened past
 * its protection by `planDeletion`), this planner selects whole deletion
 * groups, never includes a protected seq (user / context / recent / pinned),
 * and meters every affected seq exactly once (`estimatedFreedTokens` equals
 * the sum over unique `seqs`). It never mutates inputs and writes nothing.
 *
 * Strategies: `space` = biggest token groups first; `balanced` = rank sum of
 * tokens-per-message and tail position; `cache` = latest surface position
 * first (keeps the longest unchanged prefix). Default is `space`.
 *
 * @param events - current surface events, in surface order.
 * @param items - priced items from {@link itemsFromSurface}.
 * @param options - { targetTokens, strategy = 'space', protectRecent = 3,
 *   pinnedSeqs = [], minCandidateTokens = 100, maxGroups = Infinity }.
 * @returns a plan: chosen/groups in selection order, unique `seqs` in surface
 *   order, merged `runs`, `pricing`, `estimatedFreedTokens`, `totalTokens`,
 *   `remainingTokens`, `meetsTarget`, `candidates`, `blocked`, `impact`,
 *   `strategyNote`, `protection`.
 */
export function planGroupedClean(events, items, options = {}) {
  const evs = Array.isArray(events) ? events : []
  const its = Array.isArray(items) ? items : []
  const source = options !== null && typeof options === 'object' ? options : {}
  const strategy = cleanupStrategy(source.strategy)
  const built = buildCleanupGroups(evs, its, source)
  const targetRaw = Number(source.targetTokens)
  const targetTokens = source.targetTokens === undefined || source.targetTokens === null || !Number.isFinite(targetRaw)
    ? 0
    : Math.max(0, Math.floor(targetRaw))
  const maxRaw = Number(source.maxGroups)
  const maxGroups = source.maxGroups === undefined || source.maxGroups === null || !Number.isFinite(maxRaw) || maxRaw < 0
    ? Number.POSITIVE_INFINITY
    : Math.floor(maxRaw)
  const ranked = rankCleanupGroups(built.eligible, strategy)
  const selected = []
  const selectedSeqSet = new Set()
  const tokenBySeq = new Map()
  let freed = 0
  for (const group of ranked) {
    if (freed >= targetTokens || selected.length >= maxGroups) break
    let added = 0
    for (const member of group.members) {
      if (selectedSeqSet.has(member.seq)) continue
      selectedSeqSet.add(member.seq)
      tokenBySeq.set(member.seq, member.tokens)
      added += member.tokens
    }
    selected.push(group)
    freed += added
  }

  const eventIndexBySeq = new Map()
  for (let index = 0; index < evs.length; index += 1) {
    const event = evs[index]
    if (event !== null && typeof event === 'object' && Number.isSafeInteger(event.seq)) eventIndexBySeq.set(event.seq, index)
  }
  const selectedIndices = [...selectedSeqSet]
    .map((seq) => eventIndexBySeq.get(seq))
    .filter(Number.isInteger)
    .sort((a, b) => a - b)
  const seqs = selectedIndices.map((index) => evs[index].seq)
  const runs = cleanupRunsFromIndices(evs, selectedIndices)
  const pricing = seqs.map((seq) => ({ seq, tokens: tokenBySeq.get(seq) ?? 0 }))
  const totalTokens = its.reduce((sum, item) => sum
    + (typeof item?.tokens === 'number' && Number.isFinite(item.tokens) ? item.tokens : 0), 0)
  const firstIndex = selectedIndices.length > 0 ? selectedIndices[0] : undefined
  let cachePrefixItems = 0
  let cachePrefixTokens = 0
  for (const item of its) {
    if (item === null || typeof item !== 'object') continue
    const itemIndex = eventIndexBySeq.get(item.seq)
    const inPrefix = firstIndex === undefined || (Number.isInteger(itemIndex) && itemIndex < firstIndex)
    if (!inPrefix) continue
    cachePrefixItems += 1
    if (typeof item.tokens === 'number' && Number.isFinite(item.tokens)) cachePrefixTokens += item.tokens
  }
  const turnSet = new Set()
  for (const group of selected) {
    for (const member of group.members) {
      if (Number.isSafeInteger(member.turn)) turnSet.add(member.turn)
    }
  }
  const turns = [...turnSet].sort((a, b) => a - b)
  const remainingTokens = Math.max(0, totalTokens - freed)
  const impact = {
    seqs: seqs.slice(),
    count: seqs.length,
    firstSeq: seqs[0],
    lastSeq: seqs[seqs.length - 1],
    runs,
    tombstones: runs.length,
    turns,
    turnCount: turns.length,
    cachePrefixItems,
    cachePrefixTokens,
    cacheInvalidatedTokens: Math.max(0, totalTokens - cachePrefixTokens),
    affectedTokens: freed,
    remainingTokens,
  }
  return {
    strategy,
    strategyLabel: CLEANUP_STRATEGY_LABELS[strategy],
    targetTokens,
    chosen: selected.map((group) => group.seq),
    groups: selected,
    seqs,
    runs,
    pricing,
    groupCount: selected.length,
    count: seqs.length,
    estimatedFreedTokens: freed,
    totalTokens,
    remainingTokens,
    meetsTarget: freed >= targetTokens,
    candidates: ranked,
    blocked: built.blocked,
    impact,
    strategyNote: CLEANUP_STRATEGY_NOTES[strategy],
    protection: built.protection,
  }
}

/** Canonical, key-sorted JSON for object arguments; strings stay verbatim. */
function cleanupCanonicalValue(value) {
  if (Array.isArray(value)) return value.map((entry) => cleanupCanonicalValue(entry))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = cleanupCanonicalValue(value[key])
    return out
  }
  return value
}

/** The exact argument text used to decide whether two tool calls are identical. */
function cleanupArgumentText(raw) {
  if (typeof raw === 'string') return raw
  if (raw === undefined) return ''
  try {
    return JSON.stringify(cleanupCanonicalValue(raw))
  } catch {
    return String(raw)
  }
}

/** Best-effort parsed arguments; undefined when not an object. */
function cleanupArguments(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Plain text content of one message (text blocks joined by newlines). */
function cleanupMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** Canonical output text/body of one visible tool result (used for exact-repeat checks). */
function cleanupToolOutputKey(event) {
  const message = event?.data?.message
  const content = message?.content
  if (content === undefined) return undefined
  try {
    return JSON.stringify([Boolean(event.data.error) || message.isError === true, cleanupCanonicalValue(content)])
  } catch {
    return undefined
  }
}

/**
 * Flatten surface assistant tool-call blocks with parsed arguments, their own
 * result seqs, and the exact repeat key (tool name + argument text + output
 * body). Results are paired with the occurrence right after them, so a replay
 * that reuses a callId with a different output does not look identical.
 */
function cleanupToolCallRecords(events, items) {
  const visibleSeqs = new Set()
  for (const item of items) {
    if (item !== null && typeof item === 'object' && Number.isSafeInteger(item.seq)) visibleSeqs.add(item.seq)
  }
  const eventBySeq = new Map()
  for (const event of events) {
    if (event !== null && typeof event === 'object' && Number.isSafeInteger(event.seq)) eventBySeq.set(event.seq, event)
  }
  const resultsByCallId = new Map()
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue
    if (!visibleSeqs.has(event.seq) || isAutoPlaceholder(event)) continue
    const callId = event.data?.message?.toolCallId
    if (typeof callId !== 'string' || callId.length === 0) continue
    if (!resultsByCallId.has(callId)) resultsByCallId.set(callId, [])
    resultsByCallId.get(callId).push({ seq: event.seq, position: index })
  }
  const records = []
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    if (!visibleSeqs.has(event.seq)) continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
      const callId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined
      const name = typeof block.name === 'string' && block.name.length > 0 ? block.name : undefined
      if (callId === undefined || name === undefined) continue
      const argumentText = cleanupArgumentText(block.arguments)
      records.push({
        callId,
        name,
        callKey: `${name}\u0000${argumentText}`,
        exactKey: undefined,
        outputKey: undefined,
        args: cleanupArguments(block.arguments),
        assistantSeq: event.seq,
        position: index,
        resultSeqs: [],
      })
    }
  }
  const occurrencesByCallId = new Map()
  for (const record of records) {
    if (!occurrencesByCallId.has(record.callId)) occurrencesByCallId.set(record.callId, [])
    occurrencesByCallId.get(record.callId).push(record)
  }
  for (const [callId, occurrences] of occurrencesByCallId) {
    const ordered = occurrences.slice().sort((a, b) => a.position - b.position)
    const results = resultsByCallId.get(callId) ?? []
    for (let index = 0; index < ordered.length; index += 1) {
      const record = ordered[index]
      const nextPosition = index + 1 < ordered.length ? ordered[index + 1].position : Number.POSITIVE_INFINITY
      record.resultSeqs = results
        .filter((result) => result.position > record.position && result.position < nextPosition)
        .map((result) => result.seq)
      if (record.resultSeqs.length === 0) continue
      const keys = record.resultSeqs.map((seq) => cleanupToolOutputKey(eventBySeq.get(seq)))
      if (keys.some((key) => key === undefined)) continue
      record.outputKey = JSON.stringify(keys)
      record.exactKey = `${record.callKey}\u0000${record.outputKey}`
    }
  }
  return records
}

/** Normalize a file path from tool arguments for same-file comparisons. */
function cleanupNormalizePath(value) {
  return String(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/** First non-empty string value among the known path keys. */
function cleanupFilePath(args) {
  for (const key of CLEANUP_REC_PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** First finite number among the known keys (numeric strings are accepted). */
function cleanupFirstNumber(args, keys) {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

/**
 * Normalize a read range to a half-open [start, end) interval.
 * No range keys at all means the whole file (covers every finite range).
 */
function cleanupReadRange(args) {
  const start = cleanupFirstNumber(args, CLEANUP_REC_START_KEYS)
  const end = cleanupFirstNumber(args, CLEANUP_REC_END_KEYS)
  const limit = cleanupFirstNumber(args, CLEANUP_REC_LIMIT_KEYS)
  if (start === undefined && end === undefined && limit === undefined) {
    return { start: 0, end: Number.POSITIVE_INFINITY, full: true }
  }
  const from = start ?? 0
  if (end !== undefined) {
    return { start: from, end: Math.max(from, end) + 1, full: false }
  }
  if (limit !== undefined) {
    return { start: from, end: from + Math.max(0, limit), full: false }
  }
  return { start: from, end: Number.POSITIVE_INFINITY, full: false }
}

/** Whether the newer half-open range contains the older one. */
function cleanupRangeCovers(newer, older) {
  return newer.start <= older.start && newer.end >= older.end
}

/** Human-readable range for recommendation reasons. */
function cleanupFormatRange(range) {
  if (range.full) return '全文'
  if (!Number.isFinite(range.end)) return `L${range.start} 起`
  return `L${range.start}–L${Math.max(range.start, range.end - 1)}`
}

/**
 * Rule-based, read-only cleanup suggestions.
 *
 * Rules (all hints only, never auto-deleted):
 * - `duplicate-tool-call`: assistant tool-call blocks whose tool name, argument
 *   text and result output are all exactly identical; the older call's group
 *   is suggested. Same name+args with a different output is not a duplicate.
 * - `duplicate-text`: assistant messages whose text content is exactly equal;
 *   the older group is suggested.
 * - `same-file-coverage`: a newer read of the same file whose normalized line
 *   range contains an older read's range; the older read's group is suggested.
 *
 * Suggested groups go through the same protection rules (user / context /
 * recent / pinned), so protected groups never appear. A group that matches
 * more than one rule yields one hint (highest-priority rule) and lists the
 * other rules in `alsoRules`. `estimatedFreedTokens` counts each group once.
 *
 * @param events - current surface events, in surface order.
 * @param items - priced items from {@link itemsFromSurface}.
 * @param options - { protectRecent = 3, pinnedSeqs = [], minTextChars = 1 }.
 * @returns { hints, count, groupCount, recommendedSeqs, seqs,
 *   estimatedFreedTokens, rules, readOnly: true }.
 */
export function recommendCleanup(events, items, options = {}) {
  const evs = Array.isArray(events) ? events : []
  const its = Array.isArray(items) ? items : []
  const source = options !== null && typeof options === 'object' ? options : {}
  const minTextRaw = Number(source.minTextChars)
  const minTextChars = source.minTextChars === undefined || source.minTextChars === null || !Number.isFinite(minTextRaw)
    ? 1
    : Math.max(0, Math.floor(minTextRaw))
  const built = buildCleanupGroups(evs, its, {
    protectRecent: source.protectRecent,
    pinnedSeqs: source.pinnedSeqs,
    minCandidateTokens: 0,
  })
  const positionBySeq = new Map()
  for (let index = 0; index < evs.length; index += 1) {
    const event = evs[index]
    if (event !== null && typeof event === 'object' && Number.isSafeInteger(event.seq)) positionBySeq.set(event.seq, index)
  }
  const itemBySeq = new Map()
  for (const item of its) {
    if (item !== null && typeof item === 'object' && Number.isSafeInteger(item.seq)) itemBySeq.set(item.seq, item)
  }
  const groupBySeq = new Map()
  for (const group of built.groups) {
    for (const seq of group.seqs) groupBySeq.set(seq, group)
  }
  const hintByGroup = new Map()
  const addHint = (hint) => {
    const existing = hintByGroup.get(hint.seq)
    if (existing === undefined) {
      hintByGroup.set(hint.seq, { ...hint, alsoRules: [] })
      return
    }
    if (existing.rule === hint.rule) return
    if (CLEANUP_REC_PRIORITY[hint.rule] < CLEANUP_REC_PRIORITY[existing.rule]) {
      const merged = [...new Set([...(hint.alsoRules ?? []), ...existing.alsoRules, existing.rule])]
      hintByGroup.set(hint.seq, { ...hint, alsoRules: merged })
    } else if (!existing.alsoRules.includes(hint.rule)) {
      existing.alsoRules.push(hint.rule)
    }
  }
  const hintOf = (rule, label, group, targetSeq, keepSeq, relatedSeqs, reason) => ({
    id: `hint-${rule}-${targetSeq}`,
    rule,
    label,
    seq: group.seq,
    targetSeqs: group.targetSeqs.slice(),
    targetSeq,
    seqs: group.seqs.slice(),
    tokens: group.tokens,
    freedTokens: group.tokens,
    count: group.count,
    keepSeq,
    relatedSeqs: [...new Set(relatedSeqs.filter(Number.isSafeInteger))],
    reason,
    autoDelete: false,
  })
  const position = (seq) => positionBySeq.get(seq) ?? -1

  const records = cleanupToolCallRecords(evs, its)
  const callsByKey = new Map()
  for (const record of records) {
    if (record.exactKey === undefined) continue // no visible output: cannot prove an exact repeat
    if (!callsByKey.has(record.exactKey)) callsByKey.set(record.exactKey, [])
    callsByKey.get(record.exactKey).push(record)
  }
  for (const occurrences of callsByKey.values()) {
    if (occurrences.length < 2) continue
    const ordered = occurrences.slice().sort((a, b) => position(a.assistantSeq) - position(b.assistantSeq))
    const latest = ordered[ordered.length - 1]
    for (const older of ordered.slice(0, -1)) {
      if (older.assistantSeq === latest.assistantSeq) continue
      const group = groupBySeq.get(older.assistantSeq)
      if (group === undefined || !group.eligible) continue
      if (group.seqs.includes(latest.assistantSeq)) continue
      addHint(hintOf(
        'duplicate-tool-call', '完全相同的工具调用', group, older.assistantSeq, latest.assistantSeq,
        [latest.assistantSeq],
        `#${older.assistantSeq} 与 #${latest.assistantSeq} 调用了完全相同的工具 ${older.name}（参数与输出一致）；保留较新的 #${latest.assistantSeq}，较早的可考虑清理`,
      ))
    }
  }

  const texts = new Map()
  for (const event of evs) {
    if (event === null || typeof event !== 'object' || event.type !== 'assistant/message') continue
    if (!itemBySeq.has(event.seq) || toolCallIdsOf(event).length > 0) continue
    const text = cleanupMessageText(messageOf(event))
    if (text.trim().length === 0) continue
    if (text.length < minTextChars || (minTextChars > 1 && codePointLength(text) < minTextChars)) continue
    if (!texts.has(text)) texts.set(text, [])
    texts.get(text).push(event.seq)
  }
  for (const [text, seqList] of texts) {
    if (seqList.length < 2) continue
    const ordered = seqList.slice().sort((a, b) => position(a) - position(b))
    const latest = ordered[ordered.length - 1]
    for (const olderSeq of ordered.slice(0, -1)) {
      if (olderSeq === latest) continue
      const group = groupBySeq.get(olderSeq)
      if (group === undefined || !group.eligible) continue
      if (group.seqs.includes(latest)) continue
      addHint(hintOf(
        'duplicate-text', '完全相同的文本', group, olderSeq, latest,
        [latest],
        `#${olderSeq} 与 #${latest} 的文本内容完全相同（${codePointLength(text)} 字符）；保留较新的 #${latest}，较早的可考虑清理`,
      ))
    }
  }

  const readsByPath = new Map()
  for (const record of records) {
    if (record.resultSeqs.length === 0 || record.resultSeqs.some((seq) => {
      const result = evs[position(seq)]
      return result?.data?.error || result?.data?.message?.isError === true
    })) continue
    if (!CLEANUP_REC_READ_TOOL.test(record.name) || CLEANUP_REC_WRITE_TOOL.test(record.name)) continue
    if (record.args === undefined) continue
    const rawPath = cleanupFilePath(record.args)
    if (rawPath === undefined) continue
    const resultSeq = record.resultSeqs[0]
    const path = cleanupNormalizePath(rawPath)
    if (!readsByPath.has(path)) readsByPath.set(path, [])
    readsByPath.get(path).push({
      record,
      displayPath: rawPath,
      range: cleanupReadRange(record.args),
      resultSeq,
      position: position(resultSeq),
    })
  }
  for (const reads of readsByPath.values()) {
    reads.sort((a, b) => b.position - a.position)
    for (let index = 1; index < reads.length; index += 1) {
      const older = reads[index]
      const group = groupBySeq.get(older.resultSeq)
      if (group === undefined || !group.eligible) continue
      let keep
      for (let next = 0; next < index; next += 1) {
        const newer = reads[next]
        if (newer.position <= older.position || groupBySeq.get(newer.resultSeq) === group) continue
        // Exact repeats belong to the duplicate-call rule. Changed output can
        // still be suggested as a potentially superseded read.
        if (newer.record.exactKey !== undefined && newer.record.exactKey === older.record.exactKey) continue
        if (!cleanupRangeCovers(newer.range, older.range)) continue
        keep = newer
        break
      }
      if (keep === undefined) continue
      addHint(hintOf(
        'same-file-coverage', '同文件读取范围被较新读取覆盖', group, older.resultSeq, keep.resultSeq,
        [keep.record.assistantSeq, keep.resultSeq],
        `#${older.resultSeq} 与 #${keep.resultSeq} 读取同一文件 ${older.displayPath}；较新的读取（${cleanupFormatRange(keep.range)}）覆盖了较早的读取范围（${cleanupFormatRange(older.range)}），较早结果可考虑清理`,
      ))
    }
  }

  const hints = [...hintByGroup.values()]
    .map(({ alsoRules, ...rest }) => (alsoRules.length > 0 ? { ...rest, alsoRules } : rest))
    .sort((a, b) => b.tokens - a.tokens || position(a.targetSeq) - position(b.targetSeq) || a.seq - b.seq)
  const seenGroups = new Set()
  const recommendedSeqs = []
  for (const hint of hints) {
    if (seenGroups.has(hint.seq)) continue
    seenGroups.add(hint.seq)
    recommendedSeqs.push(hint.seq)
  }
  const union = []
  const seenSeqs = new Set()
  let freed = 0
  for (const hint of hints) {
    const group = groupBySeq.get(hint.seq)
    if (group === undefined) continue
    for (const member of group.members) {
      if (seenSeqs.has(member.seq)) continue
      seenSeqs.add(member.seq)
      union.push(member.seq)
      freed += member.tokens
    }
  }
  union.sort((a, b) => position(a) - position(b))
  const rules = { duplicateToolCall: 0, duplicateText: 0, sameFileCoverage: 0 }
  for (const hint of hints) {
    if (hint.rule === 'duplicate-tool-call') rules.duplicateToolCall += 1
    else if (hint.rule === 'duplicate-text') rules.duplicateText += 1
    else if (hint.rule === 'same-file-coverage') rules.sameFileCoverage += 1
  }
  return {
    hints,
    count: hints.length,
    groupCount: recommendedSeqs.length,
    recommendedSeqs,
    seqs: union,
    estimatedFreedTokens: freed,
    rules,
    readOnly: true,
  }
}

const CLEANUP_RULE_LABELS = Object.freeze({
  'duplicate-tool-call': '完全相同的工具调用',
  'duplicate-text': '完全相同的文本',
  'same-file-coverage': '同文件读取范围被较新读取覆盖',
})

/** Shorten a seq list for a preview line. */
function cleanupSeqList(seqs, limit = 8) {
  const list = Array.isArray(seqs) ? seqs : []
  const shown = list.slice(0, limit).map((seq) => `#${seq}`).join(',')
  return list.length > limit ? `${shown} 等 ${list.length} 条` : shown
}

/**
 * Dry-run text for a grouped cleanup plan from {@link planGroupedClean}.
 * Read-only preview: the caller decides whether to execute the groups.
 */
export function formatCleanupPlan(plan) {
  const strategy = typeof plan?.strategy === 'string' ? plan.strategy : 'space'
  const label = plan?.strategyLabel ?? CLEANUP_STRATEGY_LABELS[strategy] ?? strategy
  const target = Number.isSafeInteger(plan?.targetTokens) ? plan.targetTokens.toLocaleString('en-US') : String(plan?.targetTokens ?? 0)
  const groups = Array.isArray(plan?.groups) ? plan.groups : []
  const blocked = Array.isArray(plan?.blocked) ? plan.blocked : []
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : []
  const lines = [`清理计划预览（策略：${label}，目标 ≈${target} tokens，按整组估算，未删除任何消息）：`]
  if (groups.length === 0) {
    if (blocked.length > 0) {
      const counts = new Map()
      for (const group of blocked) {
        for (const block of Array.isArray(group?.blocks) ? group.blocks : []) {
          counts.set(block.code, (counts.get(block.code) ?? 0) + 1)
        }
      }
      const parts = []
      const names = {
        user: '含用户消息', context: '含上下文消息', system: '含系统消息',
        pinned: '含已固定消息', recent: '含近期受保护消息', 'below-min-tokens': '低于阈值', unsupported: '不可成组删除',
      }
      for (const [code, count] of counts) parts.push(`${names[code] ?? code} ${count} 组`)
      lines.push(`当前没有可选的清理组：${blocked.length} 组被跳过（${parts.join('、')}）；候选池 ${candidates.length} 组。`)
    } else {
      lines.push('当前没有可选的清理组：表面里没有可成组删除的工具/助手消息。')
    }
    lines.push('整组计划不会为了凑预算而删用户消息、最近消息或已固定（pin）的消息。')
    lines.push('', '仅预览，未删除任何消息。')
    return lines.join('\n')
  }
  const freed = Number.isSafeInteger(plan?.estimatedFreedTokens) ? plan.estimatedFreedTokens : 0
  lines.push(`从 ${candidates.length} 个候选组里选中 ${groups.length} 组，共影响 ${Number.isSafeInteger(plan?.count) ? plan.count : 0} 条消息，预计释放 ≈${freed.toLocaleString('en-US')} tokens（按唯一受影响 seq 去重计量，启发式估算）。`)
  const shown = groups.slice(0, 12)
  for (const group of shown) {
    const kind = group?.roles?.tool > 0 ? '工具组' : '助手消息'
    const preview = typeof group?.preview === 'string' && group.preview.length > 0
      ? group.preview.length > 60 ? `${group.preview.slice(0, 60)}…` : group.preview
      : '（无预览）'
    const extra = Array.isArray(group?.targetSeqs) && group.targetSeqs.length > 1
      ? ` · 需按序删除 ${group.targetSeqs.map((seq) => `#${seq}`).join('→')}`
      : ''
    lines.push(`  #${group?.seq} ${kind} ${group?.count ?? 0} 条（${cleanupSeqList(group?.seqs)}）· ≈${(group?.tokens ?? 0).toLocaleString('en-US')} tok · ${preview}${extra}`)
  }
  if (groups.length > shown.length) lines.push(`  …另 ${groups.length - shown.length} 组未展开`)
  const impact = plan?.impact
  if (impact !== undefined && impact !== null) {
    lines.push('', `影响范围：最早 #${impact.firstSeq}，最晚 #${impact.lastSeq}；涉及 ${impact.turnCount ?? 0} 轮（${Array.isArray(impact.turns) && impact.turns.length > 0 ? impact.turns.map((turn) => `turn ${turn}`).join('、') : '无'}）；将写入 ${impact.tombstones ?? 0} 段墓碑。`)
    lines.push(`缓存尾部：保留未变前缀 ${impact.cachePrefixItems ?? 0} 条 ≈${(impact.cachePrefixTokens ?? 0).toLocaleString('en-US')} tok；失效范围估算 ≈${(impact.cacheInvalidatedTokens ?? 0).toLocaleString('en-US')} tok（仅按删除位置估计）。`)
    lines.push(`清理后剩余 ≈${(impact.remainingTokens ?? plan?.remainingTokens ?? 0).toLocaleString('en-US')} tok（当前表面 ≈${(plan?.totalTokens ?? 0).toLocaleString('en-US')} tok）。`)
  }
  if (typeof plan?.strategyNote === 'string' && plan.strategyNote.length > 0) lines.push('', `策略：${plan.strategyNote}`)
  const protection = plan?.protection
  if (protection !== undefined && protection !== null) {
    const pins = Array.isArray(protection.pinnedSeqs) && protection.pinnedSeqs.length > 0
      ? `、固定 #${protection.pinnedSeqs.join(',#')}`
      : ''
    lines.push(`保护：用户/上下文消息、最近 ${protection.protectRecent ?? 0} 条${pins} 不可入选；组内任一消息受保护则整组跳过（本次跳过 ${blocked.length} 组）。`)
  }
  if (plan?.meetsTarget === false) {
    const gap = Math.max(0, (plan?.targetTokens ?? 0) - freed)
    lines.push('', `候选组不够：按该策略最多只能释放 ≈${freed.toLocaleString('en-US')} tokens，离目标还差 ≈${gap.toLocaleString('en-US')}。可放宽阈值/保护条数或换策略。`)
  }
  lines.push('', '仅预览，未删除任何消息；实际执行由 Host 按组校验后写入。')
  return lines.join('\n')
}

/**
 * Text for {@link recommendCleanup}: explicit read-only hints, never a
 * deletion command and never an auto-delete promise.
 */
export function formatCleanupRecommendations(result) {
  const hints = Array.isArray(result?.hints) ? result.hints : []
  const lines = ['规则推荐（只读提示，不会自动删除）：']
  if (hints.length === 0) {
    lines.push('没有发现可推荐的清理项（规则：完全相同的工具调用 / 完全相同的文本 / 同文件读取范围被较新读取覆盖）。')
    lines.push('仅提示，不会自动删除，也不会写入任何记录或台账。')
    return lines.join('\n')
  }
  const freed = Number.isSafeInteger(result?.estimatedFreedTokens) ? result.estimatedFreedTokens : 0
  lines.push(`发现 ${hints.length} 条提示，涉及 ${result?.groupCount ?? hints.length} 组消息，预计可释放 ≈${freed.toLocaleString('en-US')} tokens（按组去重估算，非实际账单）。`)
  for (let index = 0; index < hints.length; index += 1) {
    const hint = hints[index]
    const label = hint?.label ?? CLEANUP_RULE_LABELS[hint?.rule] ?? hint?.rule ?? '建议'
    const also = Array.isArray(hint?.alsoRules) && hint.alsoRules.length > 0
      ? `；同组还命中：${hint.alsoRules.map((rule) => CLEANUP_RULE_LABELS[rule] ?? rule).join('、')}`
      : ''
    lines.push(`  ${index + 1}. [${label}] 代表 #${hint?.seq}（影响 ${cleanupSeqList(hint?.seqs)}，≈${(hint?.tokens ?? 0).toLocaleString('en-US')} tok）：${hint?.reason ?? ''}${also}`)
  }
  lines.push('', '以上仅是根据当前表面给出的提示，不会自动删除，也不会写入任何记录或台账；确认需要清理时请手动执行 /ctxmgr delete <代表序号> 或 /ctxmgr clean <预算>。')
  return lines.join('\n')
}
// #endregion planner-v2
