import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
// Resolve the shared helpers next to this test file: a static specifier would
// have to be a literal, and an absolute file URL breaks on any other checkout.
const {
  callIdOf,
  deletedFromSurface,
  foldSurface,
  hiddenTranscriptEntries,
  isTombstone,
  messageIdOf,
  parseRestoredTombstoneId,
  pendingRecallCards,
  surfacedRecallCards,
  TOMBSTONE_KIND,
} = await import(new URL('../core.js', import.meta.url).href)

// ---------------------------------------------------------------- fixtures

const text = (chars) => [{ type: 'text', text: 'x'.repeat(chars) }]
const ev = (seq, type, turn, data, extra = {}) => ({
  seq, type, time: 1700000000000 + seq, data: { turn, step: 0, ...data }, surfaceOp: 'append', ...extra,
})
const user = (seq, turn) => ev(seq, 'user/message', turn, { id: `u${seq}`, role: 'user', content: text(40), source: { kind: 'user' } })
const asst = (seq, turn) => ev(seq, 'assistant/message', turn, { message: { id: `a${seq}`, role: 'assistant', content: text(40), source: {} } })
const asstCalls = (seq, turn, ...ids) => ev(seq, 'assistant/message', turn, { message: { id: `a${seq}`, role: 'assistant', content: toolCalls(...ids), source: {} } })
const toolRes = (seq, turn, callId) => ev(seq, 'tool/result', turn, { message: { id: `t${seq}`, role: 'tool', content: text(40), source: { callId }, toolCallId: callId } })
const dev = (seq, turn, chars = 40, kind = 'system') => ev(seq, 'developer/message', turn, { message: { id: `d${seq}`, role: 'developer', content: text(chars), source: { kind } } })
const toolCall = (seq, turn, callId) => ev(seq, 'tool/call', turn, { callId, name: 'read', arguments: '{}' }, { surfaceOp: undefined })
/** An invisible replacement node: empty content, replace op, named targets. */
const tomb = (seq, turn, targets, source = { kind: TOMBSTONE_KIND }) => ev(seq, 'developer/message', turn,
  { message: { id: `tomb-${seq}`, role: 'developer', content: [], source } },
  { surfaceOp: { op: 'replace', startSeq: targets[0], endSeq: targets[targets.length - 1] }, sourceEventSeqs: [...targets] })
const turnStart = (seq, turn) => ev(seq, 'turn/start', turn, {}, { surfaceOp: undefined })
const userRestore = (seq, turn, tombstoneSeq) => ev(seq, 'user/message', turn,
  { id: `u-restore-${seq}`, role: 'user', content: text(40), source: { kind: 'user' } },
  { surfaceOp: { op: 'replace', startSeq: tombstoneSeq, endSeq: tombstoneSeq }, sourceEventSeqs: [tombstoneSeq] })
const devRestore = (seq, turn, tombstoneSeq) => ev(seq, 'developer/message', turn,
  { message: { id: `d-restore-${seq}`, role: 'developer', content: text(40), source: { kind: 'system' } } },
  { surfaceOp: { op: 'replace', startSeq: tombstoneSeq, endSeq: tombstoneSeq }, sourceEventSeqs: [tombstoneSeq] })
const assistantCopy = (seq, turn, tombstoneSeq, uuid = 'copy') => ev(seq, 'assistant/message', turn,
  { message: { id: `restored-assistant-${tombstoneSeq}-${uuid}`, role: 'assistant', content: text(40), source: {} } })
const toolCalls = (...ids) => ids.map((id) => ({ type: 'tool-call', id, name: 'read', arguments: '{}' }))
const devToolChange = (seq, turn, type = 'tool-addition') => ev(seq, 'developer/message', turn,
  { message: { id: `d${seq}`, role: 'developer', content: [{ type, toolName: 'x' }], source: { kind: 'system' } } })
/** A durable queue record: plugin records carry no surfaceOp and no turn/step. */
const pendingRec = (seq, op, targetSeq, batchId = undefined, type = 'plugin:context-manager/pending') => ({
  seq,
  type,
  time: 1700000000000 + seq,
  data: { op, targetSeq, ...batchId === undefined ? {} : { batchId } },
  ignorable: true,
})
const ackRec = (seq, pendingSeq, type = 'plugin:context-manager/ack') => ({
  seq,
  type,
  time: 1700000000000 + seq,
  data: { pendingSeq, result: 'applied' },
  ignorable: true,
})

// ---------------------------------------------------------------- primitives

test('messageIdOf: user ids live on data, every other message on data.message', () => {
  assert.equal(messageIdOf(user(1, 0)), 'u1')
  assert.equal(messageIdOf(asst(2, 0)), 'a2')
  assert.equal(messageIdOf(toolRes(3, 0, 'c1')), 't3')
  assert.equal(messageIdOf(dev(4, 0)), 'd4')
})

test('messageIdOf: missing, empty and non-string ids resolve to undefined', () => {
  assert.equal(messageIdOf(undefined), undefined)
  assert.equal(messageIdOf(null), undefined)
  assert.equal(messageIdOf(42), undefined)
  assert.equal(messageIdOf({ type: 'user/message', data: {} }), undefined)
  assert.equal(messageIdOf({ type: 'user/message', data: { id: '' } }), undefined)
  assert.equal(messageIdOf({ type: 'assistant/message', data: { message: { id: 7 } } }), undefined)
})

test('callIdOf: call, result and ptc events each expose their own field', () => {
  assert.equal(callIdOf(toolCall(1, 0, 'c1')), 'c1')
  assert.equal(callIdOf(toolRes(2, 0, 'c2')), 'c2')
  assert.equal(callIdOf({ type: 'tool/ptc-dispatch-start', seq: 3, data: { rootCallId: 'r1' } }), 'r1')
  assert.equal(callIdOf({ type: 'tool/ptc-dispatch', seq: 4, data: { rootCallId: 'r2' } }), 'r2')
})

test('callIdOf: tool/result prefers source.callId over the legacy toolCallId field', () => {
  const both = { type: 'tool/result', seq: 1, data: { message: { id: 't1', source: { callId: 'new' }, toolCallId: 'old' } } }
  assert.equal(callIdOf(both), 'new')
  const legacy = { type: 'tool/result', seq: 2, data: { message: { id: 't2', source: {}, toolCallId: 'old' } } }
  assert.equal(callIdOf(legacy), 'old')
})

test('callIdOf: unrelated and malformed events carry no tool call id', () => {
  assert.equal(callIdOf(undefined), undefined)
  assert.equal(callIdOf({ type: 'user/message', data: { id: 'u1' } }), undefined)
  assert.equal(callIdOf(toolCall(1, 0, '')), undefined)
  assert.equal(callIdOf({ type: 'tool/call', data: {} }), undefined)
})

// ---------------------------------------------------------------- basics

test('hiddenTranscriptEntries: deleting one user message hides the tombstone and the original', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-2', 'u1'])
  assert.deepEqual(hidden.callIds, [])
  assert.deepEqual(hidden.seqs, [1, 2])
  assert.deepEqual(hidden.shadowedSeqs, [1])
  assert.deepEqual(hidden.tombstoneSeqs, [2])
  assert.deepEqual(hidden.restoredTombstoneSeqs, [])
  assert.equal(hidden.uncertain, false)
})

test('hiddenTranscriptEntries: a shadowed developer row is hidden like a user row', () => {
  const events = [turnStart(0, 0), dev(1, 0), tomb(2, 0, [1])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['d1', 'tomb-2'])
  assert.deepEqual(hidden.shadowedSeqs, [1])
})

test('hiddenTranscriptEntries: multi-target tombstone hides every user and developer row', () => {
  const events = [turnStart(0, 0), dev(1, 0), user(2, 0), dev(3, 0), tomb(4, 0, [1, 2, 3])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['d1', 'd3', 'tomb-4', 'u2'])
  assert.deepEqual(hidden.shadowedSeqs, [1, 2, 3])
})

test('hiddenTranscriptEntries: legacy message-manager tombstones hide exactly the same way', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: 'message-manager' })]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-2', 'u1'])
  assert.deepEqual(hidden.tombstoneSeqs, [2])
})

test('hiddenTranscriptEntries: an empty log produces empty sets', () => {
  const hidden = hiddenTranscriptEntries([])
  assert.deepEqual(hidden.ids, [])
  assert.deepEqual(hidden.callIds, [])
  assert.deepEqual(hidden.seqs, [])
  assert.deepEqual(hidden.keys, [])
  assert.equal(hidden.uncertain, false)
})

test('hiddenTranscriptEntries: malformed input never throws and never mutates', () => {
  for (const input of [undefined, null, 42, 'x', {}, [null, 42, 'x', {}, { seq: 'no' }, { seq: 1.5 }]]) {
    const hidden = hiddenTranscriptEntries(input)
    assert.deepEqual(hidden.ids, [])
    assert.deepEqual(hidden.callIds, [])
  }
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]
  const snapshot = JSON.stringify(events)
  Object.freeze(events)
  for (const event of events) Object.freeze(event)
  hiddenTranscriptEntries(events)
  assert.equal(JSON.stringify(events), snapshot, 'the helper must not touch its input')
})

test('hiddenTranscriptEntries: wrapped window entries and bare events agree, transients are dropped', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]
  const wrapped = [
    ...events.map((event) => ({ type: 'event', event })),
    { type: 'transient', event: asst(9, 0) },
  ]
  assert.deepEqual(hiddenTranscriptEntries(wrapped), hiddenTranscriptEntries(events))
})

// ---------------------------------------------------------------- restores (P1)

test('hiddenTranscriptEntries: a user restored in place releases the original but the tombstone stays hidden', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), userRestore(3, 0, 2)]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.shadowedSeqs, [], 'the restored original reappears')
  assert.deepEqual(hidden.restoredTombstoneSeqs, [2])
  assert.deepEqual(hidden.tombstoneSeqs, [2])
  assert.deepEqual(hidden.seqs, [2], 'only the tombstone itself stays hidden')
  assert.deepEqual(hidden.ids, ['tomb-2'], 'the restore copy is not claimed either')
})

test('hiddenTranscriptEntries: a developer restore copy is hidden while the original reappears', () => {
  const events = [turnStart(0, 0), dev(1, 0), tomb(2, 0, [1]), devRestore(3, 0, 2)]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.restoredTombstoneSeqs, [2])
  assert.deepEqual(hidden.devRestoreCopySeqs, [3], 'the in-place developer copy always renders otherwise')
  assert.deepEqual(hidden.shadowedSeqs, [], 'the original developer row is restored in place')
  assert.deepEqual(hidden.ids, ['d-restore-3', 'tomb-2'])
  assert.deepEqual(hidden.keys, [
    { seq: 2, kind: 'tombstone', id: 'tomb-2' },
    { seq: 3, kind: 'dev-restore-copy', id: 'd-restore-3' },
  ])
})

test('hiddenTranscriptEntries: an assistant restored at the tail keeps the original hidden (P1)', () => {
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), tomb(3, 0, [2]), assistantCopy(4, 0, 3)]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.restoredTombstoneSeqs, [3])
  assert.deepEqual(hidden.replaySeqs, [4], 'the copy is diagnostic only')
  assert.deepEqual(hidden.ids, ['a2', 'tomb-3'], 'the original assistant stays hidden while its tombstone does')
  assert.ok(!hidden.ids.some((id) => id.startsWith('restored-assistant-')), 'the visible copy is never claimed')
  assert.deepEqual(hidden.seqs, [2, 3])
})

test('hiddenTranscriptEntries: restoring a tool group releases every callId but keeps the original assistant hidden', () => {
  const events = [
    turnStart(0, 0),
    user(1, 0),
    asstCalls(2, 0, 'c1'),
    toolRes(3, 0, 'c1'),
    tomb(4, 0, [2, 3]),
    assistantCopy(5, 0, 4),
    toolCall(6, 0, 'c1'),
    toolRes(7, 0, 'c1'),
  ]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.callIds, [], 'the replay reuses callId c1, so it must stay visible')
  assert.deepEqual(hidden.releasedCallIds, ['c1'])
  assert.deepEqual(hidden.restoredTombstoneSeqs, [4])
  assert.deepEqual(hidden.replaySeqs, [5])
  assert.deepEqual(hidden.ids, ['a2', 'tomb-4'])
  assert.ok(!hidden.ids.includes('t3') && !hidden.ids.includes('t7'), 'tool/result UUIDs never enter ids')
})

// ---------------------------------------------------------------- tool call ids

test('hiddenTranscriptEntries: a deleted tool group claims its callId and hides the tool row', () => {
  const events = [turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'), tomb(4, 0, [2, 3])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.callIds, ['c1'])
  assert.deepEqual(hidden.ids, ['a2', 'tomb-4'])
  assert.deepEqual(hidden.keys, [
    { seq: 2, kind: 'assistant', id: 'a2' },
    { seq: 3, kind: 'shadowed', callId: 'c1' },
    { seq: 4, kind: 'tombstone', id: 'tomb-4' },
  ])
  assert.deepEqual(hidden.seqs, [2, 4], 'the tool row is recognised by callId, not by seq')
})

test('hiddenTranscriptEntries: several callIds in one assistant are claimed together', () => {
  const events = [
    turnStart(0, 0),
    user(1, 0),
    asstCalls(2, 0, 'c1', 'c2'),
    toolRes(3, 0, 'c1'),
    toolRes(4, 0, 'c2'),
    tomb(5, 0, [2, 3, 4]),
  ]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.callIds, ['c1', 'c2'])
  assert.deepEqual(hidden.ids, ['a2', 'tomb-5'])
})

// ---------------------------------------------------------------- assistant turn gate

test('hiddenTranscriptEntries: a fully deleted turn claims every assistant row', () => {
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), asst(3, 0), tomb(4, 0, [2, 3])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['a2', 'a3', 'tomb-4'])
  assert.deepEqual(hidden.seqs, [2, 3, 4])
  assert.deepEqual(hidden.gatedAssistantSeqs, [])
})

test('hiddenTranscriptEntries: a partially deleted turn keeps every assistant visible on purpose', () => {
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), asst(4, 0), tomb(5, 0, [2])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-5'], 'the surviving assistant keeps its turn readable')
  assert.deepEqual(hidden.seqs, [5])
  assert.deepEqual(hidden.gatedAssistantSeqs, [2])
})

test('hiddenTranscriptEntries: a turn whose turn/start is truncated is left alone', () => {
  const events = [user(1, 0), asst(2, 0), tomb(3, 0, [2])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-3'], 'no turn/start means no proof the turn is complete')
  assert.deepEqual(hidden.gatedAssistantSeqs, [2])
})

test('hiddenTranscriptEntries: an assistant without a turn coordinate is never claimed', () => {
  const noTurn = ev(2, 'assistant/message', undefined, { message: { id: 'a2', role: 'assistant', content: text(40), source: {} } })
  const events = [turnStart(0, 0), user(1, 0), noTurn, tomb(3, 0, [2])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-3'])
  assert.deepEqual(hidden.gatedAssistantSeqs, [2])
})

// ---------------------------------------------------------------- chaining and degradation

test('hiddenTranscriptEntries: a chained tombstone resolves through the older replacement', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), tomb(3, 0, [2])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.shadowedSeqs, [1], '3 -> 2 -> 1')
  assert.deepEqual(hidden.ids, ['tomb-2', 'tomb-3', 'u1'])
})

test('hiddenTranscriptEntries: a restore followed by a new deletion still shadows the original (4 -> 3 -> 1)', () => {
  const events = [
    turnStart(0, 0),
    user(1, 0),
    tomb(2, 0, [1]),
    userRestore(3, 0, 2),
    tomb(4, 0, [3]),
  ]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.shadowedSeqs, [1], 'the chain ends at the append-origin user row')
  assert.deepEqual(hidden.ids, ['tomb-2', 'tomb-4', 'u1'])
})

test('hiddenTranscriptEntries: the chain walk is capped and flags uncertain instead of throwing', () => {
  // A chain of foreign replacements (compaction nodes) sits between the
  // tombstone and the user row: 4 -> 3 -> 2 -> 1, one hop per replacement.
  const compaction = (seq, target) => ev(seq, 'developer/message', 0,
    { message: { id: `compact-${seq}`, role: 'developer', content: text(30), source: { kind: 'compaction' } } },
    { surfaceOp: { op: 'replace', startSeq: target, endSeq: target }, sourceEventSeqs: [target] })
  const events = [turnStart(0, 0), user(1, 0), compaction(2, 1), compaction(3, 2), tomb(4, 0, [3])]
  const deep = hiddenTranscriptEntries(events)
  assert.deepEqual(deep.shadowedSeqs, [1], 'the default depth reaches the user row')

  const shallow = hiddenTranscriptEntries(events, { maxChainDepth: 1 })
  assert.deepEqual(shallow.shadowedSeqs, [], 'the walk stops before the user row')
  assert.equal(shallow.uncertain, true, 'a truncated walk is reported, never guessed')
})

test('hiddenTranscriptEntries: a cyclic pointer chain terminates on the visited set', () => {
  // The outer replacement names the very tombstone that walks it: without the
  // visited guard this walk would never end.
  const loop = ev(2, 'system/message', 0,
    { message: { id: 'compact-2', role: 'system', content: text(30), source: { kind: 'compaction' } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1, 3] })
  const events = [turnStart(0, 0), user(1, 0), loop, tomb(3, 0, [2])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.shadowedSeqs, [1])
  assert.deepEqual(hidden.ids, ['tomb-3', 'u1'])
  assert.equal(hidden.uncertain, false)
})

test('hiddenTranscriptEntries: a tombstone without usable pointers hides only itself', () => {
  const broken = ev(2, 'developer/message', 0,
    { message: { id: 'tomb-2', role: 'developer', content: [], source: { kind: TOMBSTONE_KIND } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } })
  const events = [turnStart(0, 0), user(1, 0), broken]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.degradedTombstoneSeqs, [2])
  assert.deepEqual(hidden.ids, ['tomb-2'], 'nothing is guessed from a broken pointer')
  assert.deepEqual(hidden.shadowedSeqs, [])
})

test('hiddenTranscriptEntries: pointers missing from the window are reported, not hidden', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1, 99])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.missingSeqs, [99])
  assert.deepEqual(hidden.ids, ['tomb-2', 'u1'])
  assert.equal(hidden.uncertain, true, 'foldSurface also flags the unresolved bound')
})

test('hiddenTranscriptEntries: a tombstone swallowed by an outer replacement still hides its targets', () => {
  const compaction = ev(4, 'developer/message', 0,
    { message: { id: 'compact-4', role: 'developer', content: text(30), source: { kind: 'compaction' } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [1, 3] })
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), tomb(3, 0, [2]), compaction]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.detachedTombstoneSeqs, [3], 'the tombstone lost its slot to compaction')
  assert.deepEqual(hidden.ids, ['a2', 'tomb-3'], 'its deletion still stands')
})

test('hiddenTranscriptEntries: a foreign replacement hides nothing on its own', () => {
  const compaction = ev(2, 'developer/message', 0,
    { message: { id: 'compact-2', role: 'developer', content: text(30), source: { kind: 'compaction' } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] })
  const events = [turnStart(0, 0), user(1, 0), compaction]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, [])
  assert.deepEqual(hidden.seqs, [])
  assert.deepEqual(hidden.devRestoreCopySeqs, [])
})

test('hiddenTranscriptEntries: an empty developer row is never claimed', () => {
  const empty = ev(1, 'developer/message', 0, { message: { id: 'd1', role: 'developer', content: [], source: { kind: 'system' } } })
  const events = [turnStart(0, 0), empty, tomb(2, 0, [1])]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.ids, ['tomb-2'])
  assert.deepEqual(hidden.shadowedSeqs, [])
})

test('hiddenTranscriptEntries: a detached tombstone (compaction swallowed it) still claims its tool callIds', () => {
  // The tombstone left the surface because an outer replacement swallowed it,
  // not because of a restore: the deletion still stands, so the tool row must
  // stay hidden even though the tombstone is no longer a surface node.
  const compact = ev(5, 'user/message', 0,
    { id: 'compact5', role: 'user', content: text(20), source: { kind: 'compact-checkpoint' } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 }, sourceEventSeqs: [1, 4] })
  const events = [turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'), tomb(4, 0, [2, 3]), compact]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.detachedTombstoneSeqs, [4])
  assert.deepEqual(hidden.callIds, ['c1'])
  assert.deepEqual(hidden.releasedCallIds, [])
  assert.ok(hidden.ids.includes('a2'), 'the shadowed assistant stays hidden')
  assert.ok(hidden.ids.includes('tomb-4'), 'the tombstone row stays hidden')
})

test('hiddenTranscriptEntries: restoring a tool group releases the callId but keeps the tombstone hidden', () => {
  // The replay reuses the same callId, so claiming it would hide the replayed
  // tool row too; release it. The tombstone row itself is always hidden.
  const events = [
    turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'), tomb(4, 0, [2, 3]),
    turnStart(5, 1), assistantCopy(6, 1, 4), toolCall(7, 1, 'c1'), toolRes(8, 1, 'c1'),
  ]
  const hidden = hiddenTranscriptEntries(events)
  assert.deepEqual(hidden.callIds, [])
  assert.deepEqual(hidden.releasedCallIds, ['c1'])
  assert.ok(hidden.restoredTombstoneSeqs.includes(4))
  assert.ok(hidden.ids.includes('tomb-4'), 'the tombstone row stays hidden after restore')
})

// ---------------------------------------------------------------- interlock and drift

test('hiddenTranscriptEntries: shadowed rows agree with deletedFromSurface targets', () => {
  const events = [turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'), tomb(4, 0, [2, 3])]
  const folded = foldSurface(events)
  const surfaceEvents = folded.nodes.map((seq) => folded.bySeq.get(seq))
  const deleted = deletedFromSurface(surfaceEvents, folded.bySeq)
  assert.equal(deleted.length, 1)
  const hidden = hiddenTranscriptEntries(events)
  const covered = new Set([...hidden.shadowedSeqs])
  for (const entry of hidden.keys) {
    if (entry.kind === 'assistant' || entry.callId !== undefined) covered.add(entry.seq)
  }
  assert.deepEqual([...covered].sort((a, b) => a - b), [...deleted[0].targetSeqs].sort((a, b) => a - b))
})

test('core.js region: no export keyword, no settings identifier', () => {
  const source = readFileSync(new URL('../core.js', import.meta.url), 'utf8')
  const start = source.indexOf('// #region shared:hidden-transcript')
  const end = source.indexOf('// #endregion shared:hidden-transcript')
  assert.ok(start >= 0 && end > start, 'the shared region must exist')
  const region = source.slice(start, end)
  assert.ok(!/^export\b/m.test(region), 'a classic-script copy cannot contain export')
  assert.ok(!/syncTranscript/.test(region), 'the helper never reads plugin settings')
  for (const outside of ['toolCallIdsOf', 'roleOf', 'messageOf', 'previewOf', 'itemsFromSurface', 'deletedFromSurface']) {
    assert.ok(!region.includes(outside), `the region must stay self-contained (${outside} lives outside it)`)
  }
  for (const name of ['foldSurface', 'isTombstone', 'parseRestoredTombstoneId', 'hiddenTranscriptEntries', 'messageIdOf', 'callIdOf']) {
    assert.ok(region.includes(`function ${name}(`), `${name} must live inside the region`)
  }
})

test('core.js exports: the region helpers stay re-exported under their old names', async () => {
  const core = await import(new URL('../core.js', import.meta.url).href)
  for (const name of ['foldSurface', 'isTombstone', 'isTombstoneKind', 'parseRestoredTombstoneId', 'messageIdOf', 'callIdOf', 'hiddenTranscriptEntries', 'surfacedRecallCards', 'pendingRecallCards', 'TOMBSTONE_KIND', 'SURFACE_TYPES']) {
    assert.ok(core[name] !== undefined, `${name} must be exported from core.js`)
  }
  assert.equal(parseRestoredTombstoneId('restored-assistant-7-abc'), 7)
  assert.equal(parseRestoredTombstoneId('restored-assistant-'), undefined)
  assert.equal(isTombstone(tomb(1, 0, [2])), true)
})

// ------------------------------------------------------- recall cards: deleted phase

/** Surface cards of one window, keyed by group head (tombstone) seq. */
const cardsOf = (events) => surfacedRecallCards(events).cards

test('surfacedRecallCards: a lone tombstone on the surface cards as one deleted group', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]
  const surfaced = surfacedRecallCards(events)
  assert.equal(surfaced.cards.size, 1)
  assert.deepEqual(surfaced.cards.get(2), {
    phase: 'deleted',
    headSeq: 2,
    tombstoneSeqs: [2],
    groupCount: 1,
    totalCount: 1,
    restorable: true,
    restorableSeqs: [2],
    partial: false,
    pendingRestore: false,
  })
  assert.equal(surfaced.bySeq.get(2).seq, 2, 'bySeq resolves the tombstone back to its event')
})

test('surfacedRecallCards: totalCount sums the source lists and batchId is passed through', () => {
  const events = [
    turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'),
    tomb(4, 0, [2, 3], { kind: TOMBSTONE_KIND, batchId: 'abcdef1234567890' }),
  ]
  const card = cardsOf(events).get(4)
  assert.equal(card.totalCount, 2)
  assert.equal(card.groupCount, 1)
  assert.equal(card.batchId, 'abcdef1234567890')
  assert.equal(card.restorable, true)
  assert.deepEqual(card.restorableSeqs, [4])
  assert.equal(card.reason, 'appended')
})

test('surfacedRecallCards: a legacy message-manager tombstone cards as its own group', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: 'message-manager' })]
  const card = cardsOf(events).get(2)
  assert.equal(card.phase, 'deleted')
  assert.equal(card.batchId, undefined, 'a legacy tombstone carries no batch id')
  assert.deepEqual(card.tombstoneSeqs, [2], 'legacy tombstones never fold together')
  assert.equal(card.restorable, true)
})

test('surfacedRecallCards: tombstones without a batchId each keep their own card', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), user(3, 0), tomb(4, 0, [3])]
  const cards = cardsOf(events)
  assert.equal(cards.size, 2, 'a legacy tombstone is its own one-member group')
  assert.deepEqual([...cards.keys()], [2, 4])
  for (const seq of [2, 4]) {
    assert.equal(cards.get(seq).headSeq, seq)
    assert.deepEqual(cards.get(seq).tombstoneSeqs, [seq])
    assert.equal(cards.get(seq).groupCount, 1)
  }
})

test('surfacedRecallCards: tombstones of one batch fold into one card at the smallest seq', () => {
  const batch = 'batchfolded01'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    user(3, 0), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
    user(5, 0), tomb(6, 0, [5], { kind: TOMBSTONE_KIND, batchId: batch }),
  ]
  const surfaced = surfacedRecallCards(events)
  assert.equal(surfaced.cards.size, 1, 'one user action paints one card')
  const card = surfaced.cards.get(2)
  assert.equal(card.headSeq, 2)
  assert.equal(card.batchId, batch)
  assert.deepEqual(card.tombstoneSeqs, [2, 4, 6])
  assert.equal(card.groupCount, 3)
  assert.equal(card.totalCount, 3)
  assert.equal(card.restorable, true)
  assert.deepEqual(card.restorableSeqs, [2, 4, 6])
  assert.equal(card.partial, false)
  assert.equal(surfaced.cards.has(4), false, 'only the group head is carded')
  assert.equal(surfaced.cards.has(6), false)
})

test('surfacedRecallCards: a batch is keyed globally, even across another batch', () => {
  const first = 'batchfirst001'
  const second = 'batchsecond02'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: first }),
    user(3, 0), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: second }),
    user(5, 0), tomb(6, 0, [5], { kind: TOMBSTONE_KIND, batchId: first }),
  ]
  const cards = cardsOf(events)
  assert.equal(cards.size, 2)
  assert.deepEqual([...cards.keys()], [2, 4], 'cards come out in ascending head order')
  assert.deepEqual(cards.get(2).tombstoneSeqs, [2, 6])
  assert.deepEqual(cards.get(4).tombstoneSeqs, [4])
  assert.equal(cards.get(2).groupCount, 2)
  assert.equal(cards.get(4).groupCount, 1)
})

test('surfacedRecallCards: an empty or malformed window cards nothing and never throws', () => {
  for (const input of [undefined, null, 42, 'x', {}, [null, 42, 'x', {}, { seq: 'no' }, { seq: 1.5 }]]) {
    const surfaced = surfacedRecallCards(input)
    assert.equal(surfaced.cards.size, 0)
    assert.equal(surfaced.bySeq.size, 0)
  }
})

test('surfacedRecallCards: wrapped window entries and bare events agree, transients are dropped', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]
  const wrapped = [
    ...events.map((event) => ({ type: 'event', event })),
    { type: 'transient', event: asst(9, 0) },
  ]
  assert.deepEqual([...cardsOf(wrapped)], [...cardsOf(events)])
})

test('surfacedRecallCards: the helper never mutates its input', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), pendingRec(3, 'restore', 2)]
  const snapshot = JSON.stringify(events)
  Object.freeze(events)
  for (const event of events) Object.freeze(event)
  surfacedRecallCards(events)
  pendingRecallCards(events)
  assert.equal(JSON.stringify(events), snapshot, 'both card projections are read-only')
})

// --------------------------------------------------- recall cards: leaving the surface

test('surfacedRecallCards: a chained tombstone off the surface produces no card', () => {
  // 3 replaces 2, so the older tombstone no longer owns a slot.
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), tomb(3, 0, [2])]
  const cards = cardsOf(events)
  assert.equal(cards.has(2), false, 'a shadowed tombstone is not addressable any more')
  assert.equal(cards.size, 1)
  assert.equal(cards.get(3).headSeq, 3)
})

test('surfacedRecallCards: a chained batch tombstone leaves the surviving member as head', () => {
  // The batch ids survive the chain, but only the tombstone still on the
  // surface may anchor the group: the swallowed head hands the card to #5.
  const batch = 'batchchained1'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    tomb(5, 0, [2], { kind: TOMBSTONE_KIND, batchId: batch }),
  ]
  const cards = cardsOf(events)
  assert.equal(cards.size, 1)
  const card = cards.get(5)
  assert.equal(card.headSeq, 5)
  assert.deepEqual(card.tombstoneSeqs, [5])
  assert.equal(card.groupCount, 1)
})

test('surfacedRecallCards: a tombstone swallowed by compaction produces no card', () => {
  const compaction = ev(4, 'developer/message', 0,
    { message: { id: 'compact-4', role: 'developer', content: text(30), source: { kind: 'compaction' } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [1, 3] })
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), tomb(3, 0, [2]), compaction]
  assert.equal(cardsOf(events).size, 0, 'the deletion is detached, so the transcript shows no card')
})

// ------------------------------------------------------------- recall cards: restores

test('surfacedRecallCards: an assistant restore copy suppresses the card', () => {
  const events = [turnStart(0, 0), user(1, 0), asst(2, 0), tomb(3, 0, [2]), assistantCopy(4, 0, 3)]
  assert.equal(cardsOf(events).size, 0, 'the copy already re-materialised the content')
})

test('surfacedRecallCards: an in-place developer restore suppresses the card', () => {
  const events = [turnStart(0, 0), dev(1, 0), tomb(2, 0, [1]), devRestore(3, 0, 2)]
  assert.equal(cardsOf(events).size, 0)
})

test('surfacedRecallCards: an in-place user restore suppresses the card', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), userRestore(3, 0, 2)]
  const cards = cardsOf(events)
  assert.equal(cards.has(2), false, 'the tombstone left the surface, so no card remains')
})

test('surfacedRecallCards: a restore copy in the window suppresses the card even off-surface', () => {
  // The copy is appended after the tombstone; matching it by message id keeps
  // the card from resurfacing as a phantom restorable record.
  const events = [
    turnStart(0, 0), user(1, 0), asstCalls(2, 0, 'c1'), toolRes(3, 0, 'c1'),
    tomb(4, 0, [2, 3]), assistantCopy(5, 0, 4),
  ]
  assert.equal(cardsOf(events).size, 0)
})

test('surfacedRecallCards: a copy restore drops only its own member from the batch group', () => {
  const batch = 'batchcopy0001'
  const events = [
    turnStart(0, 0), asst(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    user(3, 0), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
    assistantCopy(5, 0, 2),
  ]
  const cards = cardsOf(events)
  assert.equal(cards.size, 1)
  const card = cards.get(4)
  assert.equal(card.headSeq, 4, 'the suppressed head hands the anchor to the survivor')
  assert.deepEqual(card.tombstoneSeqs, [4])
  assert.equal(card.groupCount, 1)
})

test('surfacedRecallCards: an in-place restore drops only its own member from the batch group', () => {
  const batch = 'batchplace001'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    user(3, 0), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
    userRestore(5, 0, 2),
  ]
  const cards = cardsOf(events)
  assert.equal(cards.size, 1)
  const card = cards.get(4)
  assert.deepEqual(card.tombstoneSeqs, [4], 'the restored tombstone left the surface')
  assert.equal(card.headSeq, 4)
})

// ------------------------------------------------------- recall cards: restorable matrix

test('surfacedRecallCards: a single user row is restorable in place', () => {
  const card = cardsOf([turnStart(0, 0), user(1, 0), tomb(2, 0, [1])]).get(2)
  assert.equal(card.restorable, true)
  assert.equal('reason' in card, false, 'an in-place restore needs no reason code')
})

test('surfacedRecallCards: a plain developer row is restorable, one with a tool change is not', () => {
  const plain = cardsOf([turnStart(0, 0), dev(1, 0), tomb(2, 0, [1])]).get(2)
  assert.equal(plain.restorable, true)
  const changed = cardsOf([turnStart(0, 0), devToolChange(1, 0), tomb(2, 0, [1])]).get(2)
  assert.equal(changed.restorable, false)
  assert.equal(changed.reason, 'group')
})

test('surfacedRecallCards: a lone assistant text row restores at the tail', () => {
  const card = cardsOf([turnStart(0, 0), asst(1, 0), tomb(2, 0, [1])]).get(2)
  assert.equal(card.restorable, true)
  assert.equal(card.reason, 'appended')
})

test('surfacedRecallCards: a lone assistant with tool calls is not restorable alone', () => {
  const card = cardsOf([turnStart(0, 0), asstCalls(1, 0, 'c1'), tomb(2, 0, [1])]).get(2)
  assert.equal(card.restorable, false)
  assert.equal(card.reason, 'group')
})

test('surfacedRecallCards: a lone tool row is not restorable', () => {
  const card = cardsOf([turnStart(0, 0), toolRes(1, 0, 'c1'), tomb(2, 0, [1])]).get(2)
  assert.equal(card.restorable, false)
  assert.equal(card.reason, 'tool')
})

test('surfacedRecallCards: a complete assistant+results group restores at the tail', () => {
  const events = [turnStart(0, 0), asstCalls(1, 0, 'c1'), toolRes(2, 0, 'c1'), tomb(3, 0, [1, 2])]
  const card = cardsOf(events).get(3)
  assert.equal(card.totalCount, 2)
  assert.equal(card.restorable, true)
  assert.equal(card.reason, 'appended')
})

test('surfacedRecallCards: a group whose result ids do not match is not restorable', () => {
  const events = [turnStart(0, 0), asstCalls(1, 0, 'c1'), toolRes(2, 0, 'c2'), tomb(3, 0, [1, 2])]
  const card = cardsOf(events).get(3)
  assert.equal(card.restorable, false)
  assert.equal(card.reason, 'group')
})

test('surfacedRecallCards: a group with a missing pointer is not restorable', () => {
  // The tombstone names three originals but only two are in the window, so the
  // restore verdict must refuse with the same code the modal reports. Its
  // surface bounds stay resolvable so the card itself still exists.
  const gapTomb = ev(4, 'developer/message', 0,
    { message: { id: 'tomb-4', role: 'developer', content: [], source: { kind: TOMBSTONE_KIND } } },
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2, 99] })
  const events = [turnStart(0, 0), asstCalls(1, 0, 'c1'), toolRes(2, 0, 'c1'), gapTomb]
  const card = cardsOf(events).get(4)
  assert.equal(card.totalCount, 3)
  assert.equal(card.restorable, false)
  assert.equal(card.reason, 'missing')
})

test('surfacedRecallCards: a partly restorable batch exposes restorableSeqs and partial', () => {
  const batch = 'batchpartial1'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    toolRes(3, 0, 'c1'), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
  ]
  const card = cardsOf(events).get(2)
  assert.equal(card.groupCount, 2)
  assert.equal(card.totalCount, 2)
  assert.deepEqual(card.tombstoneSeqs, [2, 4])
  assert.deepEqual(card.restorableSeqs, [2], 'the tool row refuses, the user row restores')
  assert.equal(card.restorable, true)
  assert.equal(card.partial, true)
  assert.equal(card.reason, 'tool', 'the first non-empty reason explains the refusal')
})

test('surfacedRecallCards: a fully refused batch is not restorable and still partial', () => {
  const batch = 'batchrefused1'
  const events = [
    turnStart(0, 0), toolRes(1, 0, 'c1'), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    toolRes(3, 0, 'c2'), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
  ]
  const card = cardsOf(events).get(2)
  assert.deepEqual(card.restorableSeqs, [])
  assert.equal(card.restorable, false)
  assert.equal(card.partial, true)
  assert.equal(card.reason, 'tool')
})

test('surfacedRecallCards: restorable verdicts agree with deletedFromSurface', () => {
  // One shared classification: the modal record and the card must never tell
  // the user two different things about the same tombstone.
  const cases = [
    [turnStart(0, 0), user(1, 0), tomb(2, 0, [1])],
    [turnStart(0, 0), devToolChange(1, 0), tomb(2, 0, [1])],
    [turnStart(0, 0), asst(1, 0), tomb(2, 0, [1])],
    [turnStart(0, 0), asstCalls(1, 0, 'c1'), tomb(2, 0, [1])],
    [turnStart(0, 0), toolRes(1, 0, 'c1'), tomb(2, 0, [1])],
    [turnStart(0, 0), asstCalls(1, 0, 'c1'), toolRes(2, 0, 'c1'), tomb(3, 0, [1, 2])],
    [turnStart(0, 0), asstCalls(1, 0, 'c1'), toolRes(2, 0, 'c2'), tomb(3, 0, [1, 2])],
  ]
  for (const events of cases) {
    const folded = foldSurface(events)
    const surfaceEvents = folded.nodes.map((seq) => folded.bySeq.get(seq))
    const record = deletedFromSurface(surfaceEvents, folded.bySeq)[0]
    const card = cardsOf(events).get(record.tombstoneSeq)
    assert.ok(card, `a card is anchored at #${record.tombstoneSeq}`)
    assert.equal(card.headSeq, record.tombstoneSeq)
    assert.deepEqual(card.tombstoneSeqs, [record.tombstoneSeq])
    assert.equal(card.totalCount, record.count)
    assert.equal(card.restorable, record.restorable, `restorable agrees for #${record.tombstoneSeq}`)
    if (record.restorable === false || record.reason === 'appended') {
      assert.equal(card.reason ?? '', record.reason, `reason agrees for #${record.tombstoneSeq}`)
    }
  }
})

test('surfacedRecallCards: a batch group agrees with each per-tombstone modal record', () => {
  // deletedFromSurface keeps one record per tombstone (the modal row); the card
  // folds them, so group membership in restorableSeqs must mirror each record.
  const batch = 'batchmodal001'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    toolRes(3, 0, 'c1'), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
  ]
  const folded = foldSurface(events)
  const surfaceEvents = folded.nodes.map((seq) => folded.bySeq.get(seq))
  const records = deletedFromSurface(surfaceEvents, folded.bySeq)
  const card = cardsOf(events).get(2)
  assert.equal(records.length, 2)
  assert.deepEqual(card.tombstoneSeqs, records.map((record) => record.tombstoneSeq).sort((a, b) => a - b))
  for (const record of records) {
    assert.equal(card.restorableSeqs.includes(record.tombstoneSeq), record.restorable,
      `group membership mirrors the modal verdict for #${record.tombstoneSeq}`)
  }
})

// -------------------------------------------------------- recall cards: pending phase

test('pendingRecallCards: an unacknowledged queue record cards as pending', () => {
  const events = [pendingRec(1, 'delete', 11, 'batch0001')]
  const pending = pendingRecallCards(events)
  assert.equal(pending.groups.length, 1)
  assert.equal(pending.cards.size, 1)
  assert.deepEqual(pending.cards.get(1), {
    phase: 'pending',
    op: 'delete',
    recordSeq: 1,
    targetSeqs: [11],
    count: 1,
    batchId: 'batch0001',
  })
  assert.equal(pending.pendingRestoreByTomb.size, 0)
})

test('pendingRecallCards: an acknowledged queue record cards nothing', () => {
  const events = [pendingRec(1, 'delete', 11, 'batch0001'), ackRec(2, 1)]
  const pending = pendingRecallCards(events)
  assert.equal(pending.groups.length, 0)
  assert.equal(pending.cards.size, 0)
})

test('pendingRecallCards: consecutive records of one batch fold into one card at the group head', () => {
  const events = [pendingRec(1, 'delete', 11, 'batch0001'), pendingRec(2, 'delete', 12, 'batch0001')]
  const pending = pendingRecallCards(events)
  assert.equal(pending.groups.length, 1)
  assert.equal(pending.cards.size, 1, 'only the group head is carded')
  const card = pending.cards.get(1)
  assert.deepEqual(card.targetSeqs, [11, 12])
  assert.equal(card.count, 2)
  assert.equal(pending.cards.has(2), false)
})

test('pendingRecallCards: a different op or batch starts a new card', () => {
  const events = [
    pendingRec(1, 'delete', 11, 'batch0001'),
    pendingRec(2, 'restore', 21, 'batch0002'),
    pendingRec(3, 'delete', 12, 'batch0001'),
  ]
  const pending = pendingRecallCards(events)
  assert.equal(pending.cards.size, 3, 'the batch is not contiguous any more')
  assert.deepEqual([...pending.cards.keys()], [1, 2, 3])
})

test('pendingRecallCards: a record without a batchId never folds into another', () => {
  const events = [pendingRec(1, 'delete', 11), pendingRec(2, 'delete', 12)]
  const pending = pendingRecallCards(events)
  assert.equal(pending.cards.size, 2, 'op alone is not proof of one user action')
})

test('pendingRecallCards: legacy message-manager records stay readable', () => {
  const events = [
    pendingRec(1, 'delete', 11, 'legacy01', 'plugin:message-manager/pending'),
    ackRec(2, 1, 'plugin:message-manager/ack'),
    pendingRec(3, 'delete', 12, 'legacy02', 'plugin:message-manager/pending'),
  ]
  const pending = pendingRecallCards(events)
  assert.deepEqual([...pending.cards.keys()], [3], 'the legacy ack retired the first record')
})

test('pendingRecallCards: malformed records are skipped without throwing', () => {
  const events = [
    { type: 'plugin:context-manager/pending', seq: 5, data: { op: 'purge', targetSeq: 1 } },
    { type: 'plugin:context-manager/pending', seq: 6, data: { targetSeq: 1 } },
    { type: 'plugin:context-manager/pending', seq: 7, data: { op: 'delete', targetSeq: 'x' } },
    { type: 'plugin:context-manager/ack', seq: 8, data: {} },
    null, 42, 'x', {},
  ]
  const pending = pendingRecallCards(events)
  assert.equal(pending.groups.length, 0)
  assert.equal(pending.cards.size, 0)
  assert.equal(pending.pendingRestoreByTomb.size, 0)
  for (const input of [undefined, null, 42, 'x', {}]) {
    assert.equal(pendingRecallCards(input).cards.size, 0)
  }
})

// ------------------------------------------------- recall cards: pending restore badge

test('surfacedRecallCards: a queued restore marks the deleted card as pendingRestore', () => {
  const events = [turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), pendingRec(3, 'restore', 2)]
  const surfaced = surfacedRecallCards(events)
  const card = surfaced.cards.get(2)
  assert.equal(card.restorable, true)
  assert.equal(card.pendingRestore, true)
  const pending = pendingRecallCards(events)
  assert.equal(pending.pendingRestoreByTomb.get(2), true, 'the badge map names the tombstone')
  assert.equal(pending.cards.get(3).op, 'restore')
})

test('surfacedRecallCards: an acknowledged restore releases the badge', () => {
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1]),
    pendingRec(3, 'restore', 2), ackRec(4, 3),
  ]
  assert.equal(cardsOf(events).get(2).pendingRestore, false)
  assert.equal(pendingRecallCards(events).pendingRestoreByTomb.size, 0)
})

test('surfacedRecallCards: a queued restore for another tombstone does not badge this card', () => {
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1]), user(4, 0), tomb(5, 0, [4]),
    pendingRec(6, 'restore', 5),
  ]
  const cards = cardsOf(events)
  assert.equal(cards.get(2).pendingRestore, false)
  assert.equal(cards.get(5).pendingRestore, true)
})

test('surfacedRecallCards: a queued restore on any batch member badges the whole group', () => {
  const batch = 'batchbadge001'
  const events = [
    turnStart(0, 0), user(1, 0), tomb(2, 0, [1], { kind: TOMBSTONE_KIND, batchId: batch }),
    user(3, 0), tomb(4, 0, [3], { kind: TOMBSTONE_KIND, batchId: batch }),
    pendingRec(5, 'restore', 4),
  ]
  const card = cardsOf(events).get(2)
  assert.equal(card.pendingRestore, true, 'the badge is a group-wide verdict')
  assert.equal(pendingRecallCards(events).pendingRestoreByTomb.get(4), true)
})