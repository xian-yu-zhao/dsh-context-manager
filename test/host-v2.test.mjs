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
  return { session, events, nodes, user, owner, large, other, command, replay, hooks }
}

test('host clean previews whole groups, rejects stale previews and respects replay-time locks', { skip: !apply }, async () => {
  const f = fixture()
  const request = 'clean 100 --protect 0 --strategy space'
  const idOf = (r) => r.text.match(/^plan:([a-f0-9]{32})$/m)?.[1]
  const initialEvents = f.events.length
  assert.equal(idOf(await f.command('clean 100 --protect 1 --dry-run')), undefined)
  const id = idOf(await f.command(`${request} --dry-run`))
  assert.ok(id)
  assert.equal(f.events.length, initialEvents, 'previews do not append events')
  await f.command(`pin ${f.other.seq}`)
  assert.equal((await f.command(`${request} --expect ${id}`)).kind, 'error')
  assert.equal((await f.command(`delete ${f.large.seq}`)).kind, 'error')
  await f.command(`unpin ${f.other.seq}`)
  assert.equal((await f.command(`${request} --expect ${id}`)).kind, 'success')
  assert.equal(f.events.filter((e) => e.type.endsWith('/pending')).length, 1)
  await f.command(`pin ${f.other.seq}`)
  f.replay()
  assert.ok(f.nodes.includes(f.user.seq) && f.nodes.includes(f.large.seq), 'queued clean cannot bypass a later lock')
})

test('host lightweight replacements leave siblings alone and undo in place', { skip: !apply }, async () => {
  const f = fixture()
  assert.equal((await f.command(`lighten ${f.large.seq} edges`)).kind, 'success')
  assert.ok(f.nodes.includes(f.large.seq), 'idle rewrite is queued')
  f.replay()
  const meta = f.events.find((e) => e.type === 'plugin:context-manager/auto')?.data
  assert.equal(meta?.mode, 'edges')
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
