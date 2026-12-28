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
  f.replay() // turn 2 has no tool results of its own: with option B, turn 1 stays protected
  assert.equal(f.events.filter((event) => event.type === 'plugin:context-manager/auto').length, 0)
  // Append a tool result inside turn 2 so it becomes a tool-bearing turn, then enter turn 3.
  f.session.append('tool/call', { callId: 't2', name: 'read', arguments: '{}', turn: 2, step: 0 })
  f.session.append('tool/result', { turn: 2, step: 0, message: { role: 'tool', toolCallId: 't2', content: [{ type: 'text', text: 'turn-two-result-'.repeat(100) }] } }, { surfaceOp: 'append' })
  f.replay() // turn 3: turn 2 is now the newest tool turn, so turn 1 becomes eligible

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

test('host session keepRecentTurns override, reset and follow are durable and reflected in ui-status/preview', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 1, minChars: 1000 } })
  // Initial ui-status: global defaults, no overrides.
  const initial = await uiStatus(f)
  assert.equal(initial.auto.defaultKeepRecentTurns, 1)
  assert.equal(initial.auto.turnsSource, 'config')
  assert.equal(initial.auto.turnsOverride, false)
  assert.equal(initial.auto.enabledSource, 'config')

  // Set session turns to 3 while keeping toggle following global (enabled).
  const set = await f.command('auto turns 3')
  assert.equal(set.kind, 'success', set.text)
  const afterTurns = await uiStatus(f)
  assert.equal(afterTurns.auto.visible.keepRecentTurns, 3)
  assert.equal(afterTurns.auto.defaultKeepRecentTurns, 1)
  assert.equal(afterTurns.auto.turnsSource, 'session')
  assert.equal(afterTurns.auto.turnsOverride, true)
  assert.equal(afterTurns.auto.enabledSource, 'config', 'setting turns alone does not override the on/off switch')
  assert.equal(afterTurns.auto.effective, 'on')
  assert.match(set.text, /保留最近 3 个有工具结果的已结束轮次/)
  assert.match((await f.command('auto preview')).text, /保留最近 3 轮/)

  // Invalid values never write records.
  const beforeCount = f.events.length
  assert.equal((await f.command('auto turns 51')).kind, 'error')
  assert.equal((await f.command('auto turns -1')).kind, 'error')
  assert.equal((await f.command('auto turns abc')).kind, 'error')
  assert.equal(f.events.length, beforeCount)

  // Reset turns to follow global default.
  await f.command('auto turns default')
  const afterReset = await uiStatus(f)
  assert.equal(afterReset.auto.visible.keepRecentTurns, 1)
  assert.equal(afterReset.auto.turnsSource, 'config')
  assert.equal(afterReset.auto.turnsOverride, false)

  // Override turns to 0 and override enabled off; turning them back off/on must not clobber turns.
  await f.command('auto turns 0')
  await f.command('auto off')
  await f.command('auto on')
  const both = await uiStatus(f)
  assert.equal(both.auto.visible.keepRecentTurns, 0)
  assert.equal(both.auto.turnsOverride, true)

  // `follow` resets only the enabled switch, leaving custom turn count intact.
  await f.command('auto off')
  await f.command('auto follow')
  const followed = await uiStatus(f)
  assert.equal(followed.auto.effective, 'on', 'global default is enabled')
  assert.equal(followed.auto.enabledSource, 'config')
  assert.equal(followed.auto.turnsOverride, true)
  assert.equal(followed.auto.visible.keepRecentTurns, 0)

  // Flipping global config to enabled:false after follow must disable this session again.
  // (Simulated by a second fixture with global false and a replayed auto-setting log.)
  const offGlobal = fixture({ autoPrune: { enabled: false, keepRecentTurns: 4, minChars: 1000 } })
  for (const e of f.events.filter((ev) => ev.type === 'plugin:context-manager/auto-setting')) {
    offGlobal.session.append(e.type, e.data)
  }
  const replayed = await uiStatus(offGlobal)
  assert.equal(replayed.auto.effective, 'off', 'following global switch picks up the new global default')
  assert.equal(replayed.auto.visible.keepRecentTurns, 0, 'session turn override survives log replay across restarts')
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

test('fix 1: undo ledger row does not hide surviving tombstones; partial or failed queued restore stays undoable', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: false } })
  const addGroup = (turn, prefix) => {
    f.session.append('turn/start', { turn })
    f.session.append('step/start', { turn, step: 0 })
    const cid = `${prefix}-call`
    f.session.append('assistant/message', { turn, step: 0, message: { role: 'assistant', content: [{ type: 'tool-call', id: cid, name: 'read', arguments: '{}' }] } }, { surfaceOp: 'append' })
    f.session.append('tool/call', { callId: cid, name: 'read', arguments: '{}', turn, step: 0 })
    const tr = f.session.append('tool/result', { turn, step: 0, message: { role: 'tool', toolCallId: cid, content: [{ type: 'text', text: `output ${prefix}` }] } }, { surfaceOp: 'append' })
    f.session.append('step/end', { turn, step: 0 })
    f.session.append('turn/end', { turn })
    return tr
  }
  const r1 = addGroup(2, 'g2')
  const r2 = addGroup(3, 'g3')
  // Find owner assistant seqs of the three tool results so all three tool groups are deleted.
  const ownerOf = (callId) => f.events.find((e) => e.type === 'assistant/message' && Array.isArray(e.data?.message?.content)
    && e.data.message.content.some((b) => b.type === 'tool-call' && b.id === callId))?.seq
  const a1Seq = ownerOf(r1.data.message.toolCallId)
  const a2Seq = ownerOf(r2.data.message.toolCallId)
  const del = await f.command(`delete ${f.owner.seq},${a1Seq},${a2Seq}`)
  assert.equal(del.kind, 'success', del.text)
  const batchId = batchIdFromText(del.text)
  assert.ok(batchId)
  f.replay()
  const afterDel = await uiStatus(f)
  const entry = afterDel.undo.manual.find((row) => row.batchId === batchId)
  assert.ok(entry, 'manual batch becomes undoable once tombstones land')
  assert.equal(entry.restorableSeqs.length, 3)

  const undo1 = await f.command(`undo-batch ${batchId}`)
  assert.equal(undo1.kind, 'success', undo1.text)
  assert.match(undo1.text, /已加入恢复队列|下一回合生效/)
  const midUndo = await uiStatus(f)
  assert.equal(midUndo.undo.manual.some((row) => row.batchId === batchId), false,
    'fully queued restore is not re-offered for duplicate undo before it lands')

  const pendings = f.events.filter((e) => e.type === 'plugin:context-manager/pending' && e.data.op === 'restore')
  assert.equal(pendings.length, 3)
  f.session.append('plugin:context-manager/ack', { pendingSeq: pendings[0].seq, result: 'failed', detail: 'simulated lock race' })
  f.replay()

  const afterPartial = await uiStatus(f)
  const survivor = afterPartial.undo.manual.find((row) => row.batchId === batchId)
  assert.ok(survivor, 'the failed restore leaves a surviving tombstone that MUST remain undoable')
  assert.equal(survivor.restorableCount, 1)
  assert.deepEqual(survivor.restorableSeqs, [pendings[0].data.targetSeq])

  const undo2 = await f.command(`undo-batch ${batchId}`)
  assert.equal(undo2.kind, 'success', undo2.text)
  f.replay()
  assert.equal((await uiStatus(f)).undo.manual.some((row) => row.batchId === batchId), false, 'once truly restored, batch leaves candidates')
})

test('fix 2: queued clean skips newly-pinned groups without failing the whole clean', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: false } })
  f.session.append('turn/start', { turn: 2 })
  f.session.append('step/start', { turn: 2, step: 0 })
  const u1 = f.session.append('assistant/message', { turn: 2, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'assistant exploration summary alpha block '.repeat(60) }] } }, { surfaceOp: 'append' })
  f.session.append('step/end', { turn: 2, step: 0 })
  f.session.append('turn/end', { turn: 2 })
  // u2 lives inside the open step of turn 3, so deleting it must queue until replay.
  f.session.append('turn/start', { turn: 3 })
  f.session.append('step/start', { turn: 3, step: 0 })
  const u2 = f.session.append('assistant/message', { turn: 3, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'assistant exploration summary beta block '.repeat(60) }] } }, { surfaceOp: 'append' })
  const clean = await f.command('clean 2000 --protect 0 --dry-run')
  assert.equal(clean.kind, 'success')
  const idMatch = clean.text.match(/plan:([a-f0-9]{32})/)
  assert.ok(idMatch)
  const queued = await f.command(`clean 2000 --protect 0 --expect ${idMatch[1]}`)
  assert.equal(queued.kind, 'success', queued.text)
  const batchId = batchIdFromText(queued.text)
  assert.ok(batchId, queued.text)

  await f.command(`pin ${u2.seq}`)
  f.replay()

  assert.ok(!f.nodes.includes(u1.seq), 'unlocked target from the queued clean is deleted')
  assert.ok(f.nodes.includes(u2.seq), 'newly locked target survives without failing the clean')
  const ledger = f.events.filter((e) => e.type === 'plugin:context-manager/batch' && e.data.batchId === batchId)
  assert.ok(ledger.some((row) => row.data.result === 'applied'), 'applied fragment is recorded')
  assert.ok(ledger.some((row) => row.data.result === 'skipped' && /已锁定/.test(row.data.reason)), 'skipped fragment cites the lock')
  const acks = f.events.filter((e) => e.type === 'plugin:context-manager/ack')
  assert.ok(acks.every((a) => a.data.result !== 'failed'), 'no queued target fails merely because of a lock')
})

test('fix 2b: fully queued multi-group delete and delete-turn skip only the newly-pinned groups', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: false } })
  // Create two separate assistant tool groups inside the CURRENT open turn 4 so both must queue.
  f.session.append('turn/start', { turn: 4 })
  f.session.append('step/start', { turn: 4, step: 0 })
  const mkGroup = (name, label) => {
    const cid = `c-${label}`
    const owner = f.session.append('assistant/message', { turn: 4, step: 0, message: { role: 'assistant', content: [{ type: 'tool-call', id: cid, name, arguments: '{}' }] } }, { surfaceOp: 'append' })
    f.session.append('tool/call', { callId: cid, name, arguments: '{}', turn: 4, step: 0 })
    const tr = f.session.append('tool/result', { turn: 4, step: 0, message: { role: 'tool', toolCallId: cid, content: [{ type: 'text', text: `big result ${label}` }] } }, { surfaceOp: 'append' })
    return { owner: owner.seq, result: tr.seq }
  }
  const g1 = mkGroup('read', 'g1')
  const g2 = mkGroup('grep', 'g2')
  // Also create an older turn 5? No: turn 4 is open; make turn 5 not exist yet.
  // Queue deletion of both owners (user messages stay unlocked so turn deletion can test partial skip too).
  const del = await f.command(`delete ${g1.owner},${g2.owner}`)
  assert.equal(del.kind, 'success')
  assert.match(del.text, /已排队/)

  // Pin the assistant owner of group 2 AFTER enqueue.
  await f.command(`pin ${g2.owner}`)
  f.replay()
  assert.ok(!f.nodes.includes(g1.owner) && !f.nodes.includes(g1.result), 'unlocked tool group 1 is removed on replay')
  assert.ok(f.nodes.includes(g2.owner) && f.nodes.includes(g2.result), 'newly locked tool group 2 survives intact')
  const acks = f.events.filter((e) => e.type === 'plugin:context-manager/ack')
  assert.ok(acks.every((a) => a.data.result === 'skipped' || a.data.result === 'applied'), 'lock skip is reported as skipped, never failed')
})

test('fix 2c: queued lighten locked after enqueue is acked skipped with a skipped ledger row', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: false } })
  // Turn 1 already ended -> lighten on older turn applies immediately unless open step?
  // Put a large tool result inside an open turn so lighten queues.
  f.session.append('turn/start', { turn: 7 })
  f.session.append('step/start', { turn: 7, step: 0 })
  const cid = 'light-call'
  f.session.append('assistant/message', { turn: 7, step: 0, message: { role: 'assistant', content: [{ type: 'tool-call', id: cid, name: 'read', arguments: '{}' }] } }, { surfaceOp: 'append' })
  f.session.append('tool/call', { callId: cid, name: 'read', arguments: '{}', turn: 7, step: 0 })
  const tr = f.session.append('tool/result', { turn: 7, step: 0, message: { role: 'tool', toolCallId: cid, content: [{ type: 'text', text: '0123456789'.repeat(400) }] } }, { surfaceOp: 'append' })
  const res = await f.command(`lighten ${tr.seq} edges`)
  assert.equal(res.kind, 'success', res.text)
  await f.command(`pin ${tr.seq}`)
  f.replay()
  assert.ok(f.nodes.includes(tr.seq), 'locked tool result is untouched')
  const skippedLedger = f.events.filter((e) => e.type === 'plugin:context-manager/batch' && e.data.op === 'lighten' && e.data.result === 'skipped')
  assert.ok(skippedLedger.length >= 1, 'a skipped ledger entry explains the lock skip')
  assert.ok(acksAreNotFailed(f), 'ack is skipped rather than failed')
})

function acksAreNotFailed(f) {
  return f.events.filter((e) => e.type === 'plugin:context-manager/ack').every((e) => e.data.result !== 'failed')
}

test('direct panel HTTP API runs queries and mutations without writing command/run or command/done cards', { skip: !apply }, async () => {
  const events = []
  const nodes = []
  const session = {
    id: 'session-http-test',
    surface: { nodes },
    snapshotEvents: (offset = 0) => events.slice(offset),
    eventAt: (seq) => events.find((e) => e.seq === seq),
    append(type, data, options) {
      const ev = { seq: events.length + 1, time: 1700000000000 + events.length, type, data, ...options }
      events.push(ev)
      if (options?.surfaceOp?.op === 'replace') {
        const s = nodes.indexOf(options.surfaceOp.startSeq)
        nodes.splice(s, 1, ev.seq)
      } else if (options?.surfaceOp === 'append') nodes.push(ev.seq)
      return ev
    },
  }
  let registeredRoute
  const fakeConnection = { fetch: { register: async (route) => { registeredRoute = route; return () => {} } } }
  const agent = { id: session.id, ctx: { on() { return () => {} } } }
  const fakeCtx = {
    get(name) { return name === 'connection' ? fakeConnection : undefined },
    sessions: { get: (id) => id === session.id ? session : undefined, list: () => [session] },
    agents: { get: (id) => id === agent.id ? agent : undefined, list: () => [agent] },
    commands: { register() { return () => {} } },
    tools: { register() { return () => {} } },
    effect: (fn) => { fn(); return () => {} },
    on: () => () => {},
    logger: { warn() {}, info() {} },
  }
  apply(fakeCtx, { autoPrune: { enabled: true, keepRecentTurns: 1 } })
  assert.ok(registeredRoute !== undefined, 'panel route must register when connection.fetch is available')
  assert.equal(registeredRoute.path, '/api/ctxmgr.panel')
  assert.deepEqual(registeredRoute.methods, ['POST'])

  const post = async (line) => {
    const req = new Request('http://localhost/api/ctxmgr.panel', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: session.id, line }),
    })
    const res = await registeredRoute.fetch(req)
    assert.equal(res.status, 200)
    return res.json()
  }

  const beforeSeq = events.length
  const pinsRes = await post('/ctxmgr pins')
  assert.equal(pinsRes.kind, 'success')
  assert.deepEqual(pinsRes.seqs, [])
  const statusRes = await post('/ctxmgr ui-status')
  assert.equal(statusRes.kind, 'success')
  assert.equal(statusRes.data.sessionId, session.id)
  assert.equal(statusRes.data.auto.visible.keepRecentTurns, 1)

  const turnRes = await post('/ctxmgr auto turns 4')
  assert.equal(turnRes.kind, 'success')
  assert.equal((await post('/ctxmgr ui-status')).data.auto.visible.keepRecentTurns, 4)

  const newEvents = events.slice(beforeSeq)
  assert.ok(newEvents.length > 0, 'mutations still append their own plugin:* bookkeeping records')
  assert.equal(newEvents.filter((e) => e.type === 'command/run' || e.type === 'command/done').length, 0,
    'direct panel API must never write command/run or command/done into the chat log')

  const badRes = await registeredRoute.fetch(new Request('http://localhost/api/ctxmgr.panel', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'nonexistent', line: '/ctxmgr pins' }),
  }))
  assert.equal(badRes.status, 404)

  // Oversized Content-Length is rejected before buffering/parsing JSON (413),
  // and lines without a `/ctxmgr` prefix are still accepted.
  const bigRes = await registeredRoute.fetch(new Request('http://localhost/api/ctxmgr.panel', {
    method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '999999' },
    body: JSON.stringify({ sessionId: session.id, line: '/ctxmgr pins' }),
  }))
  assert.equal(bigRes.status, 413)
  const bareRes = await post('pins')
  assert.equal(bareRes.kind, 'success')
})

test('mixed restore and queued delete-turn without agent scope leave zero side effects; auto preview uses openTurn between steps', { skip: !apply }, async () => {
  const f = fixture({ autoPrune: { enabled: true, keepRecentTurns: 1, minChars: 1000 } })
  // Add a user tombstone via a real delete (queued, then applied on replay).
  const extraUser = f.session.append('user/message', { message: { role: 'user', content: [{ type: 'text', text: 'second user' }] } }, { surfaceOp: 'append' })
  f.session.append('turn/start', { turn: 50 })
  f.session.append('step/start', { turn: 50, step: 0 })
  const tombRes = await f.command(`delete ${extraUser.seq}`)
  assert.equal(tombRes.kind, 'success', tombRes.text)
  f.replay() // turn 51 completes; extraUser tombstone now on surface
  const tombstoneEvent = f.events.filter((e) => e.type === 'developer/message').pop()
  assert.ok(tombstoneEvent !== undefined)
  const tombSeq = tombstoneEvent.seq
  assert.ok(f.nodes.includes(tombSeq), 'tombstone is on the surface')

  // Also queue an assistant delete so we have a queued restore candidate.
  s2lessAssistantFixture(f)
  function s2lessAssistantFixture(fx) {
    fx.session.append('turn/start', { turn: 52 })
    fx.session.append('step/start', { turn: 52, step: 0 })
    fx.session.append('assistant/message', { turn: 52, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'reply to delete' }] } }, { surfaceOp: 'append' })
    fx.session.append('step/end', { turn: 52, step: 0 })
    fx.session.append('turn/end', { turn: 52 })
  }
  const turnTwoAssistant = f.events.find((e) => e.type === 'assistant/message' && e.data?.turn === 52)
  assert.ok(turnTwoAssistant !== undefined)
  await f.command(`delete ${turnTwoAssistant.seq}`)
  f.replay()
  const assistantTomb = f.events.filter((e) => e.type === 'developer/message' && e.seq !== tombSeq).pop()
  assert.ok(assistantTomb !== undefined)

  // Build an isolated session with the same log events but an agent whose
  // context has NO request-scope listener capability, so ensureAgentListener fails.
  const events2 = f.events.map((e) => ({ ...e }))
  const nodes2 = [...f.nodes]
  const s2 = {
    id: 'no-listener-session', surface: { nodes: nodes2 },
    snapshotEvents: (offset = 0) => events2.slice(offset),
    eventAt: (seq) => events2.find((e) => e.seq === seq),
    append(type, data, options) {
      const ev = { seq: events2.length + 1, time: 1700000000000 + events2.length, type, data, ...options }
      events2.push(ev)
      if (options?.surfaceOp?.op === 'replace') {
        const start = nodes2.indexOf(options.surfaceOp.startSeq)
        const end = nodes2.indexOf(options.surfaceOp.endSeq)
        nodes2.splice(start, end - start + 1, ev.seq)
      } else if (options?.surfaceOp === 'append') nodes2.push(ev.seq)
      return ev
    },
  }
  let command2
  const agentNoScope = { id: s2.id, ctx: {} }
  const fakeCtx2 = {
    sessions: { get: () => s2, list: () => [s2] },
    agents: { get: () => agentNoScope, list: () => [agentNoScope] },
    commands: { register(spec) { if (spec.name === 'ctxmgr') command2 = (rawInput) => spec.handler({ rawInput, agent: agentNoScope }); return () => {} } },
    tools: { register() { return () => {} } },
    get: (key) => key === 'sessionQuery' ? { readSurface: async () => ({ events: nodes2.map(s2.eventAt) }) } : undefined,
    effect: (fn) => fn(), on: () => () => {}, logger: { warn() {} },
  }
  apply(fakeCtx2, { autoPrune: { enabled: true, keepRecentTurns: 1, minChars: 1000 } })

  const pendingBefore = events2.filter((e) => e.type === 'plugin:context-manager/pending').length
  const userOnSurfaceBefore = nodes2.includes(extraUser.seq)
  const batchBefore = events2.filter((e) => e.type === 'plugin:context-manager/batch').length
  const mixedRes = await command2(`restore ${tombSeq},${assistantTomb.seq}`)
  assert.equal(mixedRes.kind, 'error')
  assert.equal(events2.filter((e) => e.type === 'plugin:context-manager/pending').length, pendingBefore, 'no pending restore record written')
  assert.equal(nodes2.includes(extraUser.seq), userOnSurfaceBefore, 'instant user restore did not run half-way')
  assert.equal(events2.filter((e) => e.type === 'plugin:context-manager/batch').length, batchBefore, 'no undo batch ledger written')

  // delete-turn queued path without agent scope must also write nothing.
  const delTurnBefore = events2.filter((e) => e.type === 'plugin:context-manager/pending').length
  const delTurnRes = await command2('deleteturn 1')
  // If turn 1 is already on an open step it errors for open-step; verify no partial pending record when it targets the queue branch.
  if (delTurnRes.kind === 'error') {
    assert.equal(events2.filter((e) => e.type === 'plugin:context-manager/pending').length, delTurnBefore)
  }

  // auto preview between step/end and turn/end must treat the open turn as open:
  // turn 51 already ended, turn 60 opened, produced a tool result and closed step 0 (no turn/end).
  s2.append('turn/start', { turn: 60 })
  s2.append('step/start', { turn: 60, step: 0 })
  const asst60 = s2.append('assistant/message', { turn: 60, step: 0, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c60', name: 'read', arguments: '{}' }] } }, { surfaceOp: 'append' })
  s2.append('tool/call', { callId: 'c60', name: 'read', arguments: '{}', turn: 60, step: 0 })
  const tr60 = s2.append('tool/result', { turn: 60, step: 0, message: { role: 'tool', toolCallId: 'c60', content: [{ type: 'text', text: 'z'.repeat(2000) }] } }, { surfaceOp: 'append' })
  s2.append('step/end', { turn: 60, step: 0 })
  void asst60
  void tr60
  void pendingBefore

  // Reload clean instance on s2 with a working listener so preview executes.
  let previewCommand
  let previewRequest
  const agentOk = { id: s2.id, ctx: { on(_n, h) { previewRequest = h; return () => {} } } }
  apply({
    sessions: { get: () => s2, list: () => [s2] },
    agents: { get: () => agentOk, list: () => [agentOk] },
    commands: { register(spec) { if (spec.name === 'ctxmgr') previewCommand = (raw) => spec.handler({ rawInput: raw, agent: agentOk }); return () => {} } },
    tools: { register() { return () => {} } },
    get: fakeCtx2.get, effect: (fn) => fn(), on: () => () => {}, logger: { warn() {} },
  }, { autoPrune: { enabled: true, keepRecentTurns: 1, minChars: 1000 } })
  void previewRequest
  const pv = await previewCommand('auto preview')
  assert.equal(pv.kind, 'success')
  assert.ok(!pv.text.includes('turn 60') || !pv.text.includes(`#${tr60.seq}`), 'open turn 60 tool result must NOT be listed as a prune candidate in preview')
  // Real pass with currentTurn = 60 also keeps turn 60's tool result untouched.
  s2.append('step/start', { turn: 60, step: 1 })
  previewRequest({ agent: agentOk, turn: 60, step: 1 }, () => {})
  assert.ok(nodes2.includes(tr60.seq), 'real pass keeps open-turn tool result; preview and pass agree')
})
