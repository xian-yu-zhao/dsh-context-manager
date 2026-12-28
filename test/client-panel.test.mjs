import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Behaviour tests for the 2.0 Web panel (client.js).
//
// The dialog is a real React component, so this file carries a tiny hook host
// (useState/useMemo/useCallback/useRef/useEffect/useSyncExternalStore). It
// mounts the registered `shell.overlay` component, drills into the dialog it
// returns, and drives the actual buttons/inputs against a fake
// `remote.commands.execute`. Assertions stay on user-visible text, disabled
// states and the exact slash command lines sent to the Host.

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const tick = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setImmediate(resolve))
}

// ---------------------------------------------------------------- tree helpers

function findAll(node, predicate, found = []) {
  if (node === null || typeof node !== 'object') return found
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

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!Array.isArray(node.children)) return ''
  return node.children.map(textOf).join('')
}

const classList = (node) => (typeof node.props?.className === 'string' ? node.props.className.split(/\s+/) : [])
const byClass = (tree, name) => findAll(tree, (node) => classList(node).includes(name))
const byAction = (tree, action) => findAll(tree, (node) => node.type === 'button' && node.props?.['data-action'] === action)
const byField = (tree, field) => findAll(tree, (node) => node.props?.['data-field'] === field)

/** Rows of the "current messages" list (not turns, not deleted/pending rows). */
const currentRows = (tree) => findAll(tree, (node) => {
  const classes = classList(node)
  return classes.includes('dshmm-row') && !classes.includes('dshmm-deletedRow')
    && !String(node.props?.key ?? '').startsWith('turn-')
})
const rowAction = (row, action) => findAll(row, (node) => node.type === 'button' && node.props?.['data-action'] === action)[0]
const rowCheckbox = (row) => findAll(row, (node) => node.type === 'input' && node.props?.type === 'checkbox')[0]

const section = (tree, titleKey) => findAll(
  tree,
  (node) => classList(node).includes('dshmm-section') && textOf(node).includes(titleKey),
)[0]
const sectionCheckbox = (tree, titleKey) => findAll(
  section(tree, titleKey),
  (node) => node.type === 'input' && node.props?.type === 'checkbox',
)[0]
const sectionToggle = (tree, titleKey) => findAll(
  section(tree, titleKey),
  (node) => node.type === 'button' && classList(node).includes('dshmm-sectionToggle'),
)[0]

const change = (node, value) => node.props.onChange({ target: { value } })
const check = (node, checked) => node.props.onChange({ target: { checked } })

function expandCurrent(view) {
  sectionToggle(view.get(), 'currentSection').props.onClick()
}

// ---------------------------------------------------------------- hook host

function createReactHarness() {
  let hooks = []
  let index = 0
  let current = { component: null, props: null }
  let tree = null
  let pendingEffects = []
  let rendering = false
  let dirty = false

  const sameDeps = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, at) => Object.is(value, right[at]))

  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      const normalized = []
      const push = (child) => {
        if (Array.isArray(child)) {
          for (const item of child) push(item)
          return
        }
        normalized.push(child)
      }
      for (const child of children) push(child)
      return { type, props: props ?? {}, children: normalized }
    },
    useState(initial) {
      const slot = index++
      if (!(slot in hooks)) hooks[slot] = { state: typeof initial === 'function' ? initial() : initial }
      const setState = (next) => {
        const previous = hooks[slot].state
        const value = typeof next === 'function' ? next(previous) : next
        if (Object.is(value, previous)) return
        hooks[slot].state = value
        render()
      }
      return [hooks[slot].state, setState]
    },
    useRef(initial) {
      const slot = index++
      if (!(slot in hooks)) hooks[slot] = { ref: { current: initial } }
      return hooks[slot].ref
    },
    useMemo(factory, deps) {
      const slot = index++
      const previous = hooks[slot]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.value
      const value = factory()
      hooks[slot] = { value, deps }
      return value
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(effect, deps) {
      const slot = index++
      const previous = hooks[slot]
      if (previous !== undefined && sameDeps(previous.deps, deps)) return
      if (previous?.cleanup !== undefined) {
        try { previous.cleanup() } catch (_error) { /* ignore a failing cleanup */ }
      }
      const hook = { deps, effect, cleanup: undefined }
      hooks[slot] = hook
      pendingEffects.push(hook)
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      index += 1
      return getSnapshot()
    },
  }

  const render = () => {
    if (rendering) {
      dirty = true
      return
    }
    rendering = true
    try {
      let guard = 0
      do {
        dirty = false
        index = 0
        pendingEffects = []
        tree = current.component(current.props)
        const effects = pendingEffects
        pendingEffects = []
        for (const hook of effects) {
          const cleanup = hook.effect()
          if (typeof cleanup === 'function') hook.cleanup = cleanup
        }
        guard += 1
        if (guard > 100) throw new Error('the hook host did not settle')
      } while (dirty)
      return tree
    } finally {
      rendering = false
    }
  }

  const mount = (component, props) => {
    hooks = []
    index = 0
    pendingEffects = []
    current = { component, props }
    render()
    return { get: () => tree, rerender: () => render() }
  }

  const mountDialog = (overlay, props) => {
    const outer = mount(overlay, props)
    const dialog = findAll(outer.get(), (node) => typeof node.type === 'function')[0]
    assert.ok(dialog !== undefined, 'the shell.overlay component must render the dialog')
    return mount(dialog.type, dialog.props)
  }

  return { React, mountDialog }
}

// ---------------------------------------------------------------- harness

const foldPinsFromWindow = (windowState) => {
  const pinned = new Set()
  for (const entry of windowState.entries) {
    const event = entry?.event
    if (event?.type !== 'plugin:context-manager/pin') continue
    const data = event.data
    if (data === null || typeof data !== 'object' || typeof data.pinned !== 'boolean' || !Array.isArray(data.seqs)) continue
    for (const seq of data.seqs) {
      if (data.pinned) pinned.add(seq)
      else pinned.delete(seq)
    }
  }
  return [...pinned].sort((a, b) => a - b)
}

/** Reply with an explicit result object as-is (including undefined) instead of a default. */
const RAW_RESULT = (result) => ({ __rawResult: true, result })

/**
 * Compile client.js, apply it to a fake context, open the overlay for the
 * session and mount the dialog. `options.respond(line, ctx)` may return a
 * command result; undefined falls back to a generic success for the two
 * read-only commands the dialog issues on open (ui-status / pins).
 */
async function openPanel(events, options = {}) {
  const react = createReactHarness()
  const registrations = []
  const commandCalls = []
  let config
  const sessionId = options.sessionId ?? 'session-1'
  const windowState = { entries: events.map((event) => ({ type: 'event', event })) }
  const binding = {
    eventSource: {
      getSnapshot: () => ({ entries: windowState.entries, revision: 1, change: undefined, hasMore: options.hasMore === true }),
      subscribe: () => () => {},
    },
  }
  const translate = (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`)
  const commands = {
    async execute(...args) {
      commandCalls.push(args)
      const line = args[1]
      let result
      let provided = false
      if (typeof options.respond === 'function') {
        const response = await options.respond(line, { windowState, commandCalls, tick })
        if (response !== undefined) {
          provided = true
          result = response !== null && typeof response === 'object' && response.__rawResult === true
            ? response.result
            : response
        }
      }
      if (!provided) {
        if (line === '/ctxmgr ui-status') result = { kind: 'success', text: JSON.stringify({
          sessionId, auto: { effective: 'on', visible: { keepRecentTurns: 1, minChars: 1000 } }, undo: { manual: [] },
        }) }
        else if (line === '/ctxmgr pins') result = { kind: 'success', text: `pins:${foldPinsFromWindow(windowState).join(',')}` }
        else result = { kind: 'success', text: '' }
      }
      return { ok: true, value: { result } }
    },
  }
  const document = {
    addEventListener() { /* the Escape listener is not exercised here */ },
    removeEventListener() { /* no-op */ },
  }
  const httpCalls = []
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { config = value } } },
    console,
    queueMicrotask,
    AbortController,
    setTimeout,
    clearTimeout,
    document,
    async fetch(_url, init) {
      const payload = JSON.parse(init.body)
      httpCalls.push(payload)
      commandCalls.push([payload.sessionId, payload.line])
      const line = payload.line
      let result
      let provided = false
      if (typeof options.respond === 'function') {
        const response = await options.respond(line, { windowState, commandCalls, tick })
        if (response !== undefined) {
          provided = true
          result = response !== null && typeof response === 'object' && response.__rawResult === true
            ? response.result
            : response
        }
      }
      if (!provided) {
        if (line === '/ctxmgr ui-status') result = { kind: 'success', data: {
          sessionId, auto: { effective: 'on', visible: { keepRecentTurns: 1, minChars: 1000 } }, undo: { manual: [] },
        } }
        else if (line === '/ctxmgr pins') result = { kind: 'success', seqs: foldPinsFromWindow(windowState), text: `pins:${foldPinsFromWindow(windowState).join(',')}` }
        else result = { kind: 'success', text: '' }
      }
      if (result === undefined) return { status: 200, text: async () => '{"unexpected":true}' }
      const serialized = JSON.stringify(result)
      return { status: 200, text: async () => serialized, json: async () => result }
    },
  }
  vm.runInContext(clientSource, vm.createContext(sandbox), { filename: 'client.js' })
  assert.equal(typeof config?.factory, 'function', 'client.js must register one factory')
  const plugin = config.factory((specifier) => {
    if (specifier === 'react') return react.React
    throw new Error(`unexpected require: ${specifier}`)
  })
  const context = {
    effect(fn) { fn() },
    locale: {
      register() { /* dictionaries are irrelevant here */ },
      bind: () => translate,
      getLocale: () => ({ active: 'zh' }),
    },
    slots: {
      inject(_name, callback) { callback() },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    remote: { commands },
    sessions: { binding: () => binding, list: { subscribe: () => () => {} } },
    uiConversation: { events: { register() { return () => {} } } },
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: sessionId }), subscribe: () => () => {} } } },
    logger: { warn() { /* keep the test quiet */ } },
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
  await tick(1)
  const overlayRegistration = registrations.find(({ spec }) => spec.name === 'shell.overlay')
  assert.ok(overlayRegistration !== undefined, 'the shell.overlay slot must be registered')
  const { manager } = overlayRegistration.spec.inject({ sessionId })
  manager.open(sessionId)
  const view = react.mountDialog(overlayRegistration.component, { manager })
  await tick()
  return {
    view,
    manager,
    windowState,
    commandCalls,
    httpCalls,
    registrations,
    lines: () => commandCalls.map((call) => call[1]),
  }
}

// ---------------------------------------------------------------- fixtures

test('auto settings separates read-only inspection, session switch, and a named restore', async () => {
  let effective = 'on'
  const panel = await openPanel([], { respond(line) {
    if (line === '/ctxmgr ui-status') return { kind: 'success', text: JSON.stringify({
      sessionId: 'session-1', undo: { manual: [] }, auto: {
        effective, visible: { keepRecentTurns: 1, minChars: 1000 },
        recentRestorable: { batchId: 'auto-full-id', count: 2 },
        recent: [{ placeholderSeq: 9, originalTurn: 1, appliedTurn: 3, appliedStep: 1, tool: 'read' },
          { placeholderSeq: 8, originalTurn: 1, appliedTurn: null, appliedStep: null, tool: 'grep' }],
      },
    }) }
    if (line === '/ctxmgr auto preview') return { kind: 'success', text: 'preview-only' }
    if (line === '/ctxmgr auto off') {
      effective = 'off'
      return { kind: 'success', text: 'Off' }
    }
    if (line === '/ctxmgr undo-batch auto-full-id') return { kind: 'success', text: 'Restore queued' }
    return undefined
  } })
  const click = async (action) => {
    await byAction(panel.view.get(), action)[0].props.onClick()
    await tick()
  }
  await click('auto-settings')
  assert.ok(panel.lines().every((line) => line === '/ctxmgr ui-status'))
  assert.match(textOf(panel.view.get()), /autoAppliedAt.*autoAppliedUnknown/)
  await click('auto-preview')
  assert.match(textOf(panel.view.get()), /preview-only/)
  await click('auto-switch')
  assert.ok(panel.lines().includes('/ctxmgr auto off'))
  assert.doesNotMatch(textOf(panel.view.get()), /preview-only/)
  await click('auto-restore')
  assert.deepEqual(panel.lines().filter((line) => line.includes('undo-batch')), ['/ctxmgr undo-batch auto-full-id'])
})

test('auto settings edits session keepRecentTurns via presets, input and reset without touching the global toggle', async () => {
  let effective = 'on'
  let keepRecentTurns = 1
  let defaultKeepRecentTurns = 1
  let turnsOverride = false
  let enabledSource = 'config'
  const respond = (line) => {
    if (line === '/ctxmgr ui-status') return { kind: 'success', text: JSON.stringify({
      sessionId: 'session-1', undo: { manual: [] }, auto: {
        effective, source: enabledSource === 'session' ? 'session' : 'config', enabledSource,
        defaultKeepRecentTurns, turnsOverride, turnsSource: turnsOverride ? 'session' : 'config',
        visible: { keepRecentTurns, minChars: 1000 },
        recentRestorable: { batchId: null, count: 0 }, recent: [],
      },
    }) }
    if (line.startsWith('/ctxmgr auto turns ')) {
      const arg = line.slice('/ctxmgr auto turns '.length)
      if (arg === 'default') { keepRecentTurns = defaultKeepRecentTurns; turnsOverride = false } else {
        keepRecentTurns = Number(arg); turnsOverride = true
      }
      return { kind: 'success', text: `turns -> ${keepRecentTurns}` }
    }
    if (line === '/ctxmgr auto off') { effective = 'off'; enabledSource = 'session'; return { kind: 'success', text: 'off' } }
    if (line === '/ctxmgr auto follow') { enabledSource = 'config'; effective = 'on'; return { kind: 'success', text: 'follow' } }
    return undefined
  }
  const panel = await openPanel([], { respond })
  const click = async (action, filter) => {
    const nodes = byAction(panel.view.get(), action)
    const target = filter === undefined ? nodes[0] : nodes.find(filter)
    assert.ok(target, `button ${action} exists`)
    await target.props.onClick()
    await tick()
  }
  const turnsInput = () => byField(panel.view.get(), 'auto-turns')[0]
  await click('auto-settings')
  assert.equal(turnsInput().props.value, '1')
  assert.equal(turnsInput().props.type, 'number')
  assert.equal(turnsInput().props.min, 0)
  assert.equal(turnsInput().props.max, 50)
  assert.equal(byAction(panel.view.get(), 'auto-turns-reset').length, 0, 'no reset button when following default turns')

  // Preset button writes `auto turns 3` only — never toggles on/off.
  await click('auto-turns-preset', (node) => node.props['data-turns'] === '3')
  assert.ok(panel.lines().includes('/ctxmgr auto turns 3'))
  assert.equal(keepRecentTurns, 3)
  assert.equal(turnsInput().props.value, '3')
  assert.ok(byAction(panel.view.get(), 'auto-turns-reset').length === 1)
  assert.ok(!panel.lines().some((line) => line === '/ctxmgr auto off' || line === '/ctxmgr auto on'))

  // Out-of-range manual input does not send a command, and typing alone never writes.
  const beforeInvalid = panel.lines().length
  change(turnsInput(), '51')
  await tick()
  assert.equal(panel.lines().length, beforeInvalid, 'typing must not immediately write records')
  await click('auto-turns-apply')
  assert.equal(panel.lines().length, beforeInvalid)

  // Valid manual input + apply writes once.
  change(turnsInput(), '0')
  await tick()
  assert.equal(turnsInput().props.value, '0')
  await click('auto-turns-apply')
  assert.ok(panel.lines().includes('/ctxmgr auto turns 0'))
  assert.equal(keepRecentTurns, 0)

  // Reset button restores default turns only.
  defaultKeepRecentTurns = 1
  await click('auto-turns-reset')
  assert.ok(panel.lines().includes('/ctxmgr auto turns default'))
  assert.equal(turnsOverride, false)
  assert.equal(turnsInput().props.value, '1')

  // Enabled override offers `auto-follow` which resets switch only, keeping turn overrides intact.
  await click('auto-switch')
  assert.equal(effective, 'off')
  await click('auto-follow')
  assert.ok(panel.lines().includes('/ctxmgr auto follow'))
  assert.equal(enabledSource, 'config')
})

test('undo this cleanup uses the receipt batch even when a newer hand-made batch exists', async () => {
  const planId = 'a'.repeat(32)
  let applied = false
  const panel = await openPanel([], { respond(line) {
    if (line === '/ctxmgr ui-status') return { kind: 'success', text: JSON.stringify({
      sessionId: 'session-1', auto: { effective: 'on' }, undo: { manual: applied ? [
        { batchId: 'newer-id', op: 'delete', restorableCount: 1 },
        { batchId: 'chosen-id', op: 'clean', restorableCount: 2 },
      ] : [] },
    }) }
    if (line.endsWith('--dry-run')) return { kind: 'success', text: `Preview\nplan:${planId}` }
    if (line.endsWith(`--expect ${planId}`)) {
      applied = true
      return { kind: 'success', text: 'Clean complete\nbatch:chosen-id' }
    }
    if (line === '/ctxmgr undo-batch chosen-id') return { kind: 'success', text: 'Undo queued' }
    return undefined
  } })
  const click = async (action) => {
    await byAction(panel.view.get(), action)[0].props.onClick()
    await tick()
  }
  await click('clean-preview')
  await click('clean-execute')
  assert.match(textOf(panel.view.get()), /Clean complete/)
  assert.doesNotMatch(textOf(panel.view.get()), /batch:chosen-id/)
  await click('undo-this')
  assert.deepEqual(panel.lines().filter((line) => line.includes('undo-batch')), ['/ctxmgr undo-batch chosen-id'])
})

test('opening auto settings ignores a stale status response and never turns it on or off', async () => {
  let resolveOld
  let reads = 0
  const state = (effective) => ({ kind: 'success', text: JSON.stringify({
    sessionId: 'session-1', auto: { effective }, undo: { manual: [] },
  }) })
  const panel = await openPanel([], { respond(line) {
    if (line !== '/ctxmgr ui-status') return undefined
    if (++reads === 1) return new Promise((resolve) => { resolveOld = resolve })
    return state('off')
  } })
  await byAction(panel.view.get(), 'auto-settings')[0].props.onClick()
  await tick()
  resolveOld(state('on'))
  await tick()
  assert.equal(textOf(byAction(panel.view.get(), 'auto-switch')[0]), 'autoEnable')
  assert.deepEqual(panel.lines(), ['/ctxmgr ui-status', '/ctxmgr ui-status'])
})

const textBlock = (text) => [{ type: 'text', text }]
const ev = (seq, type, turn, data, extra = {}) => ({
  seq,
  type,
  time: 1700000000000 + seq,
  data: { turn, step: 0, ...data },
  surfaceOp: 'append',
  ...extra,
})
const userEvent = (seq, turn, text) => ev(seq, 'user/message', turn, {
  id: `u${seq}`,
  role: 'user',
  content: textBlock(text),
  source: { kind: 'user' },
})
const assistantEvent = (seq, turn, text) => ev(seq, 'assistant/message', turn, {
  message: { id: `a${seq}`, role: 'assistant', content: textBlock(text) },
})
const toolCallEvent = (seq, turn, callId, name) => ({
  seq,
  type: 'tool/call',
  time: 1700000000000 + seq,
  data: { turn, step: 0, callId, name, arguments: '{}' },
})
const toolResultEvent = (seq, turn, callId, content, extra = {}) => ev(seq, 'tool/result', turn, {
  message: {
    id: `r${seq}`,
    role: 'tool',
    content: typeof content === 'string' ? textBlock(content) : content,
    toolCallId: callId,
    isError: extra.isError === true,
  },
})
const pinRecord = (seq, seqs, pinned) => ({
  seq,
  type: 'plugin:context-manager/pin',
  time: 1700000000000 + seq,
  data: { seqs, pinned },
})
const autoRecord = (seq, placeholderSeq, originalSeq, extra = {}) => ({
  seq,
  type: 'plugin:context-manager/auto',
  time: 1700000000000 + seq,
  data: {
    placeholderSeq,
    originalSeq,
    callId: 'call-1',
    tool: 'read',
    turn: 1,
    charsBefore: 9000,
    tokensBefore: 2250,
    tokensAfter: 40,
    freedTokens: 2210,
    batchId: 'batch-lighten',
    ...extra,
  },
})
const pendingLightenRecord = (seq, targetSeq, batchId) => ({
  seq,
  type: 'plugin:context-manager/pending',
  time: 1700000000000 + seq,
  data: { op: 'lighten', targetSeq, batchId, mode: 'metadata' },
})
const placeholderText = (tool = 'read', turn = 1) => `[ctxmgr auto-pruned · turn ${turn} · ${tool} · 9000 chars ≈ 2250 tok]`

// ---------------------------------------------------------------- selection

test('panel: select-all covers only visible, selectable rows and hidden picks are surfaced', async () => {
  const events = [
    userEvent(1, 1, 'alpha prompt'),
    assistantEvent(2, 1, 'beta reply'),
    toolResultEvent(3, 1, 'call-gamma', 'gamma tool output'),
    assistantEvent(4, 2, 'delta reply'),
  ]
  const panel = await openPanel(events)
  const view = panel.view
  expandCurrent(view)
  let tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => row.props.key), [1, 2, 3, 4])

  // Select a row that the next filter will hide.
  check(rowCheckbox(currentRows(tree)[2]), true)
  tree = view.get()
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  assert.equal(byClass(tree, 'dshmm-hiddenHint').length, 0)

  change(byField(tree, 'role')[0], 'assistant')
  tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => row.props.key), [2, 4])
  let hint = byClass(tree, 'dshmm-hiddenHint')
  assert.equal(hint.length, 1)
  assert.ok(textOf(hint[0]).includes('hiddenSelected{"count":1}'))
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  // The hidden row is still selected in the model; visible checkboxes stay unchecked.
  assert.deepEqual(currentRows(tree).map((row) => rowCheckbox(row).props.checked), [false, false])
  let selectAll = sectionCheckbox(tree, 'currentSection')
  assert.equal(selectAll.props.checked, false)
  assert.equal(selectAll.props.disabled, false)

  // Select-all picks only the two visible assistant rows, never the hidden tool row.
  check(selectAll, true)
  tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => rowCheckbox(row).props.checked), [true, true])
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":3}')
  assert.ok(textOf(byClass(tree, 'dshmm-hiddenHint')[0]).includes('hiddenSelected{"count":1}'))
  assert.equal(sectionCheckbox(tree, 'currentSection').props.checked, true)
  assert.ok(textOf(section(tree, 'currentSection')).includes('clearSelection'))

  // Clearing via select-all removes only the visible rows; the hidden pick survives.
  selectAll = sectionCheckbox(tree, 'currentSection')
  check(selectAll, true)
  tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => rowCheckbox(row).props.checked), [false, false])
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  assert.ok(textOf(byClass(tree, 'dshmm-hiddenHint')[0]).includes('hiddenSelected{"count":1}'))

  // Select the visible rows again, then clear only the hidden pick.
  check(sectionCheckbox(tree, 'currentSection'), true)
  tree = view.get()
  byAction(tree, 'clear-hidden')[0].props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-hiddenHint').length, 0)
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":2}')
  assert.deepEqual(currentRows(tree).map((row) => rowCheckbox(row).props.checked), [true, true])

  // Search narrows the visible set; the unmatched selected assistant row becomes a hidden pick.
  change(byField(tree, 'search')[0], 'delta')
  tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => row.props.key), [4])
  hint = byClass(tree, 'dshmm-hiddenHint')
  assert.equal(hint.length, 1)
  assert.ok(textOf(hint[0]).includes('hiddenSelected{"count":1}'))
  assert.ok(textOf(tree).includes('filterCount{"shown":1,"total":4}'))
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":2}')

  // Collapsing hides every row and disables select-all; existing picks are reported as hidden.
  sectionToggle(tree, 'currentSection').props.onClick()
  tree = view.get()
  assert.equal(currentRows(tree).length, 0)
  const collapsedCheck = sectionCheckbox(tree, 'currentSection')
  assert.equal(collapsedCheck.props.disabled, true)
  assert.equal(collapsedCheck.props.checked, false)
  assert.ok(textOf(byClass(tree, 'dshmm-hiddenHint')[0]).includes('hiddenSelected{"count":2}'))
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":2}')
})

// ---------------------------------------------------------------- filtering / sorting

test('panel: token sorting, search and tool filter reorder or narrow only the visible list', async () => {
  const events = [
    userEvent(1, 1, 'U'.repeat(800)),
    assistantEvent(2, 1, 'A'.repeat(40)),
    toolCallEvent(3, 1, 'call-r', 'read'),
    toolResultEvent(4, 1, 'call-r', 'R'.repeat(1200)),
    assistantEvent(5, 2, 'B'.repeat(400)),
    toolCallEvent(6, 2, 'call-p', 'pwsh'),
    toolResultEvent(7, 2, 'call-p', 'P'.repeat(80)),
  ]
  const panel = await openPanel(events)
  const view = panel.view
  expandCurrent(view)
  let tree = view.get()
  const order = () => currentRows(view.get()).map((row) => row.props.key)
  assert.deepEqual(order(), [1, 2, 4, 5, 7])

  change(byField(tree, 'sort')[0], 'tokens-desc')
  tree = view.get()
  assert.deepEqual(order(), [4, 1, 5, 7, 2])

  change(byField(tree, 'sort')[0], 'tokens-asc')
  tree = view.get()
  assert.deepEqual(order(), [2, 7, 5, 1, 4])

  // Back to conversation order, then search by tool name.
  change(byField(tree, 'sort')[0], 'conversation')
  change(byField(tree, 'search')[0], 'pwsh')
  tree = view.get()
  assert.deepEqual(order(), [7])
  assert.ok(textOf(currentRows(tree)[0]).includes('toolNameMeta{"name":"pwsh"}'))
  assert.ok(textOf(tree).includes('filterCount{"shown":1,"total":5}'))

  // Search by sequence number and by preview text.
  change(byField(tree, 'search')[0], '#5')
  tree = view.get()
  assert.deepEqual(order(), [5])
  change(byField(tree, 'search')[0], 'rrrr')
  tree = view.get()
  assert.deepEqual(order(), [4])

  // The tool filter lists the real tool names collected from tool/call events.
  change(byField(tree, 'search')[0], '')
  tree = view.get()
  const toolSelect = byField(tree, 'tool')[0]
  const toolOptions = toolSelect.children.filter((child) => child?.type === 'option').map((option) => option.props.value)
  assert.deepEqual(toolOptions, ['all', 'pwsh', 'read'])
  change(toolSelect, 'read')
  tree = view.get()
  assert.deepEqual(order(), [4])
  assert.ok(textOf(tree).includes('filterCount{"shown":1,"total":5}'))
  change(byField(tree, 'tool')[0], 'pwsh')
  tree = view.get()
  assert.deepEqual(order(), [7])
  // Combined with the role filter it still narrows to the same tool row.
  change(byField(tree, 'role')[0], 'tool')
  tree = view.get()
  assert.deepEqual(order(), [7])
  change(byField(tree, 'role')[0], 'assistant')
  tree = view.get()
  assert.deepEqual(order(), [])
  assert.equal(byClass(tree, 'dshmm-empty').length, 1)
  assert.ok(textOf(byClass(tree, 'dshmm-empty')[0]).includes('filterEmpty'))
})

// ---------------------------------------------------------------- cleanup workbench

test('panel: cleanup requires a preview plan and never executes an unguarded clean', async () => {
  const PLAN_A = 'a'.repeat(32)
  const PLAN_B = 'b'.repeat(32)
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'A'.repeat(400)),
    assistantEvent(3, 2, 'B'.repeat(400)),
  ]
  let nextPreview = 'a'
  let executeResult = { kind: 'success', text: 'clean：目标 15,000 tokens。已从模型上下文删除 1 条消息（估算释放约 108 tokens）。' }
  const panel = await openPanel(events, {
    respond: (line) => {
      if (line.startsWith('/ctxmgr clean ')) {
        if (line.endsWith('--dry-run')) {
          if (nextPreview === 'missing') return { kind: 'success', text: '清理计划预览：当前没有可选的清理组。仅预览，未删除任何消息。' }
          if (nextPreview === 'error') return { kind: 'error', text: '预览失败：无法读取表面。' }
          if (nextPreview === 'b') return { kind: 'success', text: `清理计划预览（均衡）…\nplan:${PLAN_B}\n仅预览，未删除任何消息。` }
          return { kind: 'success', text: `清理计划预览（空间优先）…\nplan:${PLAN_A}\n仅预览，未删除任何消息。` }
        }
        return executeResult
      }
      return undefined
    },
  })
  const view = panel.view
  let tree = view.get()
  const previewButton = () => byAction(tree, 'clean-preview')[0]
  const executeButton = () => byAction(tree, 'clean-execute')[0]
  const cleanLines = () => panel.lines().filter((line) => line.startsWith('/ctxmgr clean '))
  const previewBox = (current) => byClass(current, 'dshmm-pre').find((node) => node.props['data-preview'] === 'clean')

  assert.equal(executeButton().props.disabled, true, 'execute is disabled before any preview')
  assert.equal(byField(tree, 'clean-budget')[0].props.value, '20000')
  assert.equal(byField(tree, 'clean-strategy')[0].props.value, 'space')
  assert.ok(textOf(tree).includes('cleanPolicy'))
  assert.ok(textOf(tree).includes('cleanEstimateNote'))

  // Clicking the disabled execute button must not send an unguarded clean.
  await executeButton().props.onClick()
  tree = view.get()
  assert.equal(cleanLines().length, 0)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('cleanNeedPreview'))

  change(byField(tree, 'clean-budget')[0], '12000')
  change(byField(tree, 'clean-strategy')[0], 'balanced')
  tree = view.get()
  await previewButton().props.onClick()
  await tick()
  tree = view.get()
  assert.deepEqual(cleanLines(), ['/ctxmgr clean 12000 --strategy balanced --dry-run'])
  let preview = previewBox(tree)
  assert.ok(preview !== undefined)
  assert.equal(preview.props['data-plan'], PLAN_A)
  assert.ok(textOf(preview).includes(`plan:${PLAN_A}`))
  assert.equal(executeButton().props.disabled, false)

  // Changing the strategy invalidates the preview in the UI.
  change(byField(tree, 'clean-strategy')[0], 'cache')
  tree = view.get()
  assert.equal(executeButton().props.disabled, true)
  assert.ok(textOf(byClass(tree, 'dshmm-warn')[0]).includes('cleanPreviewStale'))
  await executeButton().props.onClick()
  tree = view.get()
  assert.equal(cleanLines().filter((line) => !line.endsWith('--dry-run')).length, 0)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('cleanNeedPreview'))

  // Changing the budget also invalidates; a fresh preview is required.
  change(byField(tree, 'clean-strategy')[0], 'balanced')
  change(byField(tree, 'clean-budget')[0], '15000')
  tree = view.get()
  assert.equal(executeButton().props.disabled, true)
  nextPreview = 'b'
  await byAction(tree, 'clean-preview')[0].props.onClick()
  await tick()
  tree = view.get()
  preview = previewBox(tree)
  assert.equal(preview.props['data-plan'], PLAN_B)
  assert.equal(cleanLines().at(-1), '/ctxmgr clean 15000 --strategy balanced --dry-run')
  assert.equal(executeButton().props.disabled, false)

  // Execute once: the exact previewed plan id is passed as --expect.
  await executeButton().props.onClick()
  await tick()
  tree = view.get()
  assert.equal(cleanLines().at(-1), `/ctxmgr clean 15000 --strategy balanced --expect ${PLAN_B}`)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('clean：目标 15,000 tokens'))
  assert.equal(previewBox(tree), undefined, 'a successful cleanup clears the preview')
  assert.equal(executeButton().props.disabled, true)

  // Every non-dry-run clean call carries --expect; no unguarded execution ever happened.
  const executions = cleanLines().filter((line) => !line.includes('--dry-run'))
  assert.equal(executions.length, 1)
  for (const line of executions) assert.ok(line.includes(`--expect ${PLAN_B}`))

  // A preview without the plan machine line is readable but cannot be executed.
  nextPreview = 'missing'
  change(byField(tree, 'clean-budget')[0], '9000')
  tree = view.get()
  await byAction(tree, 'clean-preview')[0].props.onClick()
  await tick()
  tree = view.get()
  preview = previewBox(tree)
  assert.ok(preview !== undefined)
  assert.equal(preview.props['data-plan'], '')
  assert.ok(textOf(tree).includes('cleanNoPlan'))
  assert.equal(executeButton().props.disabled, true)
  await executeButton().props.onClick()
  await tick()
  assert.equal(cleanLines().filter((line) => !line.includes('--dry-run')).length, 1, 'a preview without plan id never executes')

  // A host preview error is shown verbatim and enables nothing.
  nextPreview = 'error'
  change(byField(tree, 'clean-budget')[0], '8000')
  tree = view.get()
  await byAction(tree, 'clean-preview')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('预览失败：无法读取表面。'))
  assert.equal(executeButton().props.disabled, true)
  assert.equal(previewBox(tree), undefined)

  // A failed execution consumes the preview; retrying needs a new preview.
  nextPreview = 'c'
  change(byField(tree, 'clean-budget')[0], '7000')
  change(byField(tree, 'clean-strategy')[0], 'cache')
  tree = view.get()
  await byAction(tree, 'clean-preview')[0].props.onClick()
  await tick()
  tree = view.get()
  preview = previewBox(tree)
  const planC = preview.props['data-plan']
  assert.match(planC, /^[a-f0-9]{32}$/)
  assert.equal(cleanLines().at(-1), '/ctxmgr clean 7000 --strategy cache --dry-run')
  executeResult = { kind: 'error', text: '预览已过期或参数已变化；请重新预览。' }
  await executeButton().props.onClick()
  await tick()
  tree = view.get()
  assert.equal(cleanLines().at(-1), `/ctxmgr clean 7000 --strategy cache --expect ${planC}`)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('预览已过期或参数已变化；请重新预览。'))
  assert.equal(executeButton().props.disabled, true)
  assert.ok(textOf(byClass(tree, 'dshmm-warn')[0]).includes('cleanPreviewConsumed'))
  await executeButton().props.onClick()
  await tick()
  assert.equal(cleanLines().filter((line) => !line.includes('--dry-run')).length, 2, 'a consumed preview cannot be replayed')
})

// ---------------------------------------------------------------- pin / lock

test('panel: pinned rows are locked out of selection and deletion, and pin state follows records', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'pinned reply'),
    assistantEvent(3, 2, 'free reply'),
    pinRecord(4, [2], true),
  ]
  const panel = await openPanel(events, {
    hasMore: true,
    respond: (line, { windowState }) => {
      if (line === '/ctxmgr unpin 2') {
        windowState.entries.push({ type: 'event', event: pinRecord(5, [2], false) })
        return { kind: 'success', text: '已解锁 1 条消息。' }
      }
      if (line === '/ctxmgr pin 3') {
        windowState.entries.push({ type: 'event', event: pinRecord(6, [3], true) })
        return { kind: 'success', text: '已锁定 1 条消息。' }
      }
      return undefined
    },
  })
  const view = panel.view
  expandCurrent(view)
  let tree = view.get()
  assert.ok(panel.lines().includes('/ctxmgr pins'), 'opening the panel reads back pins as a paging aid')
  assert.ok(panel.lines().includes('/ctxmgr ui-status'))
  const rowOf = (seq) => currentRows(view.get()).find((row) => row.props.key === seq)

  assert.equal(rowOf(2).props['data-pinned'], 'true')
  assert.equal(rowCheckbox(rowOf(2)).props.disabled, true)
  assert.equal(rowCheckbox(rowOf(2)).props.checked, false)
  assert.equal(rowAction(rowOf(2), 'delete').props.disabled, true)
  assert.equal(rowAction(rowOf(2), 'pin').props['aria-pressed'], 'true')
  assert.ok(textOf(rowOf(2)).includes('lockedChip'))

  // Select-all only picks selectable visible rows: user #1 and free assistant #3.
  check(sectionCheckbox(tree, 'currentSection'), true)
  tree = view.get()
  assert.deepEqual(
    currentRows(tree).filter((row) => rowCheckbox(row).props.checked).map((row) => row.props.key),
    [1, 3],
  )
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":2}')

  // Unpin #2: the host record lands in the window, the row becomes selectable.
  await rowAction(rowOf(2), 'pin').props.onClick()
  await tick()
  tree = view.get()
  assert.equal(rowOf(2).props['data-pinned'], undefined)
  assert.equal(rowCheckbox(rowOf(2)).props.disabled, false)
  assert.equal(rowAction(rowOf(2), 'delete').props.disabled, false)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('已解锁 1 条消息。'))
  assert.equal(panel.lines().filter((line) => line === '/ctxmgr unpin 2').length, 1)

  // Pin #3 while it is selected: the selection is dropped and the row locks.
  assert.equal(rowCheckbox(rowOf(3)).props.checked, true)
  await rowAction(rowOf(3), 'pin').props.onClick()
  await tick()
  tree = view.get()
  assert.equal(rowOf(3).props['data-pinned'], 'true')
  assert.equal(rowCheckbox(rowOf(3)).props.disabled, true)
  assert.equal(rowCheckbox(rowOf(3)).props.checked, false)
  assert.equal(rowAction(rowOf(3), 'delete').props.disabled, true)
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('已锁定 1 条消息。'))
  assert.equal(panel.lines().filter((line) => line === '/ctxmgr pin 3').length, 1)
})

test('panel: a pins readback is a paging aid and a stale response never overrides a newer record', async () => {
  // (a) Pinned state comes from the readback even when the window carries no pin record.
  const eventsA = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'older pinned reply'),
    assistantEvent(3, 2, 'new reply'),
  ]
  const panelA = await openPanel(eventsA, {
    hasMore: true,
    respond: (line) => (line === '/ctxmgr pins' ? { kind: 'success', text: '已锁定：#2\npins:2' } : undefined),
  })
  expandCurrent(panelA.view)
  const treeA = panelA.view.get()
  const row2 = currentRows(treeA).find((row) => row.props.key === 2)
  assert.equal(row2.props['data-pinned'], 'true')
  assert.equal(rowCheckbox(row2).props.disabled, true)

  // (b) A pin event newer than the readback baseline wins when an older response arrives late.
  let releaseStalePins
  const stalePins = new Promise((resolve) => { releaseStalePins = resolve })
  let pinCalls = 0
  const eventsB = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'pinned before the readback'),
    assistantEvent(3, 2, 'free reply'),
  ]
  const panelB = await openPanel(eventsB, {
    hasMore: true,
    respond: (line, { windowState }) => {
      if (line === '/ctxmgr pins') {
        pinCalls += 1
        if (pinCalls === 1) return stalePins.then(() => ({ kind: 'success', text: 'pins:2' }))
        return { kind: 'success', text: `pins:${foldPinsFromWindow(windowState).join(',')}` }
      }
      if (line === '/ctxmgr pin 3') {
        windowState.entries.push({ type: 'event', event: pinRecord(4, [3], true) })
        return { kind: 'success', text: '已锁定 1 条消息。' }
      }
      return undefined
    },
  })
  expandCurrent(panelB.view)
  // The first pins readback is still in flight when pin #3 appends a newer record.
  const before = currentRows(panelB.view.get()).find((row) => row.props.key === 3)
  await rowAction(before, 'pin').props.onClick()
  await tick()
  let treeB = panelB.view.get()
  let rowOf = (seq) => currentRows(treeB).find((row) => row.props.key === seq)
  assert.equal(rowOf(3).props['data-pinned'], 'true')
  assert.equal(rowOf(2).props['data-pinned'], undefined)

  // The older readback (pins:2, from before the pin of #3) arrives late: it must not
  // overwrite the newer baseline/record, so #2 stays as the newer state says and #3 stays locked.
  releaseStalePins()
  await tick()
  treeB = panelB.view.get()
  assert.equal(rowOf(2).props['data-pinned'], undefined)
  assert.equal(rowOf(3).props['data-pinned'], 'true')
})

test('panel: a complete window folds pins from its own records without calling pins', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'pinned reply'),
    pinRecord(3, [2], true),
  ]
  const panel = await openPanel(events)
  expandCurrent(panel.view)
  assert.equal(panel.lines().includes('/ctxmgr pins'), false, 'a complete window needs no readback')
  const row2 = currentRows(panel.view.get()).find((row) => row.props.key === 2)
  assert.equal(row2.props['data-pinned'], 'true')
  assert.equal(rowCheckbox(row2).props.disabled, true)
})

// ---------------------------------------------------------------- lighten

test('panel: lighten is offered only for eligible tool results, asks for confirmation and shows placeholder state', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'reply'),
    toolCallEvent(3, 1, 'call-plain', 'read'),
    toolResultEvent(4, 1, 'call-plain', 'R'.repeat(2000)),
    toolCallEvent(5, 1, 'call-image', 'view'),
    toolResultEvent(6, 1, 'call-image', [{ type: 'text', text: 'see image' }, { type: 'image', id: 'img-1' }]),
    toolCallEvent(7, 1, 'call-error', 'pwsh'),
    toolResultEvent(8, 1, 'call-error', 'failed to run', { isError: true }),
    toolCallEvent(9, 1, 'call-pruned', 'read'),
    toolResultEvent(10, 1, 'call-pruned', placeholderText('read', 1)),
    autoRecord(11, 10, 9, { mode: 'metadata' }),
    toolCallEvent(12, 1, 'call-auto', 'read'),
    toolResultEvent(13, 1, 'call-auto', placeholderText('read', 1)),
    autoRecord(14, 13, 12),
    toolCallEvent(15, 1, 'call-pinned', 'read'),
    toolResultEvent(16, 1, 'call-pinned', 'Pinned plain text result'),
    pinRecord(17, [16], true),
  ]
  const panel = await openPanel(events, {
    respond: (line) => {
      if (line.startsWith('/ctxmgr lighten ')) {
        return { kind: 'success', text: '已轻量化 #4，估算释放 442 tokens。可用 /ctxmgr restore 99 或 /ctxmgr undo-batch 12345678 原位恢复。' }
      }
      return undefined
    },
  })
  const view = panel.view
  expandCurrent(view)
  const rowOf = (seq) => currentRows(view.get()).find((row) => row.props.key === seq)
  let tree = view.get()
  assert.deepEqual(currentRows(tree).map((row) => row.props.key), [1, 2, 4, 6, 8, 10, 13, 16])

  // Plain, unpinned tool result: lighten is available.
  assert.equal(rowAction(rowOf(4), 'lighten').props.disabled, false)
  // Non-text blocks, error results, placeholders and pinned rows are refused or absent.
  assert.equal(rowAction(rowOf(6), 'lighten').props.disabled, true)
  assert.ok(String(rowAction(rowOf(6), 'lighten').props.title).includes('lightenNotPlain'))
  assert.equal(rowAction(rowOf(8), 'lighten').props.disabled, true)
  assert.ok(String(rowAction(rowOf(8), 'lighten').props.title).includes('lightenErrorResult'))
  assert.equal(rowAction(rowOf(10), 'lighten'), undefined)
  assert.ok(textOf(rowOf(10)).includes('lightenedWithMode{"mode":"metadata"}'))
  assert.equal(rowAction(rowOf(13), 'lighten'), undefined)
  assert.ok(textOf(rowOf(13)).includes('autoPrunedChip'))
  // Placeholder rows cannot be locked either (the Host refuses them too).
  assert.equal(rowAction(rowOf(10), 'pin').props.disabled, true)
  assert.ok(String(rowAction(rowOf(10), 'pin').props.title).includes('pinPlaceholder'))
  await rowAction(rowOf(10), 'pin').props.onClick()
  assert.equal(panel.lines().some((line) => line === '/ctxmgr pin 10'), false)
  assert.equal(rowAction(rowOf(16), 'lighten').props.disabled, true)
  assert.ok(String(rowAction(rowOf(16), 'lighten').props.title).includes('pinnedBlocked'))
  assert.equal(rowOf(16).props['data-pinned'], 'true')

  // Clicking a disabled lighten entry opens nothing.
  await rowAction(rowOf(16), 'lighten').props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-lightenBox').length, 0)

  // Opening the editor sends nothing; confirming sends the chosen mode.
  await rowAction(rowOf(4), 'lighten').props.onClick()
  tree = view.get()
  const box = byClass(tree, 'dshmm-lightenBox')
  assert.equal(box.length, 1)
  const modeSelect = byField(tree, 'lighten-mode')[0]
  assert.equal(modeSelect.props.value, 'metadata')
  assert.equal(panel.lines().filter((line) => line.startsWith('/ctxmgr lighten')).length, 0, 'opening the editor sends nothing')
  assert.ok(textOf(box[0]).includes('lightenMode_metadata'))

  change(modeSelect, 'head')
  tree = view.get()
  assert.equal(byField(tree, 'lighten-mode')[0].props.value, 'head')
  await byAction(tree, 'lighten-confirm')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.deepEqual(panel.lines().filter((line) => line.startsWith('/ctxmgr lighten')), ['/ctxmgr lighten 4 head'])
  assert.equal(byClass(tree, 'dshmm-lightenBox').length, 0)
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('已轻量化 #4'))

  // Re-opening and confirming without touching the mode sends the conservative default.
  await rowAction(rowOf(4), 'lighten').props.onClick()
  tree = view.get()
  assert.equal(byField(tree, 'lighten-mode')[0].props.value, 'metadata')
  await byAction(tree, 'lighten-cancel')[0].props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-lightenBox').length, 0)
  await rowAction(rowOf(4), 'lighten').props.onClick()
  tree = view.get()
  await byAction(tree, 'lighten-confirm')[0].props.onClick()
  await tick()
  assert.deepEqual(
    panel.lines().filter((line) => line.startsWith('/ctxmgr lighten')),
    ['/ctxmgr lighten 4 head', '/ctxmgr lighten 4 metadata'],
  )
})

test('panel: a queued lighten record renders as a pending row with its own label', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'reply'),
    toolCallEvent(3, 1, 'call-1', 'read'),
    toolResultEvent(4, 1, 'call-1', 'R'.repeat(2000)),
    pendingLightenRecord(5, 4, 'batch-lighten-1'),
  ]
  const panel = await openPanel(events)
  const tree = panel.view.get()
  const pending = section(tree, 'pendingSection')
  assert.ok(pending !== undefined, 'the pending section must render for a queued lighten')
  assert.ok(textOf(pending).includes('pendingSection1'), 'the pending section counts the queued record')
  const pendingRow = findAll(
    tree,
    (node) => classList(node).includes('dshmm-row') && node.props?.key === 'pending:5',
  )[0]
  assert.ok(pendingRow !== undefined)
  assert.ok(textOf(pendingRow).includes('pendingOpLighten'))
  assert.equal(rowAction(pendingRow, 'delete'), undefined)
  assert.equal(rowCheckbox(pendingRow).props.disabled, true)
})

// ---------------------------------------------------------------- recommendations

test('panel: rule suggestions are read-only host text and the workbench can fold', async () => {
  const advice = '规则推荐（只读提示，不会自动删除）：\n  1. [重复工具调用] 代表 #4（影响 #4, #5，≈120 tok）：完全相同的工具调用\n仅提示，不会自动删除，也不会写入任何记录或台账。'
  let adviceText = advice
  let fail = false
  const events = [userEvent(1, 1, 'prompt'), assistantEvent(2, 1, 'reply')]
  const panel = await openPanel(events, {
    respond: (line) => {
      if (line === '/ctxmgr recommend') {
        if (fail) return { kind: 'error', text: '建议读取失败' }
        return { kind: 'success', text: adviceText }
      }
      return undefined
    },
  })
  const view = panel.view
  let tree = view.get()
  await byAction(tree, 'recommend')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.deepEqual(panel.lines().filter((line) => line.startsWith('/ctxmgr recommend')), ['/ctxmgr recommend'])
  let pre = byClass(tree, 'dshmm-pre').find((node) => node.props['data-preview'] === 'recommend')
  assert.equal(textOf(pre), advice)
  assert.equal(textOf(byAction(tree, 'recommend')[0]), 'recommendRefresh')
  assert.equal(byAction(tree, 'clean-execute')[0].props.disabled, true, 'advice never enables cleanup')
  assert.equal(
    panel.lines().filter((line) => line.startsWith('/ctxmgr clean') || line.startsWith('/ctxmgr delete')).length,
    0,
    'recommendations never delete or clean anything',
  )

  // Refresh replaces the text verbatim.
  adviceText = '规则推荐（只读提示，不会自动删除）：\n没有发现可推荐的清理项。'
  await byAction(tree, 'recommend')[0].props.onClick()
  await tick()
  tree = view.get()
  pre = byClass(tree, 'dshmm-pre').find((node) => node.props['data-preview'] === 'recommend')
  assert.equal(textOf(pre), adviceText)

  // A host error is surfaced instead of pretending there is no advice.
  fail = true
  await byAction(tree, 'recommend')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.ok(textOf(byClass(tree, 'dshmm-banner').at(-1)).includes('建议读取失败'))

  // Collapsing the workbench keeps the summary but removes its controls.
  const toggle = byClass(tree, 'dshmm-workbenchToggle')[0]
  assert.equal(toggle.props['aria-expanded'], 'true')
  toggle.props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-workbenchToggle')[0].props['aria-expanded'], 'false')
  assert.equal(byAction(tree, 'clean-preview').length, 0)
  assert.equal(byAction(tree, 'recommend').length, 0)
  assert.ok(textOf(byClass(tree, 'dshmm-workbenchToggle')[0]).includes('cleanSummary'))
})

// ---------------------------------------------------------------- existing guards

test('panel: explicit deletion still requires the confirm step', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'reply'),
    userEvent(3, 2, 'second prompt'),
    assistantEvent(4, 2, 'second reply'),
  ]
  const panel = await openPanel(events, {
    respond: (line) => (
      line.startsWith('/ctxmgr delete')
        ? { kind: 'success', text: '已从模型上下文删除 1 条消息，估算释放约 11 tokens（会话日志与聊天记录仍保留）。' }
        : undefined
    ),
  })
  const view = panel.view
  expandCurrent(view)
  let tree = view.get()
  const deleteLines = () => panel.lines().filter((line) => line.startsWith('/ctxmgr delete'))
  const rowOf = (seq) => currentRows(view.get()).find((row) => row.props.key === seq)

  await rowAction(rowOf(2), 'delete').props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-confirmBar').length, 1)
  assert.ok(textOf(byClass(tree, 'dshmm-confirmBar')[0]).includes('confirmBatch{"count":1}'))
  assert.equal(deleteLines().length, 0, 'nothing is sent before the user confirms')
  byAction(tree, 'cancel-confirm')[0].props.onClick()
  tree = view.get()
  assert.equal(byClass(tree, 'dshmm-confirmBar').length, 0)

  await rowAction(rowOf(2), 'delete').props.onClick()
  tree = view.get()
  await byAction(tree, 'confirm-delete')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.deepEqual(deleteLines(), ['/ctxmgr delete 2'])
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('已从模型上下文删除 1 条消息'))

  // Whole-turn deletion also still confirms before sending /ctxmgr deleteturn.
  check(sectionCheckbox(tree, 'turnsSection'), true)
  tree = view.get()
  await byAction(tree, 'delete-selected-turns')[0].props.onClick()
  tree = view.get()
  assert.ok(textOf(byClass(tree, 'dshmm-confirmBar')[0]).includes('confirmBatchTurns{"count":2}'))
  assert.equal(deleteLines().length, 1)
  await byAction(tree, 'confirm-delete')[0].props.onClick()
  await tick()
  assert.deepEqual(deleteLines(), ['/ctxmgr delete 2', '/ctxmgr deleteturn 1,2'])
})

test('danger buttons never use wallpaper-overridable --dsw-alias-bg-base as label color, and queries never fall back to slash commands', async () => {
  // CSS guard: wallpaper-engine sets --dsw-alias-bg-base: transparent !important on body.
  const cssDangerLine = clientSource.split('\n').find((line) => line.includes('.dshmm-small[data-danger="true"]{'))
  assert.ok(cssDangerLine, 'danger button CSS rule exists')
  assert.ok(!cssDangerLine.includes('color:var(--dsw-alias-bg-base)'), 'danger label must not use bg-base (wallpaper plugin makes bg-base transparent)')
  assert.ok(cssDangerLine.includes('--dsw-alias-label-on-color'), 'danger label uses official colored-fill foreground token')
  assert.ok(cssDangerLine.includes('--dsw-static-red-600'), 'danger fill is static red-600 so white label keeps high contrast in both light and dark themes')

  // Primary buttons use official fill + primary-foreground pair (in DSH dark theme brand-primary
  // is near-white #f9fafb, so pairing it with always-white label-on-color makes text invisible).
  const primaryLine = clientSource.split('\n').find((line) => line.includes('.dshmm-small.dshmm-primary{'))
  assert.ok(primaryLine, 'primary button CSS rule exists')
  assert.ok(primaryLine.includes('--dsw-alias-button-primary-fill') && primaryLine.includes('--dsw-alias-label-primary-foreground'))
  assert.ok(!primaryLine.includes('color:var(--dsw-alias-label-on-color,#ffffff)!important}'), 'primary button must not pair brand fill with always-white label-on-color')

  // When direct HTTP API is unavailable (404 plain text, e.g. un-upgraded Host),
  // opening the panel and refreshing state must NEVER call remote.commands.execute
  // for read-only ui-status / pins (which log command cards into the chat).
  const slashCalls = []
  const events = [userEvent(1, 1, 'hi'), pinRecord(2, [1], true)]
  const panel = await openPanel(events, {
    hasMore: true,
    respond: (line) => {
      slashCalls.push(line)
      return { kind: 'success', text: '' }
    },
  })
  // Simulate un-upgraded Host by replacing manager.queryHost to return undefined and
  // forcing a refresh via clicking retry/refresh paths:
  panel.manager.queryHost = async () => undefined
  await panel.manager.executeCommand?.('noop')?.catch?.(() => {}) // no-op guard; read below via refresh button
  const initialSlashCount = slashCalls.length
  // Trigger auto settings open -> calls refreshCleanupState() internally (must use queryHost only).
  await byAction(panel.view.get(), 'auto-settings')[0].props.onClick()
  await tick()
  const newSlash = slashCalls.slice(initialSlashCount)
  assert.equal(newSlash.filter((line) => line === '/ctxmgr ui-status' || line === '/ctxmgr pins').length, 0,
    'opening panel or refreshing status must not issue slash commands that produce chat cards')
})

test('fix 3: turn view marks only real open steps as in-progress and locks out turns containing pins', async () => {
  const turnEvent = (seq, type, turn) => ev(seq, type, turn, { turn })
  const stepEvent = (seq, type, turn, step) => ev(seq, type, turn, { turn, step })
  const events = [
    turnEvent(1, 'turn/start', 1), stepEvent(2, 'step/start', 1, 0),
    userEvent(3, 1, 'turn one prompt'),
    assistantEvent(4, 1, 'assistant with tool'),
    toolCallEvent(5, 1, 'call-t1', 'read'), toolResultEvent(6, 1, 'call-t1', 'result one'),
    stepEvent(7, 'step/end', 1, 0), turnEvent(8, 'turn/end', 1),
    turnEvent(9, 'turn/start', 2), stepEvent(10, 'step/start', 2, 0),
    userEvent(11, 2, 'turn two pure chat'), assistantEvent(12, 2, 'plain text reply'),
    stepEvent(13, 'step/end', 2, 0), turnEvent(14, 'turn/end', 2),
    turnEvent(15, 'turn/start', 3), stepEvent(16, 'step/start', 3, 0),
    userEvent(17, 3, 'turn three running prompt'),
    pinRecord(18, [6], true),
  ]
  // Scenario A: Host reports openStep for turn 3 -> only turn 3 is in-progress.
  const panel = await openPanel(events, {
    respond: (line) => {
      if (line === '/ctxmgr ui-status') return { kind: 'success', text: JSON.stringify({
        sessionId: 'session-1', openStep: { turn: 3, step: 0, startSeq: 16 },
        auto: { effective: 'on', visible: { keepRecentTurns: 1, minChars: 1000 } }, undo: { manual: [] },
      }) }
      return undefined
    },
  })
  const view = panel.view
  const turnRows = () => findAll(view.get(), (node) => classList(node).includes('dshmm-row') && String(node.props?.key ?? '').startsWith('turn-'))
  const rowFor = (turn) => turnRows().find((row) => row.props.key === `turn-${turn}`)
  assert.equal(textOf(rowFor(1)).includes('inProgressNote'), false)
  assert.equal(textOf(rowFor(2)).includes('inProgressNote'), false, 'closed text-only newest turn must not be labelled in-progress')
  assert.equal(textOf(rowFor(3)).includes('inProgressNote'), true, 'open step turn is labelled in-progress')

  assert.equal(rowFor(1).props['data-locked'], 'true')
  assert.ok(textOf(rowFor(1)).includes('turnLockedChip'))
  assert.equal(rowCheckbox(rowFor(1)).props.disabled, true)
  const turnDeleteBtn = findAll(rowFor(1), (node) => node.type === 'button' && String(node.props?.className ?? '').includes('dshmm-iconbtn'))[0]
  assert.equal(turnDeleteBtn.props.disabled, true, 'delete-turn button is disabled for locked turn')

  assert.equal(rowFor(2).props['data-locked'], undefined)
  assert.equal(rowCheckbox(rowFor(2)).props.disabled, false)

  check(sectionCheckbox(view.get(), 'turnsSection'), true)
  assert.deepEqual(
    turnRows().filter((row) => rowCheckbox(row).props.checked).map((row) => row.props.key),
    ['turn-2', 'turn-3'],
  )
  await byAction(view.get(), 'delete-selected-turns')[0].props.onClick()
  assert.ok(textOf(view.get()).includes('confirmBatchTurns{"count":2}'))
  await byAction(view.get(), 'confirm-delete')[0].props.onClick()
  await tick()
  assert.ok(panel.lines().includes('/ctxmgr deleteturn 2,3'), 'locked turn 1 is never sent to deleteturn')

  // Scenario B: idle session (openStep null) even though last turn has surface messages -> nothing is in-progress.
  const idlePanel = await openPanel([
    turnEvent(1, 'turn/start', 1), stepEvent(2, 'step/start', 1, 0),
    userEvent(3, 1, 'only prompt'), assistantEvent(4, 1, 'reply'),
    stepEvent(5, 'step/end', 1, 0), turnEvent(6, 'turn/end', 1),
  ], {
    respond: (line) => line === '/ctxmgr ui-status'
      ? { kind: 'success', text: JSON.stringify({ sessionId: 'session-1', openStep: null, undo: { manual: [] } }) }
      : undefined,
  })
  const idleTurnRow = findAll(idlePanel.view.get(), (node) => String(node.props?.key ?? '') === 'turn-1')[0]
  assert.equal(textOf(idleTurnRow).includes('inProgressNote'), false, 'idle session has no in-progress turn')

  // Scenario C: a running turn between steps (turn/start + step/end, no open step)
  // or a turn with no visible messages after step/start is still in-progress.
  const betweenStepsPanel = await openPanel([
    turnEvent(1, 'turn/start', 1), stepEvent(2, 'step/start', 1, 0),
    userEvent(3, 1, 'turn one'), assistantEvent(4, 1, 'reply'),
    stepEvent(5, 'step/end', 1, 0),
    turnEvent(6, 'turn/end', 1),
    turnEvent(7, 'turn/start', 2), stepEvent(8, 'step/start', 2, 0),
    userEvent(9, 2, 'turn two'), stepEvent(10, 'step/end', 2, 0),
    stepEvent(11, 'step/start', 2, 1), // step 1 started, model has produced nothing visible yet
  ], {
    respond: (line) => line === '/ctxmgr ui-status'
      ? { kind: 'success', text: JSON.stringify({ sessionId: 'session-1', openStep: { turn: 2, step: 1, startSeq: 11 }, undo: { manual: [] } }) }
      : undefined,
  })
  const turn2Row = findAll(betweenStepsPanel.view.get(), (node) => String(node.props?.key ?? '') === 'turn-2')[0]
  assert.equal(textOf(turn2Row).includes('inProgressNote'), true,
    'an open turn in step 1 with no post-start visible items yet is still in-progress')
})

test('panel: 2.0 mutating commands fail closed on a missing or unknown host result', async () => {
  const events = [
    userEvent(1, 1, 'prompt'),
    assistantEvent(2, 1, 'reply'),
    toolCallEvent(3, 1, 'call-1', 'read'),
    toolResultEvent(4, 1, 'call-1', 'R'.repeat(2000)),
  ]
  const PLAN = 'd'.repeat(32)
  // A response that looks like text but is neither kind:'success' nor kind:'error'.
  const unknownKind = { kind: 'unknown', text: '看起来像成功但 kind 不是 success' }
  const panel = await openPanel(events, {
    respond: (line) => {
      if (line.endsWith('--dry-run')) return { kind: 'success', text: `预览…\nplan:${PLAN}` }
      if (line.startsWith('/ctxmgr clean ')) return unknownKind
      if (line.startsWith('/ctxmgr pin ') || line.startsWith('/ctxmgr unpin ')) return RAW_RESULT(undefined)
      if (line.startsWith('/ctxmgr lighten ')) return unknownKind
      return undefined
    },
  })
  const view = panel.view
  expandCurrent(view)
  let tree = view.get()
  const rowOf = (seq) => currentRows(view.get()).find((row) => row.props.key === seq)
  const ensureUnconfirmed = (current) => {
    const node = byClass(current, 'dshmm-banner')[0]
    assert.ok(node !== undefined, 'an error banner must be shown')
    assert.equal(node.props['data-kind'], 'error')
    assert.ok(textOf(node).includes('noResponse'), 'a non-success response must never be reported as success')
  }

  // clean execute: an unknown kind is an error; the preview stays consumed and the
  // success text of the response is not shown as if cleanup had happened.
  await byAction(tree, 'clean-preview')[0].props.onClick()
  await tick()
  tree = view.get()
  assert.equal(byAction(tree, 'clean-execute')[0].props.disabled, false)
  await byAction(tree, 'clean-execute')[0].props.onClick()
  await tick()
  tree = view.get()
  ensureUnconfirmed(tree)
  assert.equal(byAction(tree, 'clean-execute')[0].props.disabled, true, 'an unconfirmed attempt consumes the preview')
  assert.ok(textOf(tree).includes('cleanPreviewConsumed'))
  assert.equal(panel.lines().filter((line) => line.startsWith('/ctxmgr clean ') && !line.endsWith('--dry-run')).length, 1)

  // pin: a lost result body ({result: undefined}) is an error; selection and lock
  // state must not be optimistically changed.
  check(rowCheckbox(rowOf(2)), true)
  tree = view.get()
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  await rowAction(rowOf(2), 'pin').props.onClick()
  await tick()
  tree = view.get()
  ensureUnconfirmed(tree)
  assert.notEqual(rowOf(2).props['data-pinned'], 'true')
  assert.equal(rowCheckbox(rowOf(2)).props.checked, true, 'the selection survives a failed lock')
  assert.equal(textOf(byAction(tree, 'delete-selected-messages')[0]), 'deleteSelected{"count":1}')
  assert.equal(rowAction(rowOf(2), 'delete').props.disabled, false)
  assert.equal(panel.lines().filter((line) => line === '/ctxmgr pin 2').length, 1)

  // lighten: an unknown kind is an error and the editor stays open for an explicit retry.
  await rowAction(rowOf(4), 'lighten').props.onClick()
  tree = view.get()
  await byAction(tree, 'lighten-confirm')[0].props.onClick()
  await tick()
  tree = view.get()
  ensureUnconfirmed(tree)
  assert.equal(byClass(tree, 'dshmm-lightenBox').length, 1, 'the editor stays open after an unconfirmed lighten')
  assert.ok(textOf(byClass(tree, 'dshmm-banner')[0]).includes('noResponse'))
})
