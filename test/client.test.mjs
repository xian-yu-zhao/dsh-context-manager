import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Smoke test for the client half of the two-phase recall cards.
//
// The client bundle is a classic script loaded by the Host module loader, so
// the test compiles it in a vm sandbox, captures the factory, and runs the
// plugin against a fake React and a fake context. That pins the wiring the
// transcript cannot survive without: the single Definition shape (one claim per
// tombstone, eight view-node fields), the keyed slot registration, and the
// card component's disabled/label/error states.

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const RECALL_NODE_KIND = 'context-manager-recall'

// ---------------------------------------------------------------- fake React

/** Minimal hook host: one component instance at a time, re-rendered on setState. */
function createReactStub() {
  let state = []
  let index = 0
  let rerender = null
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useCallback(fn) { return fn },
    useEffect() { /* the cards under test run no effect */ },
    useMemo(fn) { return fn() },
    useRef(value) { return { current: value } },
    useState(initial) {
      const slot = index
      index += 1
      if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial
      return [state[slot], (next) => {
        state[slot] = typeof next === 'function' ? next(state[slot]) : next
        rerender?.()
      }]
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const render = (Component, props) => {
    state = []
    index = 0
    let tree
    rerender = () => {
      index = 0
      tree = Component(props)
    }
    rerender()
    return { get: () => tree }
  }
  return { React, render }
}

const findAll = (node, predicate, found = []) => {
  if (node === null || typeof node !== 'object') return found
  // React flattens child arrays; the stub keeps them nested, so walk them too.
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, found)
  }
  return found
}

const textOf = (node) => {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!Array.isArray(node.children)) return ''
  return node.children.map(textOf).join('')
}

// ---------------------------------------------------------------- fixtures

const text = (chars) => [{ type: 'text', text: 'x'.repeat(chars) }]
const ev = (seq, type, turn, data, extra = {}) => ({
  seq, type, time: 1700000000000 + seq, data: { turn, step: 0, ...data }, surfaceOp: 'append', ...extra,
})
const userEvent = (seq) => ev(seq, 'user/message', 0, {
  id: `u${seq}`, role: 'user', content: text(40), source: { kind: 'user' },
})
/** An invisible replacement node: empty content, replace op, named targets. */
const tombstoneEvent = (seq, targets, source = { kind: 'context-manager' }) => ev(
  seq,
  'developer/message',
  0,
  { message: { id: `tomb-${seq}`, role: 'developer', content: [], source } },
  { surfaceOp: { op: 'replace', startSeq: targets[0], endSeq: targets[targets.length - 1] }, sourceEventSeqs: [...targets] },
)
const assistantCopy = (seq, tombstoneSeq) => ev(seq, 'assistant/message', 0, {
  message: { id: `restored-assistant-${tombstoneSeq}-copy`, role: 'assistant', content: text(40), source: {} },
})
/** A durable queue record: plugin records carry no surfaceOp and no turn/step. */
const pendingRecord = (seq, op, targetSeq, batchId = undefined) => ({
  seq,
  type: 'plugin:context-manager/pending',
  time: 1700000000000 + seq,
  data: { op, targetSeq, ...(batchId === undefined ? {} : { batchId }) },
  ignorable: true,
})
const entry = (event) => ({ type: 'event', event })

// ---------------------------------------------------------------- harness

const tick = () => new Promise((resolve) => setImmediate(resolve))

// Objects crossing the vm boundary carry the sandbox realm's prototypes, which
// strict deep equality rejects; plain() re-materializes them in this realm.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

/**
 * Compile client.js in a sandbox and apply the plugin to a fake context.
 *
 * The fake transcript-hide child runs immediately: its effect registers a
 * Definition through the fake uiConversation, and `tick()` lets the queued
 * microtask flush it, exactly like the Host's window publish.
 */
async function loadClient(events, options = {}) {
  const react = createReactStub()
  const registrations = []
  const definitions = []
  const commandCalls = []
  let config
  let currentDefinition
  const sessionId = options.sessionId ?? 'session-1'
  const windowState = { entries: events.map(entry) }
  const binding = {
    eventSource: {
      getSnapshot: () => ({ entries: windowState.entries, revision: 1, change: undefined }),
      subscribe: () => () => {},
    },
  }
  const uiSessionSource = {
    getSnapshot: () => ({ key: sessionId }),
    subscribe: () => () => {},
  }
  const commands = {
    async execute(...args) {
      commandCalls.push(args)
      return { ok: true, value: { result: { kind: 'success', text: 'queued' } } }
    },
  }

  const sandbox = {
    window: { __ModuleLoader__: { load(value) { config = value } } },
    console,
    queueMicrotask,
    AbortController,
    setTimeout,
    clearTimeout,
  }
  vm.runInContext(clientSource, vm.createContext(sandbox), { filename: 'client.js' })
  assert.equal(typeof config?.factory, 'function', 'client.js must register one factory')
  const plugin = config.factory((specifier) => {
    if (specifier === 'react') return react.React
    throw new Error(`unexpected require: ${specifier}`)
  })

  const translate = (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`)
  const context = {
    effect(fn) { fn() },
    locale: { register() { /* dictionaries are irrelevant here */ }, bind: () => translate, getLocale: () => ({ active: 'zh' }) },
    slots: {
      inject(_name, callback) { callback() },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    remote: { commands },
    sessions: { binding: () => binding, list: { subscribe: () => () => {} } },
    uiConversation: {
      events: {
        register(definition) {
          definitions.push(definition)
          currentDefinition = definition
          return () => {}
        },
      },
    },
    uiSession: { adapter: { current: uiSessionSource } },
    logger: { warn() { /* keep the smoke test quiet */ } },
    plugin(child) {
      child.apply({
        effect(fn) { fn() },
        logger: context.logger,
        sessions: context.sessions,
        uiConversation: context.uiConversation,
        uiSession: context.uiSession,
      })
    },
  }
  plugin.apply(context)
  await tick()

  return {
    plugin,
    registrations,
    definitions,
    commandCalls,
    react,
    get definition() { return currentDefinition },
    chatNode() {
      return registrations.find(({ spec }) => spec.name === 'conversation.chat.node')
    },
  }
}

const location = () => ({ kind: 'turn', turn: 0 })

// ---------------------------------------------------------------- Definition

test('client: a surfaced tombstone renders one recall card node', async () => {
  const user = userEvent(1)
  const tomb = tombstoneEvent(2, [1])
  const loaded = await loadClient([user, tomb])
  const definition = loaded.definition
  assert.ok(definition !== undefined, 'a window with a tombstone must register a Definition')

  const where = location()
  const node = definition.buildViewNode({
    key: 'chat-node-2', id: 'tomb:2', start: { event: tomb, location: where }, matches: [],
  })
  assert.deepEqual(plain(node), {
    key: 'chat-node-2',
    kind: RECALL_NODE_KIND,
    id: 'tomb:2',
    target: 'chat',
    anchorSeq: 2,
    location: where,
    visibility: 'visible',
    groupTree: 'turn',
    data: {
      phase: 'deleted',
      headSeq: 2,
      tombstoneSeqs: [2],
      groupCount: 1,
      totalCount: 1,
      restorable: true,
      restorableSeqs: [2],
      partial: false,
      pendingRestore: false,
    },
  })

  // The tombstone is claimed exactly once, under its own id prefix.
  assert.deepEqual(plain(definition.match(tomb)), { id: 'tomb:2', role: 'start', exclusive: true })
  // The shadowed original row stays hidden with its business identity, and it
  // never produces a card node.
  assert.deepEqual(plain(definition.match(user)), { id: 'u1', role: 'start', exclusive: true })
  assert.equal(definition.buildViewNode({
    key: 'chat-node-1', id: 'u1', start: { event: user, location: where }, matches: [],
  }), null)
})

/** A tombstone carrying the batch id its delete/clean command wrote. */
const batchedTombstone = (seq, targets, batchId) => tombstoneEvent(
  seq,
  targets,
  { kind: 'context-manager', batchId },
)

test('client: one batch folds into one recall card anchored at its head', async () => {
  const first = userEvent(1)
  const second = userEvent(2)
  const head = batchedTombstone(4, [1], 'batch-a')
  const tail = batchedTombstone(6, [2], 'batch-a')
  const loaded = await loadClient([first, second, head, tail])
  const definition = loaded.definition
  assert.ok(definition !== undefined, 'a folded batch must register one Definition')

  // Every tombstone of the batch is claimed (a claimed event renders no stray
  // developer row), but only the group head carries a card.
  assert.deepEqual(plain(definition.match(head)), { id: 'tomb:4', role: 'start', exclusive: true })
  assert.deepEqual(plain(definition.match(tail)), { id: 'tomb:6', role: 'start', exclusive: true })
  assert.equal(definition.buildViewNode({
    key: 'chat-node-6', id: 'tomb:6', start: { event: tail, location: location() }, matches: [],
  }), null)

  const where = location()
  const node = definition.buildViewNode({
    key: 'chat-node-4', id: 'tomb:4', start: { event: head, location: where }, matches: [],
  })
  assert.deepEqual(plain(node), {
    key: 'chat-node-4',
    kind: RECALL_NODE_KIND,
    id: 'tomb:4',
    target: 'chat',
    anchorSeq: 4,
    location: where,
    visibility: 'visible',
    groupTree: 'turn',
    data: {
      phase: 'deleted',
      headSeq: 4,
      tombstoneSeqs: [4, 6],
      groupCount: 2,
      totalCount: 2,
      restorable: true,
      restorableSeqs: [4, 6],
      partial: false,
      pendingRestore: false,
      batchId: 'batch-a',
    },
  })
})

test('client: an assistant restore copy releases the card', async () => {
  const user = userEvent(1)
  const tomb = tombstoneEvent(2, [1])
  const copy = assistantCopy(3, 2)
  const loaded = await loadClient([user, tomb, copy])
  const definition = loaded.definition
  assert.ok(definition !== undefined, 'the hidden set keeps the Definition registered')
  assert.equal(definition.buildViewNode({
    key: 'chat-node-2', id: 'tomb:2', start: { event: tomb, location: location() }, matches: [],
  }), null)
})

test('client: a queued batch renders one pending card at its group head', async () => {
  const user = userEvent(1)
  const head = pendingRecord(5, 'delete', 1, 'batch-a')
  const second = pendingRecord(6, 'delete', 2, 'batch-a')
  const loaded = await loadClient([user, head, second])
  const definition = loaded.definition
  assert.ok(definition !== undefined, 'a queued record must register a Definition even without a tombstone')

  assert.deepEqual(plain(definition.match(head)), { id: 'pending:5', role: 'start', exclusive: true })
  assert.equal(definition.match(second), null, 'only the group head claims a card')

  const where = { kind: 'unresolved' }
  const node = definition.buildViewNode({
    key: 'chat-node-5', id: 'pending:5', start: { event: head, location: where }, matches: [],
  })
  assert.deepEqual(plain(node), {
    key: 'chat-node-5',
    kind: RECALL_NODE_KIND,
    id: 'pending:5',
    target: 'chat',
    anchorSeq: 5,
    location: where,
    visibility: 'visible',
    groupTree: 'turn',
    data: { phase: 'pending', op: 'delete', recordSeq: 5, targetSeqs: [1, 2], count: 2, batchId: 'batch-a' },
  })
})

test('client: a queued restore flags the tombstone card', async () => {
  const user = userEvent(1)
  const tomb = tombstoneEvent(2, [1], { kind: 'context-manager', batchId: 'batch-del' })
  const restoreRecord = pendingRecord(4, 'restore', 2, 'batch-restore')
  const loaded = await loadClient([user, tomb, restoreRecord])
  const definition = loaded.definition
  assert.ok(definition !== undefined)

  const tombNode = definition.buildViewNode({
    key: 'chat-node-2', id: 'tomb:2', start: { event: tomb, location: location() }, matches: [],
  })
  assert.equal(tombNode.data.phase, 'deleted')
  assert.equal(tombNode.data.pendingRestore, true)

  const pendingNode = definition.buildViewNode({
    key: 'chat-node-4', id: 'pending:4', start: { event: restoreRecord, location: location() }, matches: [],
  })
  assert.equal(pendingNode.data.phase, 'pending')
  assert.equal(pendingNode.data.op, 'restore')
})

test('client: a mid-replay batch prefers the queued card', async () => {
  const user = userEvent(1)
  const tomb = tombstoneEvent(2, [1], { kind: 'context-manager', batchId: 'batch-a' })
  const queued = pendingRecord(5, 'delete', 1, 'batch-a')
  const loaded = await loadClient([user, tomb, queued])
  const definition = loaded.definition
  assert.ok(definition !== undefined)

  // The tombstone already landed but its queue record is not acknowledged yet:
  // one action must not render as two cards.
  assert.equal(definition.buildViewNode({
    key: 'chat-node-2', id: 'tomb:2', start: { event: tomb, location: location() }, matches: [],
  }), null)
  const pendingNode = definition.buildViewNode({
    key: 'chat-node-5', id: 'pending:5', start: { event: queued, location: location() }, matches: [],
  })
  assert.equal(pendingNode.data.phase, 'pending')
})

test('client: match tolerates malformed events without throwing', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const definition = loaded.definition
  assert.ok(definition !== undefined)
  for (const value of [null, undefined, {}, { seq: 9 }, { type: 'unknown', seq: 9 }]) {
    let claim
    assert.doesNotThrow(() => { claim = definition.match(value) })
    assert.equal(claim, null)
  }
  // A queued record that is not a folded group head is claimed by nobody.
  const queued = pendingRecord(7, 'delete', 1, 'batch-b')
  assert.equal(definition.match(queued), null)
})

// ---------------------------------------------------------------- wiring

test('client: the chat node slot registers the recall renderer', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])], { sessionId: 'session-42' })
  const registration = loaded.chatNode()
  assert.ok(registration !== undefined, 'the parent apply must inject conversation.chat.node')
  assert.equal(registration.spec.key, RECALL_NODE_KIND)
  assert.equal(registration.spec.locale, 'context-manager')
  assert.equal(typeof registration.component, 'function')

  const injected = registration.spec.inject('session-42')
  assert.equal(typeof injected.recall.restore, 'function')

  // One click restores a whole folded batch: the injected restore takes the
  // seqs as an array and hands the Host the comma list its command accepts.
  const execution = await injected.recall.restore([42, 43])
  assert.equal(execution.result.kind, 'success')
  // A single seq and an already joined string keep working.
  await injected.recall.restore(44)
  await injected.recall.restore('45,46')
  assert.equal(loaded.commandCalls.length, 3)
  assert.deepEqual(
    loaded.commandCalls.map((call) => call[1]),
    ['/ctxmgr restore 42,43', '/ctxmgr restore 44', '/ctxmgr restore 45,46'],
  )
  const [sessionId, , args, signal] = loaded.commandCalls[0]
  assert.equal(sessionId, 'session-42')
  assert.deepEqual(plain(args), [])
  assert.equal(typeof signal, 'object')
})

// ---------------------------------------------------------------- component

const deletedCard = (overrides = {}) => ({
  phase: 'deleted',
  headSeq: 42,
  tombstoneSeqs: [42],
  groupCount: 1,
  totalCount: 1,
  restorable: true,
  restorableSeqs: [42],
  partial: false,
  pendingRestore: false,
  ...overrides,
})

const successRecall = () => ({ result: { kind: 'success', text: 'queued' } })

/** Card props: the translate stub renders its params so the copy is observable. */
const cardProps = (data, recall = { restore: async () => successRecall() }) => ({
  node: { data },
  t: (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`),
  recall,
})

const byClass = (tree, className) => findAll(tree, (node) => node.props?.className === className)
const buttonsByClass = (tree, className) => findAll(
  tree,
  (node) => node.type === 'button' && node.props?.className === className,
)

test('client: the batch card collapses to one row and expands on demand', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const { component } = loaded.chatNode()
  const data = deletedCard({
    tombstoneSeqs: [42, 43],
    groupCount: 2,
    totalCount: 5,
    restorableSeqs: [42, 43],
    batchId: 'batch-abcdef12',
  })
  const view = loaded.react.render(component, cardProps(data))
  const tree = view.get()

  // Collapsed by default: one row for the whole batch, no detail block.
  assert.equal(byClass(tree, 'dshmm-recall').length, 1, 'one card for the whole batch')
  assert.equal(byClass(tree, 'dshmm-recallDetail').length, 0)
  const title = textOf(byClass(tree, 'dshmm-recallTitle')[0])
  assert.ok(title.includes('↩'))
  assert.ok(title.includes('recallTitle{"count":5}'), 'the row counts every removed message')
  assert.ok(title.includes('recallGroups{"count":2}'), 'a multi-tombstone batch also counts its spots')
  assert.equal(tree.props['data-recall-seq'], 42, 'the card is anchored at the batch head')
  assert.equal(tree.props['data-expanded'], 'false')

  // Expanding reveals the batch id (shortened) and one row per tombstone.
  const toggle = buttonsByClass(tree, 'dshmm-recallToggle')
  assert.equal(toggle.length, 1)
  assert.equal(toggle[0].props['aria-expanded'], 'false')
  toggle[0].props.onClick()
  const expanded = view.get()
  assert.equal(expanded.props['data-expanded'], 'true')
  assert.equal(byClass(expanded, 'dshmm-recallDetail').length, 1)
  assert.equal(textOf(byClass(expanded, 'dshmm-recallDetailHead')[0]), 'batchLabel{"id":"batch-ab"}')
  const rows = byClass(expanded, 'dshmm-recallDetailRow')
  assert.equal(rows.length, 2)
  assert.equal(textOf(rows[0]), '#42 · recallRestore')
  assert.equal(textOf(rows[1]), '#43 · recallRestore')

  // Collapsing hides the detail again.
  buttonsByClass(view.get(), 'dshmm-recallToggle')[0].props.onClick()
  assert.equal(byClass(view.get(), 'dshmm-recallDetail').length, 0)
  assert.equal(view.get().props['data-expanded'], 'false')
})

test('client: the deleted card restores the whole batch and then stays queued', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const { component } = loaded.chatNode()
  const restoreCalls = []
  const data = deletedCard({ tombstoneSeqs: [42, 43], groupCount: 2, totalCount: 3, restorableSeqs: [42, 43] })
  const props = cardProps(data, {
    restore: async (seqs) => { restoreCalls.push(seqs); return successRecall() },
  })

  const view = loaded.react.render(component, props)
  const before = buttonsByClass(view.get(), 'dshmm-restore')
  assert.equal(before.length, 1)
  assert.equal(before[0].props.disabled, false)
  assert.equal(textOf(before[0]), 'recallRestore')

  await before[0].props.onClick()
  assert.deepEqual(restoreCalls, [[42, 43]], 'the whole restorable batch is queued in one call')
  const after = buttonsByClass(view.get(), 'dshmm-restore')
  assert.equal(after[0].props.disabled, true, 'a queued restore disables the button instead of hiding the card')
  assert.equal(textOf(after[0]), 'recallQueued')
})

test('client: a partial batch queues only what can be restored', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const { component } = loaded.chatNode()
  const restoreCalls = []
  const data = deletedCard({ tombstoneSeqs: [42, 43], groupCount: 2, totalCount: 2, restorableSeqs: [42], partial: true })
  const view = loaded.react.render(component, cardProps(data, {
    restore: async (seqs) => { restoreCalls.push(seqs); return successRecall() },
  }))

  const meta = byClass(view.get(), 'dshmm-recallMeta')
  assert.equal(meta.length, 1)
  assert.equal(textOf(meta[0]), 'recallPartial{"done":1,"total":2}')
  await buttonsByClass(view.get(), 'dshmm-restore')[0].props.onClick()
  assert.deepEqual(restoreCalls, [[42]], 'a refused tombstone is left out so the batch cannot fail')
})

test('client: the card disables restore when it cannot run', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const { component } = loaded.chatNode()
  const cases = [
    { card: { restorable: false, restorableSeqs: [], reason: 'tool' }, label: 'recallUnrestorable' },
    { card: { pendingRestore: true }, label: 'recallQueued' },
  ]
  for (const { card, label } of cases) {
    const view = loaded.react.render(component, cardProps(deletedCard(card)))
    const buttons = buttonsByClass(view.get(), 'dshmm-restore')
    assert.equal(buttons.length, 1)
    assert.equal(buttons[0].props.disabled, true)
    assert.equal(textOf(buttons[0]), label)
  }
})

test('client: a failed restore shows the host result text in place', async () => {
  const loaded = await loadClient([userEvent(1), tombstoneEvent(2, [1])])
  const { component } = loaded.chatNode()

  // Host-level refusal: the command result carries kind:'error' and the text.
  const refused = cardProps(deletedCard(), { restore: async () => ({ result: { kind: 'error', text: 'restore rejected' } }) })
  const view = loaded.react.render(component, refused)
  await buttonsByClass(view.get(), 'dshmm-restore')[0].props.onClick()
  assert.ok(textOf(view.get()).includes('restore rejected'))
  assert.equal(buttonsByClass(view.get(), 'dshmm-restore')[0].props.disabled, false)

  // Transport-level failure: the thrown message is the fallback.
  const thrown = cardProps(deletedCard(), { restore: async () => { throw new Error('remote unavailable') } })
  const thrownView = loaded.react.render(component, thrown)
  await buttonsByClass(thrownView.get(), 'dshmm-restore')[0].props.onClick()
  assert.ok(textOf(thrownView.get()).includes('remote unavailable'))
})

test('client: the pending card is read-only', async () => {
  const loaded = await loadClient([userEvent(1), pendingRecord(5, 'delete', 1, 'batch-a')])
  const { component } = loaded.chatNode()
  const view = loaded.react.render(component, {
    node: { data: { phase: 'pending', op: 'delete', recordSeq: 5, targetSeqs: [1], count: 1, batchId: 'batch-a' } },
    t: (key) => key,
    recall: { restore: async () => ({}) },
  })
  assert.deepEqual(findAll(view.get(), (node) => node.type === 'button'), [])
  assert.ok(textOf(view.get()).includes('recallPending'))
})