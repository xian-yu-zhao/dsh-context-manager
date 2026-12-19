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
export function planDeletion(events, targetSeq) {
  const targetIndex = events.findIndex((event) => event.seq === targetSeq)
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
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i]
      if (event.type !== 'assistant/message') continue
      if (!toolCallIdsOf(event).includes(callId)) continue
      ownerFound = true
      addAssistantGroup(i)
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
    lines.push(`#${entry.recordSeq} ${short} · ${entry.op} · ${count} ${unit} · ${tokenText} · ${result}${reason}`)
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
    keepRecentTurns: int('keepRecentTurns', AUTO_PRUNE_DEFAULTS.keepRecentTurns, 0, 50),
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
  const points = [...flat]
  const snippet = points.slice(0, previewChars).join('')
  return `${head}\nhead: ${snippet}${points.length > previewChars ? '…' : ''}`
}

/**
 * Plan one auto-prune pass against the current surface.
 *
 * Eligible results: `tool/result` nodes from turns `<= currentTurn - 1 -
 * keepRecentTurns`, not already placeholders, not pinned, not errors (when
 * preserved), no non-text blocks (when preserved), not from an excluded tool,
 * and at least `minChars` code points long. Returns candidates only; the Host
 * appends the replacements inside the open step.
 * @param events - current surface events, oldest first.
 * @param options - { currentTurn, config, toolNames, pinnedCallIds, maxCandidates }.
 * @returns { targetMaxTurn, candidates }.
 */
export function planAutoPrune(events, options = {}) {
  const config = options.config ?? AUTO_PRUNE_DEFAULTS
  const result = { targetMaxTurn: -1, candidates: [] }
  if (config.enabled !== true || !Number.isSafeInteger(options.currentTurn)) return result
  const keep = Number.isSafeInteger(config.keepRecentTurns) ? config.keepRecentTurns : AUTO_PRUNE_DEFAULTS.keepRecentTurns
  const targetMaxTurn = options.currentTurn - 1 - keep
  result.targetMaxTurn = targetMaxTurn
  if (targetMaxTurn < 0 || !Array.isArray(events)) return result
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
    if (!Number.isSafeInteger(turn) || turn > targetMaxTurn) continue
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
    const charsBefore = [...info.text].length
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
    const charsAfter = [...placeholderText].length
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

/** One quiet line for the dialog / status check. */
export function formatAutoBrief(info = {}) {
  if (info.enabled !== true) return '自动清理：关'
  const config = info.config ?? AUTO_PRUNE_DEFAULTS
  const count = Number.isSafeInteger(info.count) ? info.count : 0
  const freed = Number.isSafeInteger(info.freedTokens) ? info.freedTokens : 0
  const cleaned = count > 0 ? ` · 已清 ${count} 条 ≈${freed.toLocaleString('en-US')} tok` : ''
  return `自动清理：开 · 留 ${config.keepRecentTurns} 轮 · ≥${config.minChars} 字${cleaned}`
}

/** Detailed on-demand status (command output; never shown automatically). */
export function formatAutoStatus(info = {}) {
  const config = info.config ?? AUTO_PRUNE_DEFAULTS
  const lines = []
  const overrideNote = info.override === true ? ' · 本会话覆盖了补丁默认值' : ''
  if (info.enabled !== true) {
    lines.push(`自动清理：关（规则：${autoRuleSummary(config)}）${overrideNote}`)
    lines.push('开启：/ctxmgr auto on（只影响本会话，状态写入会话日志）')
    return lines.join('\n')
  }
  lines.push(`自动清理：开（${autoRuleSummary(config)}）${overrideNote}`)
  const count = Number.isSafeInteger(info.count) ? info.count : 0
  const freed = Number.isSafeInteger(info.freedTokens) ? info.freedTokens : 0
  const pins = Number.isSafeInteger(info.pins) ? info.pins : 0
  if (count === 0) {
    lines.push('本会话尚未自动清理任何工具结果；下一次请求开始时会按上面的规则检查旧轮次。')
  } else {
    lines.push(`本会话已自动清理 ${count} 条工具结果，估算节省 ≈${freed.toLocaleString('en-US')} tok（启发式估算）${pins > 0 ? `；已固定跳过 ${pins} 条` : ''}。`)
    const recent = Array.isArray(info.recent) ? info.recent.slice(-5) : []
    if (recent.length > 0) {
      lines.push('最近清理（/ctxmgr restore <序号> 可恢复单条，恢复后会固定不再被自动清理）：')
      for (const entry of recent) {
        lines.push(`  #${entry.placeholderSeq} · turn ${entry.turn} · ${entry.tool} · ${entry.charsBefore} chars ≈${entry.freedTokens} tok`)
      }
    }
  }
  lines.push('预览：/ctxmgr auto preview · 恢复最近一批：/ctxmgr auto undo · 关闭：/ctxmgr auto off')
  return lines.join('\n')
}

/** Preview of what the next auto-prune pass would do (no mutation). */
export function formatAutoPreview(plan, config = AUTO_PRUNE_DEFAULTS) {
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : []
  if (candidates.length === 0) {
    return `自动清理预览：下一轮没有符合条件的工具结果（${autoRuleSummary(config)}）。`
  }
  const freed = candidates.reduce((sum, item) => sum + (item.freedTokens ?? 0), 0)
  const lines = [`自动清理预览：下一轮将清理 ${candidates.length} 条工具结果，估算释放 ≈${freed.toLocaleString('en-US')} tok（${autoRuleSummary(config)}）：`]
  for (const item of candidates.slice(0, 15)) {
    lines.push(`  #${item.seq} turn ${item.turn} · ${item.tool} · ${item.charsBefore} chars → 占位符 ≈${item.freedTokens} tok`)
  }
  if (candidates.length > 15) lines.push(`  …另 ${candidates.length - 15} 条未展开`)
  lines.push('预览不改动任何内容，只列当前表面上的候选。')
  return lines.join('\n')
}
