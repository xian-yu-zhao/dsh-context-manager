import test from 'node:test'
import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'

const mockHost = 'data:text/javascript,' + encodeURIComponent(`
  export const appendPluginRecord = (session, type, data) => session.append(type, data)
  export const pluginRecordOf = event => event?.type.startsWith('plugin:') ? event : undefined
`)
let apply
if (typeof nodeModule.registerHooks === 'function') {
  const hook = nodeModule.registerHooks({ resolve(specifier, context, nextResolve) {
    return specifier === '@deepseek-ai/dsh-session-store'
      ? { url: mockHost, shortCircuit: true }
      : nextResolve(specifier, context)
  } })
  try { ({ apply } = await import('../index.js')) } finally { hook.deregister() }
}

const batchIdFromText = (text) => text.match(/\nbatch:([A-Za-z0-9_-]{1,128})$/)?.[1]
const uiStatus = async (f) => {
  const result = await f.command('ui-status')
  assert.equal(result.kind, 'success', result.text)
  return JSON.parse(result.text)
}

function fixture(config = { autoPrune: { enabled: false } }) {
  const events = []
  const nodes = []
  const settings = new Map()
  const hooks = new Map()
  let request
  let command
  const session = {
    id: 'isolated-test', surface: { nodes },
    snapshotEvents: (offset = 0) => events.slice(offset),
    eventAt: (seq) => events[seq - 1],
    append(type, data, options) {
      const event = { seq: events.length + 1, time: events.length + 1, type, data, ...options }
      events.push(event)
      if (options?.surfaceOp?.op === 'replace') {
        const start = nodes.indexOf(options.surfaceOp.startSeq)
        const end = nodes.indexOf(options.surfaceOp.endSeq)
        assert.ok(start >= 0 && end >= start, 'replacement targets the live surface')
        nodes.splice(start, end - start + 1, event.seq)
      } else if (options?.surfaceOp === 'append') nodes.push(event.seq)
      return event
    },
  }
  const agent = { id: session.id, ctx: { on(name, handler) { assert.equal(name, 'agent/request'); request = handler; return () => {} } } }
  apply({
    sessions: { get: () => session, list: () => [session] },
    agents: { get: () => agent, list: () => [agent] },
    commands: { register(spec) { settings.set(spec.name, spec); return () => {} } },
    tools: { register() { return () => {} } },
    get: (key) => key === 'sessionQuery' ? { readSurface: async () => ({ events: nodes.map(session.eventAt) }) } : undefined,
    effect: (fn) => fn(), on: (name, handler) => { hooks.set(name, handler); return () => hooks.delete(name) }, logger: { warn() {} },
  }, config)
  command = (rawInput) => settings.get('ctxmgr').handler({ rawInput, agent })
  const original = 'abcdefghijkl'.repeat(400)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 0 })
  const user = session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'request' }] } }, { surfaceOp: 'append' })
  const owner = session.append('assistant/message', { turn: 1, step: 0, message: { role: 'assistant', content: ['a', 'b'].map((id) => ({ type: 'tool-call', name: 'read', id, arguments: '{}' })) } }, { surfaceOp: 'append' })
  const [large, other] = ['a', 'b'].map((callId) => {
    session.append('tool/call', { callId, name: 'read', arguments: '{}', turn: 1, step: 0 })
    return session.append('tool/result', { turn: 1, step: 0, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: callId === 'a' ? original : 'small' }] } }, { surfaceOp: 'append' })
  })
  session.append('step/end', { turn: 1, step: 0 })
  session.append('turn/end', { turn: 1 })
  let n = 1
  function replay() {
    session.append('turn/start', { turn: ++n })
    session.append('step/start', { turn: n, step: 0 })
    request({ agent, turn: n, step: 0 }, () => {})
    session.append('step/end', { turn: n, step: 0 })
    session.append('turn/end', { turn: n })
  }
  const callRequest = (turn, step) => request({ agent, turn, step }, () => {})
  return { session, events, nodes, user, owner, large, other, command, replay, callRequest, hooks }
}

test('host clean previews whole groups, rejects stale previews and respects replay-time locks', { skip: !apply }, async () => {
  const f = fixture()
  const request = 'clean 100 --protect 0 --strategy space'
  const idOf = (r) => r.text.match(/^plan:([a-f0-9]{32})$/m)?.[1]
  const initialEvents = f.events.length
  assert.equal(idOf(await f.command('clean 100 --protect 1 --dry-run')), undefined)
  const preview = await f.command(`${request} --dry-run`)
  const id = idOf(preview)
  assert.ok(id)
  assert.doesNotMatch(preview.text, /^batch:/m, 'read-only previews never advertise an undoable batch')
  assert.equal(f.events.length, initialEvents, 'previews do not append events')
  await f.command(`pin ${f.other.seq}`)
  assert.equal((await f.command(`${request} --expect ${id}`)).kind, 'error')
  assert.equal((await f.command(`delete ${f.large.seq}`)).kind, 'error')
  await f.command(`unpin ${f.other.seq}`)
  const cleaned = await f.command(`${request} --expect ${id}`)
  assert.equal(cleaned.kind, 'success')
  const cleanedId = cleaned.text.match(/\nbatch:([A-Za-z0-9_-]{1,128})$/)?.[1]
  assert.ok(cleanedId, cleaned.text)
  assert.equal(f.events.filter((e) => e.type.endsWith('/pending')).length, 1)
  assert.equal(f.events.find((e) => e.type.endsWith('/pending'))?.data.batchId, cleanedId)
  await f.command(`pin ${f.other.seq}`)
  f.replay()
  assert.ok(f.nodes.includes(f.user.seq) && f.nodes.includes(f.large.seq), 'queued clean cannot bypass a later lock')
})

test('host lightweight replacements leave siblings alone and undo in place', { skip: !apply }, async () => {
  const f = fixture()
  const queuedLighten = await f.command(`lighten ${f.large.seq} edges`)
  assert.equal(queuedLighten.kind, 'success')
  const queuedLightenId = queuedLighten.text.match(/\nbatch:([A-Za-z0-9_-]{1,128})$/)?.[1]
  assert.match(queuedLightenId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.ok(f.nodes.includes(f.large.seq), 'idle rewrite is queued')
  f.replay()
  const meta = f.events.find((e) => e.type === 'plugin:context-manager/auto')?.data
  assert.equal(meta?.mode, 'edges')
  assert.equal(meta?.batchId, queuedLightenId)
  assert.deepEqual(f.nodes, [f.user.seq, f.owner.seq, meta.placeholderSeq, f.other.seq])
  assert.match(f.session.eventAt(meta.placeholderSeq).data.message.content[0].text, /head:[\s\S]*tail:/)
  assert.equal((await f.command('undo-batch')).kind, 'success')
  f.replay()
  assert.notEqual(f.nodes[2], meta.placeholderSeq)
  assert.deepEqual(f.session.eventAt(f.nodes[2]).data.message.content, f.large.data.message.content)
})

test('host prices a repeated tool group only once and replays a single deletion', { skip: !apply }, async () => {
  const f = fixture()
  const result = await f.command(`delete ${f.large.seq},${f.other.seq},${f.owner.seq}`)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /1 个目标，涉及 3 条消息/)
  f.replay()
  const ledger = f.events.find((event) => event.type === 'plugin:context-manager/batch')?.data
  assert.equal(ledger.count, 3)
  assert.ok(ledger.estimatedFreedTokens > 1200 && ledger.estimatedFreedTokens < 1300)
  assert.equal(f.nodes.length, 2)
})

test('host refreshes both volatile settings without reinstalling', { skip: !apply }, async () => {
  let sync = true
  let enabled = false
  const f = fixture({ autoPrune: { get: () => ({ enabled }) }, syncTranscript: { get: () => sync } })
  const mirror = () => f.events.filter((e) => e.type === 'plugin:context-manager/settings').map((e) => e.data.syncTranscript)
  assert.deepEqual(mirror(), [true])
  assert.match((await f.command('auto brief')).text, /关闭|已关|：关/)
  sync = false
  enabled = true
  f.hooks.get('loader/volatile-update')([['autoPrune'], ['syncTranscript']])
  assert.deepEqual(mirror(), [true, false])
  assert.match((await f.command('auto brief')).text, /开启|已开|：开/)
})

test('host records auto landing coordinates and serves them through ui-status', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 1, minChars: 1000 } })
  f.replay() // turn 2: nothing is old enough yet
  assert.equal(f.events.filter((event) => event.type === 'plugin:context-manager/auto').length, 0)
  f.replay() // turn 3: turn 1 becomes eligible

  const record = f.events.find((event) => event.type === 'plugin:context-manager/auto')?.data
  assert.equal(record?.turn, 1, 'the existing original-turn field is retained')
  assert.equal(record?.appliedTurn, 3)
  assert.equal(record?.appliedStep, 0)
  assert.equal(record?.tool, 'read')
  const ledger = f.events.find((event) => event.type === 'plugin:context-manager/batch')?.data
  assert.equal(ledger?.op, 'auto-prune')
  assert.equal(ledger?.appliedTurn, 3)
  assert.equal(ledger?.appliedStep, 0)
  assert.equal(ledger?.batchId, record?.batchId)

  const status = await f.command('auto status')
  assert.equal(status.kind, 'success')
  assert.match(status.text, /原 turn 1 → 清理时 turn 3 step 0/)

  const ui = await uiStatus(f)
  assert.equal(ui.sessionId, 'isolated-test')
  assert.equal(ui.auto.effective, 'on')
  assert.equal(ui.auto.on, true)
  assert.equal(ui.auto.off, false)
  assert.equal(ui.auto.source, 'config')
  assert.equal(ui.auto.override, false)
  assert.equal(ui.auto.visible.keepRecentTurns, 1)
  assert.equal(ui.auto.visible.minChars, 1000)
  assert.equal(ui.auto.visible.enabled, true)
  assert.equal(ui.auto.recent.length, 1)
  assert.deepEqual(
    {
      placeholderSeq: ui.auto.recent[0].placeholderSeq,
      originalTurn: ui.auto.recent[0].originalTurn,
      appliedTurn: ui.auto.recent[0].appliedTurn,
      appliedStep: ui.auto.recent[0].appliedStep,
      tool: ui.auto.recent[0].tool,
    },
    { placeholderSeq: record.placeholderSeq, originalTurn: 1, appliedTurn: 3, appliedStep: 0, tool: 'read' },
  )
  assert.equal(ui.auto.recentRestorable.batchId, ledger.batchId)
  assert.equal(ui.auto.recentRestorable.count, 1)
  assert.deepEqual(ui.auto.recentRestorable.restorableSeqs, [record.placeholderSeq])
  assert.deepEqual(ui.undo.manual, [], 'automatic batches never appear as manual undo targets')

  await f.command('auto off')
  const off = await uiStatus(f)
  assert.equal(off.auto.effective, 'off')
  assert.equal(off.auto.on, false)
  assert.equal(off.auto.off, true)
  assert.equal(off.auto.source, 'session')
  assert.equal(off.auto.override, true)
  assert.equal(off.auto.visible.enabled, false)
  assert.equal(off.auto.visible.keepRecentTurns, 1, 'turning off does not rewrite the configured window')
  assert.equal(off.auto.recentRestorable.batchId, ledger.batchId, 'disabling keeps already-created placeholders restorable')
})

test('host precise manual undo beats a newer auto batch; full auto id works through undo-batch', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 0, minChars: 1000 } })
  const queued = await f.command(`delete ${f.user.seq}`)
  assert.equal(queued.kind, 'success')
  assert.match(queued.text, /已排队|已加入删除队列/)
  const manualId = batchIdFromText(queued.text)
  assert.match(manualId ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual((await uiStatus(f)).undo.manual, [], 'queued work is not yet undoable')

  f.replay() // apply the manual delete first, then auto-prune the old turn
  const manualLedger = f.events.find((event) => event.type === 'plugin:context-manager/batch' && event.data.op === 'delete')
  assert.equal(manualLedger?.data.batchId, manualId)
  const autoRecord = f.events.find((event) => event.type === 'plugin:context-manager/auto')?.data
  const autoLedger = f.events.find((event) => event.type === 'plugin:context-manager/batch' && event.data.op === 'auto-prune')
  assert.ok(autoLedger?.data.batchId && autoLedger.data.batchId !== manualId)
  const autoId = autoLedger.data.batchId

  let ui = await uiStatus(f)
  assert.deepEqual(ui.undo.manual.map((entry) => [entry.batchId, entry.op]), [[manualId, 'delete']])
  assert.equal(ui.undo.manual[0].count, 1)
  assert.equal(ui.undo.manual[0].restorableCount, 1)
  assert.equal(ui.auto.recentRestorable.batchId, autoId)

  // Use the stable marker's full id. It must not drift to the newer auto batch.
  const undoC = await f.command(`undo-batch ${manualId}`)
  assert.equal(undoC.kind, 'success')
  assert.match(undoC.text, new RegExp(`撤销批次 ${manualId.slice(0, 8)}（delete）`))
  const manualTombstone = manualLedger.data.tombstoneSeqs[0]
  assert.equal(f.nodes.includes(manualTombstone), false, 'the marked manual batch is restored, not merely queued')
  assert.ok(f.nodes.includes(autoRecord.placeholderSeq), 'the newer auto placeholder was not touched')
  ui = await uiStatus(f)
  assert.deepEqual(ui.undo.manual, [], 'an undone manual batch is no longer offered')
  assert.equal(ui.auto.recentRestorable.batchId, autoId)

  // A full id may still name an automatic batch, while no-arg undo keeps its
  // historical behaviour. A queued restore closes the offer immediately.
  const undoA = await f.command(`undo-batch ${autoId}`)
  assert.equal(undoA.kind, 'success')
  assert.match(undoA.text, new RegExp(`撤销批次 ${autoId.slice(0, 8)}（auto-prune）`))
  ui = await uiStatus(f)
  assert.equal(ui.auto.recentRestorable.batchId, null)
  assert.equal(ui.auto.recentRestorable.count, 0)
  assert.deepEqual(ui.undo.manual, [], 'automatic undo never creates a manual target')
  f.replay()
  assert.equal(f.nodes.includes(autoRecord.placeholderSeq), false)
  const restored = f.nodes.map((seq) => f.session.eventAt(seq))
    .find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'a')
  assert.deepEqual(restored?.data.message.content, f.large.data.message.content)
})

test('host protects all steps of the open turn while clearing only completed turns', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 0, minChars: 1000 } })
  const addResult = (callId, turn, step, characters) => {
    f.session.append('tool/call', { callId, name: 'read', arguments: '{}', turn, step })
    return f.session.append('tool/result', {
      turn,
      step,
      message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: characters.repeat(3000) }] },
    }, { surfaceOp: 'append' })
  }
  f.session.append('turn/start', { turn: 2 })
  f.session.append('step/start', { turn: 2, step: 0 })
  f.callRequest(2, 0)
  const records = () => f.events.filter((event) => event.type === 'plugin:context-manager/auto').map((event) => event.data)
  assert.deepEqual(records().map((record) => record.originalSeq), [f.large.seq], 'keep=0 clears completed turn 1 at turn 2 start')
  assert.equal(records()[0].appliedTurn, 2)
  assert.equal(records()[0].appliedStep, 0)

  const fresh = addResult('step-0-result', 2, 0, 'p')
  f.session.append('step/end', { turn: 2, step: 0 })
  f.session.append('step/start', { turn: 2, step: 1 })
  f.callRequest(2, 1)
  assert.equal(records().length, 1, 'a later step in the same turn does not prune its earlier step')
  assert.ok(f.nodes.includes(fresh.seq))

  const freshAgain = addResult('step-1-result', 2, 1, 'q')
  f.session.append('step/end', { turn: 2, step: 1 })
  f.session.append('step/start', { turn: 2, step: 2 })
  f.callRequest(2, 2)
  assert.equal(records().length, 1, 'every additional step still protects all results of the open turn')
  assert.ok(f.nodes.includes(fresh.seq) && f.nodes.includes(freshAgain.seq))

  f.session.append('step/end', { turn: 2, step: 2 })
  f.session.append('turn/end', { turn: 2 })
  f.session.append('turn/start', { turn: 3 })
  f.session.append('step/start', { turn: 3, step: 0 })
  f.callRequest(3, 0)
  assert.deepEqual(records().slice(1).map((record) => record.originalSeq), [fresh.seq, freshAgain.seq],
    'only after turn 2 closes do its results become eligible')
})

test('host delete-turn receipt carries its exact batch id and becomes an undo candidate only after landing', { skip: !apply }, async () => {
  const f = fixture()
  const queued = await f.command('deleteturn 1')
  assert.equal(queued.kind, 'success')
  const id = batchIdFromText(queued.text)
  assert.match(id ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual((await uiStatus(f)).undo.manual, [])
  f.replay()
  const ledger = f.events.find((event) => event.type === 'plugin:context-manager/batch' && event.data.op === 'delete-turn')
  assert.equal(ledger?.data.batchId, id)
  const manual = (await uiStatus(f)).undo.manual
  assert.deepEqual(manual.map((entry) => [entry.batchId, entry.op]), [[id, 'delete-turn']])
  assert.ok(manual[0].restorableCount > 0)
})

test('host partial single restore then undo-batch of the full auto id preserves every original', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 0, minChars: 1000 } })
  const secondOriginal = 'mnopqrstuvwxyz'.repeat(300)
  f.session.append('tool/call', { callId: 'partial-copy', name: 'read', arguments: '{}', turn: 1, step: 0 })
  f.session.append('tool/result', {
    turn: 1,
    step: 0,
    message: { role: 'tool', toolCallId: 'partial-copy', content: [{ type: 'text', text: secondOriginal }] },
  }, { surfaceOp: 'append' })
  f.replay() // turn 2 prunes both old results in one batch

  const records = f.events.filter((event) => event.type === 'plugin:context-manager/auto').map((event) => event.data)
  assert.equal(records.length, 2)
  assert.equal(records[0].batchId, records[1].batchId)
  const autoId = records[0].batchId
  const [firstPlaceholder, secondPlaceholder] = records.map((record) => record.placeholderSeq)

  // Restore only one record of the batch. This queues as usual, then lands on
  // the next request and pins that call id against another auto pass.
  assert.equal((await f.command(`restore ${firstPlaceholder}`)).kind, 'success')
  f.replay()
  assert.equal(f.nodes.includes(firstPlaceholder), false)
  assert.ok(f.nodes.includes(secondPlaceholder), 'the other record of the batch is still a placeholder')
  const restoredFirst = f.nodes.map((seq) => f.session.eventAt(seq))
    .find((event) => event.type === 'tool/result' && event.data.message.toolCallId === 'a')
  assert.deepEqual(restoredFirst?.data.message.content, f.large.data.message.content)

  let ui = await uiStatus(f)
  assert.equal(ui.auto.recentRestorable.batchId, autoId, 'the batch is still partially restorable')
  assert.equal(ui.auto.recentRestorable.count, 1)
  assert.deepEqual(ui.auto.recentRestorable.restorableSeqs, [secondPlaceholder])
  assert.equal(ui.auto.recent.find((entry) => entry.placeholderSeq === firstPlaceholder)?.restorable, false)
  assert.equal(ui.auto.recent.find((entry) => entry.placeholderSeq === secondPlaceholder)?.restorable, true)

  // The full id undoes only the remaining live record; the already-restored
  // first result is neither reverted nor lost.
  assert.equal((await f.command(`undo-batch ${autoId}`)).kind, 'success')
  f.replay()
  assert.equal(f.nodes.includes(secondPlaceholder), false)
  const contents = f.nodes.map((seq) => f.session.eventAt(seq))
    .filter((event) => event.type === 'tool/result')
    .map((event) => [event.data.message.toolCallId, event.data.message.content[0]?.text])
  assert.ok(contents.some(([callId, content]) => callId === 'a' && content === f.large.data.message.content[0].text))
  assert.ok(contents.some(([callId, content]) => callId === 'partial-copy' && content === secondOriginal))
  ui = await uiStatus(f)
  assert.equal(ui.auto.recentRestorable.batchId, null)
  assert.equal(ui.auto.recentRestorable.count, 0)
})
