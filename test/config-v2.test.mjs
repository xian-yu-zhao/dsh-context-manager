// Config schema guards for the 2.x native Cordis Config declaration.
//
// The plugin is link-installed: its real directory has no node_modules, so
// config.js must stay free of static third-party/core imports and degrade to
// `Config === undefined` when no Schemastery is reachable. The native schema
// itself is exercised against a real Schemastery instance: the profile's own
// (3.18+) when one is present, and the packaged Host runtime through Electron
// when DSH's runtime environment variables are available.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

const { AUTO_PRUNE_DEFAULTS, autoPruneConfig } = await import(new URL('../core.js', import.meta.url).href)
const {
  AUTO_PRUNE_LIMITS,
  CONFIG_DEFAULTS,
  Config,
  createConfigSchema,
  plainConfigOf,
} = await import(new URL('../config.js', import.meta.url).href)

/** The 1.x/2.x default effective config, pinned literally on purpose. */
const DEFAULTS = {
  autoPrune: {
    enabled: true,
    keepRecentTurns: 1,
    minChars: 1000,
    preserveErrors: true,
    preserveNonText: true,
    excludedTools: ['skill', 'write', 'edit', 'task'],
    placeholderPreviewChars: 80,
  },
  syncTranscript: true,
}

/**
 * Locate a Schemastery implementation that supports `.volatile()` (DSH 0.3's
 * Host package). Plain Node cannot read app.asar, so the in-process candidates
 * are the package installed next to a checkout and the profile's hoisted copy
 * (older 3.18 there has no `.volatile()` and is skipped). When this test file
 * is run under `ELECTRON_RUN_AS_NODE=1 <DSH exe> test/config-v2.test.mjs
 * <runtimeDir>`, the Host's asar copy resolves through argv[2]. Missing
 * everywhere → in-process schema tests skip; the packaged-runtime test below
 * still exercises the full matrix through Electron.
 */
const capable = (Schema) => typeof Schema === 'function' && typeof Schema.boolean === 'function'
  && typeof Schema.boolean().volatile === 'function'

async function findSchemastery() {
  const candidates = ['@deepseek-ai/schemastery', 'schemastery']
  const runtimeDir = process.argv[2]
  if (typeof runtimeDir === 'string' && runtimeDir.length > 0) {
    candidates.push(pathToFileURL(join(runtimeDir, 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')).href)
  }
  const explicit = process.env.DSH_CONTEXT_MANAGER_TEST_SCHEMASTERY
  if (explicit) {
    candidates.push(pathToFileURL(resolve(explicit)).href)
    candidates.push(pathToFileURL(join(resolve(explicit), 'lib', 'index.mjs')).href)
  }
  const profiles = new Set()
  if (process.env.DSH_PROFILE_DIR) profiles.add(process.env.DSH_PROFILE_DIR)
  if (process.env.DSH_HOME) profiles.add(join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE || 'desktop'))
  profiles.add(join(homedir(), '.dsh', 'profiles', process.env.DSH_PROFILE || 'desktop'))
  for (const dir of profiles) candidates.push(pathToFileURL(join(dir, 'node_modules', 'schemastery', 'lib', 'index.mjs')).href)
  for (const specifier of candidates) {
    try {
      const mod = await import(specifier)
      const Schema = mod.default ?? mod
      if (capable(Schema)) return Schema
    } catch {
      /* try the next candidate */
    }
  }
  return undefined
}

const Schema = await findSchemastery()
const schema = Schema === undefined ? undefined : createConfigSchema(Schema)
const schemaSkip = Schema === undefined
  ? 'no schemastery with .volatile() reachable in plain Node (run this file under DSH Electron or set DSH_CONTEXT_MANAGER_TEST_SCHEMASTERY)'
  : false

const validate = (input) => schema['~standard'].validate(input)
const plain = (input) => plainConfigOf(validate(input).value)
const issuePaths = (issues) => issues.map((issue) =>
  (issue.path ?? []).map((segment) => (segment !== null && typeof segment === 'object' ? segment.key : segment)).join('.'))

// ------------------------------------------------------------------ module surface

test('config.js has no static third-party or core import (profile-link safe)', () => {
  const source = readFileSync(join(root, 'config.js'), 'utf8')
  const specifiers = [...source.matchAll(/^\s*import\b[^\n]*\bfrom\s+['"]([^'"]+)['"]/gm)].map((match) => match[1])
  assert.ok(specifiers.length > 0, 'config.js should statically import at least core.js and node: builtins')
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
      `unexpected static import specifier: ${specifier}`)
  }
  assert.doesNotMatch(source, /\brequire\s*\(/, 'config.js must stay ESM')
  // The Host package may only be requested through the contained dynamic
  // probe, never through a static import that would fail under profile link.
  assert.match(source, /probe\('@deepseek-ai\/schemastery'\)/,
    'the Host schema should be preferred bare before the runtime anchor')
  assert.ok(source.indexOf("probe('@deepseek-ai/schemastery')") < source.indexOf("probe('schemastery')"),
    'the unscoped package is only a last resort after the Host package')
})

test('plain Node import degrades gracefully: Config is undefined or a native schema', () => {
  // Loading config.js in plain Node (no node_modules next to the linked plugin)
  // must never throw. Without a reachable Schemastery it exports undefined, so
  // Cordis passes the raw patch config to apply exactly like 1.x did.
  assert.ok(Config === undefined || Reflect.get(Config, Symbol.for('schemastery')) === true,
    'Config must be either absent or a native Schemastery schema')
  if (Config !== undefined) {
    assert.equal(typeof Config.type, 'string')
    assert.equal(typeof Config.meta, 'object')
    assert.equal(typeof Config.toJSON, 'function')
  }
})

test('createConfigSchema rejects a non-Schemastery builder', () => {
  assert.throws(() => createConfigSchema({}), TypeError)
  assert.throws(() => createConfigSchema(undefined), TypeError)
  assert.throws(() => createConfigSchema(() => {}), TypeError)
})

test('plainConfigOf unwraps Volatile references and passes plain config through', () => {
  const ref = (value) => ({ get: () => value })
  assert.deepEqual(
    plainConfigOf({
      autoPrune: ref({ enabled: false, excludedTools: [ref('x')] }),
      syncTranscript: ref(false),
      extra: 'kept',
    }),
    { autoPrune: { enabled: false, excludedTools: ['x'] }, syncTranscript: false, extra: 'kept' },
  )
  assert.deepEqual(plainConfigOf({ autoPrune: { minChars: 12 }, syncTranscript: true }),
    { autoPrune: { minChars: 12 }, syncTranscript: true })
  assert.deepEqual(plainConfigOf({ a: [ref(ref('v'))] }), { a: ['v'] })
  assert.equal(plainConfigOf(undefined), undefined)
  assert.equal(plainConfigOf(null), null)
  assert.equal(plainConfigOf(7), 7)
  assert.equal(plainConfigOf('x'), 'x')
})

test('CONFIG_DEFAULTS / AUTO_PRUNE_LIMITS pin the same values as core.js', () => {
  assert.deepEqual(CONFIG_DEFAULTS, DEFAULTS)
  assert.equal(CONFIG_DEFAULTS.autoPrune, AUTO_PRUNE_DEFAULTS)
  assert.ok(Object.isFrozen(CONFIG_DEFAULTS))
  assert.deepEqual(AUTO_PRUNE_LIMITS, {
    keepRecentTurns: { min: 0, max: 50 },
    minChars: { min: 1, max: 10_000_000 },
    placeholderPreviewChars: { min: 0, max: 2000 },
  })
  assert.ok(Object.isFrozen(AUTO_PRUNE_LIMITS.keepRecentTurns))
  assert.deepEqual(AUTO_PRUNE_DEFAULTS.excludedTools, ['skill', 'write', 'edit', 'task'])
})

// ------------------------------------------------------------------ native schema

test('native schema identity: Schemastery graph protocol that DSH renders and rehydrates', { skip: schemaSkip }, () => {
  assert.equal(Reflect.get(schema, Symbol.for('schemastery')), true)
  assert.equal(schema.type, 'object')
  assert.equal(typeof schema.meta, 'object')
  assert.equal(typeof schema.toJSON, 'function')
  assert.equal(schema['~standard'].vendor, 'schemastery')
  assert.equal(schema['~standard'].version, 1)
  assert.deepEqual(Object.keys(schema.dict), ['autoPrune', 'syncTranscript'])
  assert.equal(schema.dict.autoPrune.type, 'object')
  assert.deepEqual(Object.keys(schema.dict.autoPrune.dict), [
    'enabled', 'keepRecentTurns', 'minChars', 'preserveErrors', 'preserveNonText', 'excludedTools', 'placeholderPreviewChars',
  ])
  assert.equal(schema.dict.syncTranscript.type, 'boolean')
})

test('defaults: missing, null, empty and partial configs resolve to the 1.x defaults', { skip: schemaSkip }, () => {
  for (const input of [undefined, null, {}, { autoPrune: null }, { autoPrune: {} }]) {
    assert.deepEqual(plain(input), DEFAULTS, `input ${JSON.stringify(input)}`)
  }
  // Every field of autoPrune also works on its own.
  for (const key of Object.keys(DEFAULTS.autoPrune)) {
    assert.deepEqual(plain({ autoPrune: { [key]: DEFAULTS.autoPrune[key] } }), DEFAULTS, `field ${key}`)
  }
})

test('top-level autoPrune/syncTranscript are volatile whole values; nested fields are not', { skip: schemaSkip }, () => {
  assert.equal(schema.dict.autoPrune.meta.volatile, true)
  assert.equal(schema.dict.syncTranscript.meta.volatile, true)
  for (const [key, field] of Object.entries(schema.dict.autoPrune.dict)) {
    assert.notEqual(field.meta.volatile, true, `autoPrune.${key} must not be volatile inside a volatile object`)
    if (field.inner) assert.notEqual(field.inner.meta.volatile, true, `autoPrune.${key}[] must not be volatile`)
  }
  const value = validate(undefined).value
  assert.equal(typeof value.autoPrune.get, 'function')
  assert.equal(typeof value.syncTranscript.get, 'function')
  assert.equal(value.syncTranscript.get(), true)
  assert.deepEqual(value.autoPrune.get(), DEFAULTS.autoPrune)
  // DSH's client sync only carries top-level volatile fields.
  const synced = Object.keys(schema.dict).filter((key) => schema.dict[key].meta.volatile === true)
  assert.deepEqual(synced, ['autoPrune', 'syncTranscript'])
})

test('valid overrides pass through; omitted siblings keep their defaults', { skip: schemaSkip }, () => {
  assert.deepEqual(plain({
    autoPrune: {
      enabled: false,
      keepRecentTurns: 3,
      minChars: 2500,
      preserveErrors: false,
      preserveNonText: false,
      excludedTools: ['skill', 'read'],
      placeholderPreviewChars: 12,
    },
    syncTranscript: false,
  }), {
    autoPrune: {
      enabled: false,
      keepRecentTurns: 3,
      minChars: 2500,
      preserveErrors: false,
      preserveNonText: false,
      excludedTools: ['skill', 'read'],
      placeholderPreviewChars: 12,
    },
    syncTranscript: false,
  })
  assert.deepEqual(plain({ autoPrune: { minChars: 50 } }).autoPrune, { ...DEFAULTS.autoPrune, minChars: 50 })
  assert.deepEqual(plain({ autoPrune: { excludedTools: [] } }).autoPrune.excludedTools, [],
    'an explicit empty excludedTools list disables the default exclusions')
  assert.deepEqual(plain({ autoPrune: { excludedTools: ['read'] } }).autoPrune.excludedTools, ['read'],
    'listing tools replaces the default list')
  assert.equal(plain({ syncTranscript: false }).syncTranscript, false)
})

test('integer bounds accept both endpoints', { skip: schemaSkip }, () => {
  for (const input of [
    { autoPrune: { keepRecentTurns: 0 } },
    { autoPrune: { keepRecentTurns: 50 } },
    { autoPrune: { minChars: 1 } },
    { autoPrune: { minChars: 10_000_000 } },
    { autoPrune: { placeholderPreviewChars: 0 } },
    { autoPrune: { placeholderPreviewChars: 2000 } },
  ]) {
    const result = validate(input)
    assert.equal(result.issues, undefined, `expected ${JSON.stringify(input)} to be accepted`)
    assert.ok(result.value, 'accepted config carries a value')
  }
})

test('invalid values are reported as Standard Schema issues with their path', { skip: schemaSkip }, () => {
  const bad = [
    ['autoPrune.enabled string', { autoPrune: { enabled: 'true' } }, 'autoPrune.enabled'],
    ['autoPrune.enabled number', { autoPrune: { enabled: 1 } }, 'autoPrune.enabled'],
    ['autoPrune.preserveErrors string', { autoPrune: { preserveErrors: 'yes' } }, 'autoPrune.preserveErrors'],
    ['autoPrune.preserveNonText number', { autoPrune: { preserveNonText: 0 } }, 'autoPrune.preserveNonText'],
    ['keepRecentTurns too large', { autoPrune: { keepRecentTurns: 51 } }, 'autoPrune.keepRecentTurns'],
    ['keepRecentTurns negative', { autoPrune: { keepRecentTurns: -1 } }, 'autoPrune.keepRecentTurns'],
    ['keepRecentTurns fractional', { autoPrune: { keepRecentTurns: 1.5 } }, 'autoPrune.keepRecentTurns'],
    ['keepRecentTurns string', { autoPrune: { keepRecentTurns: '2' } }, 'autoPrune.keepRecentTurns'],
    ['minChars zero', { autoPrune: { minChars: 0 } }, 'autoPrune.minChars'],
    ['minChars above max', { autoPrune: { minChars: 10_000_001 } }, 'autoPrune.minChars'],
    ['minChars fractional', { autoPrune: { minChars: 2.5 } }, 'autoPrune.minChars'],
    ['minChars string', { autoPrune: { minChars: '1000' } }, 'autoPrune.minChars'],
    ['placeholderPreviewChars negative', { autoPrune: { placeholderPreviewChars: -1 } }, 'autoPrune.placeholderPreviewChars'],
    ['placeholderPreviewChars above max', { autoPrune: { placeholderPreviewChars: 2001 } }, 'autoPrune.placeholderPreviewChars'],
    ['placeholderPreviewChars fractional', { autoPrune: { placeholderPreviewChars: 0.5 } }, 'autoPrune.placeholderPreviewChars'],
    ['excludedTools string', { autoPrune: { excludedTools: 'skill' } }, 'autoPrune.excludedTools'],
    ['excludedTools non-string item', { autoPrune: { excludedTools: [1] } }, 'autoPrune.excludedTools'],
    ['autoPrune string', { autoPrune: 'on' }, 'autoPrune'],
    ['autoPrune array', { autoPrune: [] }, 'autoPrune'],
    ['syncTranscript string', { syncTranscript: 'false' }, 'syncTranscript'],
    ['syncTranscript number', { syncTranscript: 0 }, 'syncTranscript'],
  ]
  for (const [label, input, expectedPath] of bad) {
    const result = validate(input)
    assert.ok(Array.isArray(result.issues) && result.issues.length > 0, `${label}: expected issues`)
    assert.equal(result.value, undefined, `${label}: a rejected config carries no value`)
    for (const issue of result.issues) {
      assert.equal(typeof issue.message, 'string')
      assert.ok(issue.message.length > 0)
    }
    assert.ok(issuePaths(result.issues).some((path) => path === expectedPath || path.startsWith(`${expectedPath}.`)),
      `${label}: expected an issue at ${expectedPath}, got ${issuePaths(result.issues).join(' | ')}`)
  }
})

test('unknown keys are preserved so a newer patch field survives validation', { skip: schemaSkip }, () => {
  const value = plain({ extra: 'kept', autoPrune: { futureField: 42, minChars: 2500 } })
  assert.equal(value.extra, 'kept')
  assert.equal(value.autoPrune.futureField, 42)
  assert.equal(value.autoPrune.minChars, 2500)
  assert.equal(value.autoPrune.enabled, true)
})

test('schema.toJSON() survives a JSON wire round trip and rehydrates with new Schema()', { skip: schemaSkip }, () => {
  const envelope = JSON.parse(JSON.stringify(schema.toJSON()))
  const rehydrated = new Schema(envelope)
  assert.equal(Reflect.get(rehydrated, Symbol.for('schemastery')), true)
  assert.equal(rehydrated.type, 'object')
  assert.deepEqual(Object.keys(rehydrated.dict), ['autoPrune', 'syncTranscript'])
  assert.equal(rehydrated.dict.autoPrune.meta.volatile, true)
  assert.equal(rehydrated.dict.syncTranscript.meta.volatile, true)
  assert.deepEqual(plainConfigOf(rehydrated['~standard'].validate(undefined).value), DEFAULTS)
  const partial = rehydrated['~standard'].validate({ autoPrune: { minChars: 42 }, syncTranscript: false })
  assert.deepEqual(plainConfigOf(partial.value).autoPrune.minChars, 42)
  assert.equal(plainConfigOf(partial.value).syncTranscript, false)
  // A second trip, as the client mirror re-serialises its rehydrated form.
  const again = new Schema(JSON.parse(JSON.stringify(rehydrated.toJSON())))
  assert.deepEqual(plainConfigOf(again['~standard'].validate(undefined).value), DEFAULTS)
})

test('resolved configs stay compatible with the 1.x core normalisers', { skip: schemaSkip }, () => {
  const samples = [
    undefined,
    {},
    { autoPrune: {} },
    { autoPrune: { enabled: false, keepRecentTurns: 0, minChars: 1, preserveErrors: false, preserveNonText: false, excludedTools: [], placeholderPreviewChars: 0 } },
    { autoPrune: { minChars: 5000, excludedTools: ['read'] }, syncTranscript: false },
  ]
  for (const sample of samples) {
    const resolved = plain(sample)
    assert.deepEqual(autoPruneConfig(resolved), autoPruneConfig(sample))
    assert.equal(resolved.syncTranscript, sample?.syncTranscript ?? true)
  }
})

test('defaults are fresh per validation (mutating one result does not leak)', { skip: schemaSkip }, () => {
  const first = plain(undefined)
  first.autoPrune.excludedTools.push('mutated')
  first.autoPrune.enabled = false
  first.syncTranscript = false
  assert.deepEqual(plain(undefined), DEFAULTS)
  assert.deepEqual(AUTO_PRUNE_DEFAULTS.excludedTools, ['skill', 'write', 'edit', 'task'])
})

// ------------------------------------------------------------------ packaged Host runtime

test('packaged Host runtime: config.js finds the Host schemastery through the argv[2] anchor', (t) => {
  const exe = process.env.DSH_NODE_EXECUTABLE
  const installDir = process.env.DSH_INSTALL_DIR
  if (!exe || !installDir || !existsSync(exe)) {
    t.skip('DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR are not available here')
    return
  }
  // DSH_INSTALL_DIR is <runtimeDir>/node_modules/@deepseek-ai/dsh; the Host's
  // argv[2] anchor is <runtimeDir> (the directory holding node_modules).
  const runtimeDir = resolve(installDir, '..', '..', '..')
  const dir = mkdtempSync(join(tmpdir(), 'ctxmgr-config-'))
  const probePath = join(dir, 'probe.mjs')
  const probe = [
    "import { join } from 'node:path'",
    "import { pathToFileURL } from 'node:url'",
    'const out = { ok: false }',
    'try {',
    '  const mod = await import(process.env.CM_CONFIG_URL)',
    "  const core = await import(new URL('./core.js', process.env.CM_CONFIG_URL).href)",
    '  const C = mod.Config',
    "  out.diag = { argv: process.argv.slice(0, 3), configType: typeof C, symbol: C !== undefined && C !== null ? Reflect.get(C, Symbol.for('schemastery')) : null, vendor: C !== undefined && C !== null && C['~standard'] ? C['~standard'].vendor : null, type: C !== undefined && C !== null ? C.type : null }",
    "  out.native = C !== undefined && Reflect.get(C, Symbol.for('schemastery')) === true && typeof C.type === 'string' && typeof C.toJSON === 'function' && C['~standard'].vendor === 'schemastery'",
    '  if (out.native) {',
    "    const plain = (input) => mod.plainConfigOf(C['~standard'].validate(input).value)",
    "    const issues = (input) => C['~standard'].validate(input).issues || []",
    "    const paths = (input) => issues(input).map((issue) => (issue.path || []).map((s) => (s !== null && typeof s === 'object' ? s.key : s)).join('.'))",
    '    out.keys = Object.keys(C.dict)',
    '    out.volatile = [C.dict.autoPrune.meta.volatile, C.dict.syncTranscript.meta.volatile]',
    '    out.nestedVolatile = Object.values(C.dict.autoPrune.dict).some((field) => field.meta.volatile === true || (field.inner !== undefined && field.inner.meta.volatile === true))',
    '    const value = C[\'~standard\'].validate(undefined).value',
    "    out.refs = [typeof value.autoPrune.get, typeof value.syncTranscript.get, value.syncTranscript.get()]",
    '    out.defaults = mod.plainConfigOf(value)',
    '    out.altDefaults = [null, {}, { autoPrune: null }, { autoPrune: {} }].map(plain)',
    "    out.partial = plain({ autoPrune: { minChars: 321, excludedTools: ['read'] }, syncTranscript: false })",
    "    out.unknown = plain({ extra: 'kept', autoPrune: { futureField: 42, minChars: 2500 } })",
    '    out.accepted = [',
    '      { autoPrune: { keepRecentTurns: 0 } }, { autoPrune: { keepRecentTurns: 50 } },',
    '      { autoPrune: { minChars: 1 } }, { autoPrune: { minChars: 10000000 } },',
    '      { autoPrune: { placeholderPreviewChars: 0 } }, { autoPrune: { placeholderPreviewChars: 2000 } },',
    '    ].map((input) => issues(input).length)',
    '    out.rejected = [',
    "      ['enabled', { autoPrune: { enabled: 'true' } }, 'autoPrune.enabled'],",
    "      ['keepRecentTurns max', { autoPrune: { keepRecentTurns: 51 } }, 'autoPrune.keepRecentTurns'],",
    "      ['keepRecentTurns fractional', { autoPrune: { keepRecentTurns: 1.5 } }, 'autoPrune.keepRecentTurns'],",
    "      ['minChars min', { autoPrune: { minChars: 0 } }, 'autoPrune.minChars'],",
    "      ['minChars type', { autoPrune: { minChars: '1000' } }, 'autoPrune.minChars'],",
    "      ['placeholderPreviewChars max', { autoPrune: { placeholderPreviewChars: 2001 } }, 'autoPrune.placeholderPreviewChars'],",
    "      ['excludedTools type', { autoPrune: { excludedTools: 'skill' } }, 'autoPrune.excludedTools'],",
    "      ['excludedTools item', { autoPrune: { excludedTools: [1] } }, 'autoPrune.excludedTools'],",
    "      ['autoPrune type', { autoPrune: 'on' }, 'autoPrune'],",
    "      ['autoPrune array', { autoPrune: [] }, 'autoPrune'],",
    "      ['syncTranscript type', { syncTranscript: 'no' }, 'syncTranscript'],",
    "      ['syncTranscript number', { syncTranscript: 0 }, 'syncTranscript'],",
    '    ].map(([label, input, expected]) => ({ label, n: issues(input).length, ok: paths(input).some((p) => p === expected || p.startsWith(expected + \'.\')) }))',
    '    out.compat = [',
    '      undefined, {}, { autoPrune: {} },',
    "      { autoPrune: { enabled: false, keepRecentTurns: 0, minChars: 1, preserveErrors: false, preserveNonText: false, excludedTools: [], placeholderPreviewChars: 0 } },",
    "      { autoPrune: { minChars: 5000, excludedTools: ['read'] }, syncTranscript: false },",
    '    ].every((sample) => JSON.stringify(core.autoPruneConfig(plain(sample))) === JSON.stringify(core.autoPruneConfig(sample)))',
    '    const first = plain(undefined)',
    "    first.autoPrune.excludedTools.push('mutated')",
    '    first.autoPrune.enabled = false',
    '    out.isolated = JSON.stringify(plain(undefined)) === JSON.stringify(out.defaults)',
    "    const zmod = await import(pathToFileURL(join(process.argv[2], 'node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs')).href)",
    '    const z = zmod.default ?? zmod',
    '    const rehydrated = new z(JSON.parse(JSON.stringify(C.toJSON())))',
    "    out.roundtrip = mod.plainConfigOf(rehydrated['~standard'].validate(undefined).value)",
    '    out.roundtripVolatile = [rehydrated.dict.autoPrune.meta.volatile, rehydrated.dict.syncTranscript.meta.volatile]',
    "    const boot = await import(pathToFileURL(join(process.argv[2], 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href)",
    '    out.dshNative = boot.isNativeConfigSchema(C)',
    "    const projection = (await boot.createConfigProjector())(C, 'config')",
    '    out.dshAcceptsMissing = projection.acceptsMissing',
    '    out.dshLimitations = projection.limitations.length',
    '    out.dshSchema = JSON.stringify(projection.schema)',
    '  }',
    '  out.ok = true',
    '} catch (error) { out.error = String((error && error.stack) || error) }',
    "console.log('CM_PROBE ' + JSON.stringify(out))",
  ].join('\n')
  try {
    writeFileSync(probePath, probe, 'utf8')
    const result = spawnSync(exe, [probePath, runtimeDir], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        CM_CONFIG_URL: pathToFileURL(join(root, 'config.js')).href,
      },
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    })
    assert.equal(result.error, undefined, `probe spawn failed: ${result.error}`)
    assert.equal(result.status, 0, `probe exited ${result.status}: ${result.stderr}`)
    const line = (result.stdout || '').split(/\r?\n/).find((row) => row.startsWith('CM_PROBE '))
    assert.ok(line, `probe produced no result; stdout=${result.stdout} stderr=${result.stderr}`)
    const out = JSON.parse(line.slice('CM_PROBE '.length))
    assert.equal(out.error, undefined)
    assert.equal(out.ok, true)
    assert.equal(out.native, true, `Config must be a native Schemastery schema inside the packaged Host: ${JSON.stringify(out.diag)}`)
    assert.deepEqual(out.keys, ['autoPrune', 'syncTranscript'])
    assert.deepEqual(out.volatile, [true, true])
    assert.equal(out.nestedVolatile, false)
    assert.deepEqual(out.refs, ['function', 'function', true])
    assert.deepEqual(out.defaults, DEFAULTS)
    for (const alt of out.altDefaults) assert.deepEqual(alt, DEFAULTS)
    assert.equal(out.partial.autoPrune.minChars, 321)
    assert.deepEqual(out.partial.autoPrune.excludedTools, ['read'])
    assert.equal(out.partial.autoPrune.enabled, true)
    assert.equal(out.partial.syncTranscript, false)
    assert.equal(out.unknown.extra, 'kept')
    assert.equal(out.unknown.autoPrune.futureField, 42)
    assert.equal(out.unknown.autoPrune.minChars, 2500)
    assert.equal(out.unknown.autoPrune.enabled, true)
    assert.deepEqual(out.accepted, [0, 0, 0, 0, 0, 0])
    for (const row of out.rejected) {
      assert.ok(row.n > 0, `${row.label}: expected issues`)
      assert.equal(row.ok, true, `${row.label}: expected an issue at the declared path`)
    }
    assert.equal(out.compat, true, 'resolved configs must stay compatible with core.autoPruneConfig')
    assert.equal(out.isolated, true)
    assert.deepEqual(out.roundtrip, DEFAULTS)
    assert.deepEqual(out.roundtripVolatile, [true, true])
    assert.equal(out.dshNative, true, 'DSH isNativeConfigSchema must recognise Config')
    assert.equal(out.dshAcceptsMissing, true)
    assert.equal(out.dshLimitations, 0, 'strict schema must project without loose/unsupported limitations')
    assert.match(out.dshSchema, /"volatile":true/, 'projected schema must mark autoPrune/syncTranscript volatile')
    assert.match(out.dshSchema, /"minimum":1,"maximum":10000000/, 'minChars bounds must survive projection')
    assert.match(out.dshSchema, /"minimum":0,"maximum":50/, 'keepRecentTurns bounds must survive projection')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
