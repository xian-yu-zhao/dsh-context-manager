import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'

// Drift guard for the shared transcript-hiding region.
//
// The client bundle is a classic script and cannot import core.js, so the block
// between the shared markers is copied into client.js literally. These tests
// keep the two copies identical, keep every declaration unique (a classic
// script cannot carry two `const`s of one name), and pin the wiring the client
// half must expose. They go green once Worker B has embedded the region.

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')

const START = '// #region shared:hidden-transcript'
const END = '// #endregion shared:hidden-transcript'

/** Slice the marked region, marker lines included, or undefined when absent. */
const regionOf = (source) => {
  const start = source.indexOf(START)
  const end = source.indexOf(END)
  if (start < 0 || end < start) return undefined
  const lineEnd = source.indexOf('\n', end)
  return source.slice(start, lineEnd < 0 ? source.length : lineEnd)
}

const count = (source, needle) => source.split(needle).length - 1

const core = read('core.js')
const client = read('client.js')

test('shared region: both halves carry exactly one marker pair', () => {
  for (const [name, source] of [['core.js', core], ['client.js', client]]) {
    assert.equal(count(source, START), 1, `${name} must contain exactly one ${START}`)
    assert.equal(count(source, END), 1, `${name} must contain exactly one ${END}`)
    assert.ok(regionOf(source) !== undefined, `${name} must contain a complete region`)
  }
})

test('shared region: the two copies are byte for byte identical', () => {
  const expected = regionOf(core)
  const actual = regionOf(client)
  assert.ok(expected !== undefined, 'core.js must define the region')
  assert.ok(actual !== undefined, 'client.js must embed the region copied from core.js')
  assert.equal(actual, expected, 'client.js shared region drifted from core.js')
})

test('shared region: the classic-script copy carries no module syntax', () => {
  const region = regionOf(core)
  assert.ok(region !== undefined)
  assert.ok(!/^export\b/m.test(region), 'the region cannot contain export statements')
  assert.ok(!/^\s*import\b/m.test(region), 'the region cannot contain import statements')
  assert.ok(!/\brequire\s*\(/.test(region), 'the region cannot require() anything')
  assert.ok(!/syncTranscript/.test(region), 'the helper never reads plugin settings')
})

test('shared region: every shared function is declared exactly once per half', () => {
  const names = [
    'foldSurface',
    'isTombstone',
    'isTombstoneKind',
    'parseRestoredTombstoneId',
    'messageIdOf',
    'callIdOf',
    'hiddenTranscriptEntries',
    'recallCardEvents',
    'recallPendingEntries',
    'recallCallIdsOf',
    'recallHasToolChange',
    'tombstoneRestorableOf',
    'surfacedRecallCards',
    'pendingRecallCards',
  ]
  for (const [file, source] of [['core.js', core], ['client.js', client]]) {
    for (const name of names) {
      assert.equal(
        count(source, `function ${name}(`),
        1,
        `${file} must declare ${name} exactly once (the region plus any legacy copy is one too many)`,
      )
    }
    assert.equal(count(source, 'const TOMBSTONE_KIND ='), 1, `${file} must declare TOMBSTONE_KIND exactly once`)
  }
})

test('shared region: every shared function lives inside the region', () => {
  const region = regionOf(core)
  assert.ok(region !== undefined)
  for (const name of ['foldSurface', 'isTombstone', 'isTombstoneKind', 'parseRestoredTombstoneId', 'messageIdOf', 'callIdOf', 'hiddenTranscriptEntries',
    'recallCardEvents', 'recallPendingEntries', 'recallCallIdsOf', 'recallHasToolChange', 'tombstoneRestorableOf',
    'surfacedRecallCards', 'pendingRecallCards']) {
    assert.ok(region.includes(`function ${name}(`), `${name} must live inside the shared region`)
  }
  assert.ok(region.includes("const TOMBSTONE_KIND = 'context-manager'"), 'TOMBSTONE_KIND must live inside the region')
  assert.ok(region.includes('const SURFACE_TYPES ='), 'SURFACE_TYPES must live inside the region')
})

test('shared region: the card helpers carry no DOM access', () => {
  // The classic-script copy runs inside the Chat renderer; a document or
  // MutationObserver reference would be a component-external write (forbidden)
  // and would also break the pure-function contract both halves share.
  const region = regionOf(core)
  assert.ok(region !== undefined)
  assert.ok(!/\bdocument\b/.test(region), 'the shared region cannot touch the document')
  assert.ok(!/MutationObserver/.test(region), 'the shared region cannot observe the DOM')
})

test('core.js: the export table re-exports every shared binding', () => {
  const start = core.indexOf('export {')
  assert.ok(start >= 0, 'core.js needs one export table after the region')
  const table = core.slice(start, core.indexOf('}', start))
  for (const name of [
    'foldSurface',
    'hiddenTranscriptEntries',
    'isTombstone',
    'isTombstoneKind',
    'LEGACY_TOMBSTONE_KINDS',
    'messageIdOf',
    'callIdOf',
    'parseRestoredTombstoneId',
    'pendingRecallCards',
    'SURFACE_TYPES',
    'surfacedRecallCards',
    'TOMBSTONE_KIND',
  ]) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(table), `core.js export table must re-export ${name}`)
  }
})

test('client.js: still compiles as a classic script', () => {
  // The region declares `const SURFACE_TYPES` and `const TOMBSTONE_KIND`; the
  // legacy factory scope already declares SURFACE_TYPES, and two `const`s of
  // one name in a function scope are an early SyntaxError that would break the
  // whole client bundle. Compiling (not running) the script catches it.
  assert.doesNotThrow(
    () => new Script(client, { filename: 'client.js' }),
    'client.js must stay a valid classic script: remove or rename the legacy SURFACE_TYPES before embedding the region',
  )
})

test('manifest: the client half injects the conversation package', () => {
  const manifest = JSON.parse(read('package.json'))
  const inject = manifest?.dsh?.client?.inject
  assert.ok(Array.isArray(inject), 'package.json dsh.client.inject must be a list')
  assert.ok(
    inject.includes('@deepseek-ai/dsh-client-ui-conversation'),
    'the client half needs the ui-conversation package to register an exclusive definition',
  )
  assert.ok(
    inject.includes('@deepseek-ai/dsh-client-ui-session'),
    'the client half resolves the active session through ui-session',
  )
})

test('client.js: the parent apply injects uiConversation', () => {
  assert.ok(
    /inject:\s*\[[^\]]*'uiConversation'/s.test(client),
    "client.js apply must inject 'uiConversation' to mount the transcript-hide child plugin",
  )
})